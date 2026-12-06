# Data Model: 既存の予約のメニューを、後から管理画面で変更する

## 1. 新しい表 `reservation_menu_change_operations`（migration `0062`）

`reservation_change_operations`（`0061`）と同じ形。メニューの変更だけを記録するので、種類の列は持たない。

| 列 | 型・制約 |
|---|---|
| `operation_id` | `TEXT NOT NULL PRIMARY KEY`。サーバーが作る UUID。監査の行の `id` と同じ値（操作の印） |
| `reservation_id` | `TEXT NOT NULL REFERENCES reservations(id) ON DELETE CASCADE` |
| `actor_id`, `idempotency_key` | `TEXT NOT NULL`。`UNIQUE (actor_id, idempotency_key)`。操作者は認証済みの管理者 ID。`idempotency_key` は `CHECK (typeof(idempotency_key) = 'text' AND length(idempotency_key) <= 128 AND instr(idempotency_key, char(0)) = 0)`（BLOB は TEXT の列でも型を保つので断る。`length()` は文字列の NUL で止まるので、NUL を断って上限を保つ）（形は入口で §7 の正規表現に縛るので 109 字。CHECK は重ねる守り） |
| `request_hash` | `TEXT NOT NULL`。SHA-256 の 16 進 64 文字（`0061` と同じ CHECK） |
| `status` | `TEXT NOT NULL`。`started`・`succeeded`・`not_applied`（成功と未適用は終端） |
| `created_at`, `updated_at` | `TEXT NOT NULL`。UTC の記録用（判断には使わない） |
| `before_version`, `applied_version` | `INTEGER`。成功のときだけ、正の整数で `applied_version = before_version + 1` |
| `before_snapshot_json`, `after_snapshot_json` | `TEXT`。成功のときだけ JSON のオブジェクト（下の 3） |
| `effects_json` | `TEXT`。成功のときだけ JSON のオブジェクト（下の 4） |

- CHECK: `succeeded` のときだけ前後の版・前後の JSON・`effects_json` がそろい、`started`・`not_applied` ではすべて NULL（`0061:24–43` と同じ）。JSON の 3 列は NUL を含まない（`json_valid()` も NUL で読むのを止めるので、NUL の後ろが残ると読み戻せない。`0061` には無い条件）。
- 索引: `(reservation_id, status, applied_version)`。リマインダーの送信の判定と選び出し（research D7）が、予約・`status = 'succeeded'`・`applied_version` の範囲で数える。
- trigger: `trg_reservation_menu_change_operations_finalized` は終端の行の更新を断る（`RAISE(ABORT, 'reservation_menu_change_operation_finalized')`）。`trg_reservation_menu_change_operations_identity_immutable` は ID・予約・操作者・鍵・hash・作成時刻の変更を断る（`RAISE(ABORT, 'reservation_menu_change_operation_identity_immutable')`）。名前は `0061` の `trg_reservation_change_operations_*` にそろえる。
- 行が消えるのは、予約を削除したときの連動だけ（ADR 0001 の不変条件 4）。
- 行への書き込み（`started` と `not_applied` の挿入、`not_applied` への更新）は、どれも今の権限と予約の店舗を条件にする（research D15）。

## 2. 変える既存の行

保存の batch で、監査の印（自分の UPDATE が当たったときだけ `changes() = 1` で入る）より後のすべての文は `applied`（予約が `version = expectedVersion + 1` で `updated_by` がこの batch の印、かつ監査の印の行がある）を条件にする。予約の UPDATE が 0 行なら、どの行も変わらない（research D16）。

| 表 | 変える列 | 規則 |
|---|---|---|
| `reservations` | `service_id`、`duration_minutes`、`end_at`、`google_sync_state`、`version`、`updated_by`、`updated_at` | `service_id` は新しい並びの最初。予約の長さが同じなら `duration_minutes`・`end_at` は変えない。`google_sync_state = 'pending'`。`version` は 1 つだけ上がる。`updated_by` は batch の間だけ `reservation-menu-change:<operationId>` にし、最後に操作者の ID へ戻す。外部ブロックが無いことの条件は、予約の長さが変わるときだけ付ける |
| `reservation_services` | 全行 | `applied` のときだけ、その予約の行を消し、新しい並びを `display_order` 0 から入れ直す。`name_snapshot` はその時点の `services.name`、`duration_minutes` はその時点の `services.duration_minutes`（各メニューの施術の長さ）。入れ直した後の行の数が新しい並びの数と違えば、batch ごと戻す |
| `slot_locks`・`customer_time_locks`・`slot_lock_history` | 予約の枠 | 予約の長さが変わるときだけ、`applied` のときに、解放の履歴を残して消し、新しい範囲の 5 分の枠を入れ直す。確定は `confirmed`・期限なし、承認待ちは `pending`・`pending_expires_at` を保つ。履歴の理由は `admin_menu_change` |
| `calendar_sync_jobs` | 1 行を足す | `applied` のときだけ。`upsert`、鍵 `reservation:<id>:google:upsert:revision:<新しい版>` |
| `audit_logs` | 1 行を足す | `id = operationId`、`actor_type = 'staff'`、`action = 'admin_reservation_menu_changed'`、`target_type = 'reservation'`、`metadata_json`（下の 5）。自分の UPDATE が当たったとき（`changes() = 1`）だけ入る、操作の印 |

変えないもの: 開始時刻、状態、承認の期限、席、お客様、LINE のつながり、チェックインの時刻、キャンセル料の記録、来店の記録、通知の仕事。

## 3. スナップショット（前と後）

```ts
type MenuChangeSnapshot = {
  services: { serviceId: string; name: string; durationMinutes: number }[]; // 表示の順。各メニューの施術の長さ（吸収の前）
  treatmentMinutes: number;   // 施術時間の合計（写真の追加の吸収の後）。occupancyMinutes - 5。services の合計と違うことがある
  occupancyMinutes: number;   // 予約の長さ（片付けの 5 分を 1 回だけ含む）
  startAt: string;            // UTC の ISO。前後で同じ
  endAt: string;              // UTC の ISO
};
```

- 後の `occupancyMinutes` は、`resolveTotalTreatmentDuration` が返す `durationMinutes` そのもの（もう 5 分を含む。さらに足さない、research D4）。後の `treatmentMinutes` はそこから 5 を引いた値。
- 前の `services` は、控えがあれば `reservation_services` の並び（名前と施術の長さは控えの値）、控えの無い古い予約は `reservations.service_id` の 1 件（名前と施術の長さは今の `services` の値）。
- 前の `occupancyMinutes` は保存されている `duration_minutes`（手で変えた長さもそのまま）。前の `treatmentMinutes` は `occupancyMinutes - 5`（0 より小さくしない）。
- スナップショットと結果（下の 4）に入れるのは、メニュー・時間・仕事の ID だけ。お客様の名前・電話番号・LINE の ID は入れない（監査と同じ。操作行は予約を消すまで残るため）。

## 4. 結果（`effects_json`）

```ts
type MenuChangeEffects = {
  notification: { kind: "none"; reason: "menu_change_not_notified" };
  calendar: { kind: "enqueue_upsert"; jobId: string; status?: string };
  locks: { kind: "unchanged" | "rewritten" };
};
```

`calendar.status` は、応答を作るときに仕事の今の状態を読んで足す（最初の保存の応答でも replay でも。保存はしない）。

## 5. 監査の `metadata_json`

```json
{
  "previousServices": [{ "serviceId": "…", "name": "カット", "durationMinutes": 60 }],
  "nextServices": [{ "serviceId": "…", "name": "カラー", "durationMinutes": 90 }],
  "previousDurationMinutes": 65,
  "nextDurationMinutes": 95,
  "previousEndAt": "2026-12-20T02:05:00.000Z",
  "nextEndAt": "2026-12-20T02:35:00.000Z"
}
```

`previousDurationMinutes`・`nextDurationMinutes` は予約の長さ（スナップショットの `occupancyMinutes`）。お客様の名前・電話番号・LINE の ID は入れない。

## 6. 操作行の状態

```text
（なし）──確保（今の権限と予約の店舗が条件）──▶ started ──batch が確定──▶ succeeded
   │                                              │
   │                                              └─予約の UPDATE が 0 行（版・状態の不一致）、または照合──▶ not_applied
   └─照合（切り替えがオンのとき。行が無い）──▶ not_applied
```

- `succeeded` は、予約の更新・付随の書き込み・成功の記録が同じ batch で確定したときだけ。
- `not_applied` を書けるのは、照合（`?mode=check`）か、自分の commit の batch の結果を受け取り、予約の UPDATE が 0 行だったと分かったときだけ（ADR 0001 の不変条件 3）。切り替えがオフのときは、照合も新しい行を書かない（既存の行からの replay・`idempotency_conflict`・`idempotency_in_progress` のほかは `feature_disabled`）。
- 予約の UPDATE が 0 行になる原因は、版・状態・店舗・席・お客様・LINE のつながり・承認の期限・外部ブロックのどれでもよく、確保した本人が `not_applied` にして `operation_not_applied` を返す（原因は区別せず、版の不一致でも `version_conflict` にしない。research D16）。ただし、書く前の権限の読み直しで権限が無ければ（店舗スタッフの予約が他店舗へ動いた）書かず、`forbidden` を返して `started` のまま残る。
- batch が例外で戻った拒否（権限の取り消し・メニューの確かめ・枠の UNIQUE・休業の trigger）は、全体が戻り、行は `started` のまま書き換えない（不変条件 3 は `not_applied` を上の 2 つに限る）。同じ鍵の送り直しは `idempotency_in_progress`、照合は `not_applied` を確定する。画面はこれらの失敗で鍵を捨てるので、行は予約を消すまで残るだけ（結果の列は NULL で、個人情報は無い）。
- どの書き込みも、公開 source の spec 008（`specs/008-admin-calendar-ux`）の `changeWriteAuthorization` と同じ条件（`adminWriteSnapshot(admin)` と、予約の店舗）を持つ。権限で書けなかった確保は、行を読み直して `forbidden` にする（research D15）。

## 7. 確かめの規則（確認と保存で同じ。上から順に）

| 項目 | 規則 | 失敗の符号 |
|---|---|---|
| 要求の形（入口、DB の前） | preview はちょうど 3 項目（`contractVersion`・`expectedVersion`・`serviceIds`）、commit は 5 項目（それに `idempotencyKey`・`previewFingerprint`）。`expectedVersion` は正の安全な整数。`serviceIds` は 1〜12 件の重複の無い、1〜128 字の文字列。`idempotencyKey` は `^menu-v1:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:[0-9a-f]{64}$`（008 の `CALENDAR_IDEMPOTENCY_KEY` と同じ UUID の形。この表が形の正本）、`previewFingerprint` は `^[0-9a-f]{64}$`。`mode` は無しか `check` | `invalid_request` / `unsupported_contract` |
| 権限 | 有効な管理者。店舗スタッフは予約の店舗が自店舗 | `forbidden` / `not_found` |
| 切り替え | `isReservationMenuChangeEnabled`（commit は、同じ鍵の既存の行の扱いの後） | `feature_disabled` |
| 版 | 今の版 = `expectedVersion`（状態より先に見る。`validateRescheduleProposal` と同じ） | `version_conflict`（今の版と状態を返す。チェックイン済みは `checked_in`） |
| 状態 | `pending_approval` か `confirmed`（チェックイン済みを含む） | `invalid_transition` |
| メニュー | 同じ店舗。新しく足すものは有効。施術の長さは 5 分の倍数で正。今付いているものは無効でも可（確認のときから無効だったものに限る。確認の後に無効にされたら、ここでは通り、照合値が変わって `preview_stale`。新しく足すものは、ここで `service_not_available`。確かめと batch の間に無効にされたら、どちらも batch の中で `service_not_available`） | `service_not_available` |
| 施術時間 | 235 分まで（写真の追加の吸収の後、片付けの 5 分を足す前） | `invalid_request` |
| 変更の有無 | 並び（ID の順）が今と同じ | `no_change` |
| 営業時間・休業 | 予約の長さが変わるときだけ。同じ日の 1 つの営業時間に収まり、休業に重ならない | `outside_business_hours` / `store_closed` |
| 重なり | 予約の長さが変わるときだけ。ほかの予約の枠・外部ブロック、同じお客様の別の予約（電話番号の hash を含む） | `slot_unavailable` / `customer_time_conflict` |
| 照合値 | commit で計算し直した `previewFingerprint` が送られたものと同じ | `preview_stale` |
