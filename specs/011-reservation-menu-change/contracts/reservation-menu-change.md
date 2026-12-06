# 契約: 予約のメニューの変更（`reservation-menu-change-v1`）

管理画面の API。流れと守りは spec 008 の [予約変更の契約](../../008-admin-calendar-ux/contracts/reservation-interactions.md)（第 3〜6 章）と [ADR 0001](../../008-admin-calendar-ux/adr-0001-result-unknown.md) の不変条件に合わせる。違うのは、変えるものがメニューであることと、通知を作らないこと。

## 1. 切り替え

- サーバーの判断は `isReservationMenuChangeEnabled(env)`。`ENVIRONMENT` が `production`・`staging`・`local` のときだけ true。オーナーの承認（2026-12-06）に沿って確認用環境で確かめ、PR-C（2026-12-07）で本番を有効にした。
- `GET /api/admin/me` は、2 つの返し方（`local` と通常）のどちらも `menuChange: boolean` を足して返す。管理画面は、欠けている・真偽でないときは false として扱う。
- オフのとき: preview は認可の後に `feature_disabled`。commit（照合を含む）は、認可と要求の形の検査の後、同じ鍵の既存の行から replay・`idempotency_conflict`・`idempotency_in_progress` だけを返し、それ以外は書き込まずに `feature_disabled`（照合でも行を書かない）。
- 本番でオンであることは、`ENVIRONMENT=production` での `/me`・preview・commit の試験で確かめる。オフのときの応答と書き込みがないことは、`ENVIRONMENT` 未設定の試験で確かめる。本番の配備の smoke の試験は `/me` を読めない。

## 2. Preview

**`POST /api/admin/reservations/:id/menu-change/preview`**

書き込まない（予約・ロック・メニューの一覧・操作行・仕事・監査のどれも）。枠を確保しない。

### 要求

```ts
type MenuChangePreviewRequest = {
  contractVersion: "reservation-menu-change-v1";
  expectedVersion: number;      // 取得した予約の版そのもの（正の安全な整数）
  serviceIds: string[];         // 1〜12 件、重複なし、表示の順。各要素は 1〜128 字の文字列
};
```

本文はちょうどこの 3 項目。ほかの項目（`storeId`、`resourceId`、`durationMinutes`、`endAt`、通知の指定など）や、形の違う要素は、DB に触れる前に `invalid_request`（黙って捨てない）。

### 成功の応答

```ts
type MenuChangePreviewResult = {
  ok: true;
  contractVersion: "reservation-menu-change-v1";
  reservationId: string;
  version: number;                       // 確かめた予約の版
  status: "pending_approval" | "confirmed" | "checked_in";
  before: MenuChangeSnapshot;            // data-model.md の 3
  after: MenuChangeSnapshot;
  lockPlan: "unchanged" | "rewrite";     // 予約の長さが変わるかどうか
  notificationPlan: { kind: "none"; reason: "menu_change_not_notified" };
  calendarPlan: "enqueue_upsert";        // Google の反映の完了ではない
  previewFingerprint: string;            // 16 進 64 文字
};
```

`previewFingerprint` は、契約の識別子・予約 ID・操作者・版・前後（メニューの ID・施術時間・有効かどうかの並び、予約の長さ、開始・終了）・`lockPlan`・通知と Google の予定から作る。時刻や期限は入れない。

確かめの順は [data-model.md](../data-model.md) の 7 の表の上から（認可 → 版 → 状態 → メニュー → …）。予約の長さが同じなら、営業時間・休業・重なり・外部ブロックは見ない。

## 3. Commit と照合

**`POST /api/admin/reservations/:id/menu-change/commit`**（照合は同じ本体で `?mode=check`。ほかの `mode` は拒否）

```ts
type MenuChangeCommitRequest = MenuChangePreviewRequest & {
  idempotencyKey: string;        // "menu-v1:<UUID>:<previewFingerprint の SHA-256>"。形の正本は data-model.md §7 の正規表現
  previewFingerprint: string;    // ^[0-9a-f]{64}$
};
```

本文はちょうどこの 5 項目。形が違えば DB に触れる前に `invalid_request`。

### 処理の順

1. 認証・CSRF・管理画面の書き込みの回数の制限（今の共通の入口）。要求の形を確かめ、要求の hash（契約の識別子・予約 ID・`expectedVersion`・`serviceIds` の並び・`previewFingerprint`）を作る。`mode` は入れない。
2. 予約を `env.DB` から読み、今の権限（店舗スタッフは自店舗）を確かめる。認可の前に結果や予約の中身を返さない。予約が無ければ `not_found`、扱えない店舗の予約は `forbidden`（008 と同じ）。
3. `env.DB` で同じ操作者・鍵の行を読む。別の予約・別の hash は `idempotency_conflict`。`succeeded` は replay。`started` は、照合でないとき、または切り替えがオフのときは `idempotency_in_progress`（オフの間は照合でも未適用を確定しない）。`not_applied` は、オンなら `operation_not_applied`、オフなら `feature_disabled`。行が無くオフなら `feature_disabled`（ここより先へ進まない）。鍵の最後の部分が `previewFingerprint` の SHA-256 と合わなければ `idempotency_conflict`。照合（`mode=check`、オンのときだけ）は ADR 0001 の不変条件 3・7 と 008 contract 第 6 章のとおり、行が無ければ `not_applied` の挿入、`started` なら条件付きの更新で未適用を確定し、`operation_not_applied` を返す（先に保存が確定していれば replay）。この挿入と更新も 5 と同じ認可の条件を持つ。照合の書き込みが 0 行で、行が無く、操作者が今も権限を持つときは（例: オーナーが、予約の店舗が動いた直後に照合した）`write_failed` を返し、結果不明のままにする（008 契約 6 章と同じ。確保の 0 行は 5 のとおり `forbidden`）。
4. 新しい操作だけ: 版を照らし、不一致なら同じ鍵を読み直して成功済みなら replay、そうでなければ `version_conflict`（今の版と状態を返す）。[data-model.md](../data-model.md) の 7 の確かめを行い、照合値を計算し直して違えば `preview_stale`。
5. `started` の行を、008 の `changeWriteAuthorization` と同じ条件（`adminWriteSnapshot(admin)` と `EXISTS (SELECT 1 FROM reservations WHERE id = ? AND store_id = ?)`）を付けた `INSERT … SELECT … WHERE <認可> ON CONFLICT (actor_id, idempotency_key) DO NOTHING` で確保し、確保できた要求だけが batch へ進む。0 行なら行を読み直し、自分の行があれば 3 と同じに扱い、無ければ（権限で書けなかった。確保の前に予約の店舗が動いたときは、オーナーも）`forbidden` を返して何も書かない。
6. batch（[plan.md](../plan.md) の「保存の batch」）。予約の UPDATE の条件の外部ブロックは、予約の長さが変わるとき（`lockPlan = rewrite`）だけ付ける。監査の印（自分の UPDATE が当たったときだけ入る）より後のすべての文は `applied` を条件にし、予約の UPDATE が 0 行なら後続も何も書かない。確保した本人が行を `not_applied` にする。自分の UPDATE が当たったのに、印・成功の行・メニューの行の数がそろわなければ、batch ごと戻す。batch の結果が分からなければ、操作行に書かず結果不明を返す（500 の `write_failed`）。batch の終わり方は 3 つに分かれる（2026-12-06 に決めた）:
   - **予約の UPDATE が 0 行**（確保の後に、版・状態・店舗・席・お客様・LINE のつながり・承認の期限が変わった、または外部ブロックが入った）: 確保した本人が行を `not_applied` にして `operation_not_applied` を返す。新しい確認はせず、原因（版の不一致を含む）は返さない。008 は版が動いたときに `version_conflict` を返すが、011 は返さない（research D16）。画面は最新の予約を読み直し、選び直してもらう。ただし、行を `not_applied` にする前の読み直しで操作者に権限が無ければ（店舗スタッフの予約が他店舗へ動いた）、何も書かずに `forbidden` を返し、行は `started` のまま残る（research D15）。
   - **batch が例外で戻った**（権限の取り消しの `forbidden`、メニューの確かめの `service_not_available`、枠の UNIQUE の `slot_unavailable` / `customer_time_conflict`、休業の `store_closed`）: 全体が戻り、行は `started` のまま書き換えない（ADR 0001 不変条件 3 は、`not_applied` を照合か 0 行の UPDATE だけに許す）。同じ鍵を送り直すと `idempotency_in_progress`、照合は `not_applied` を確定する。画面はこれらを確定した失敗として鍵を捨てるので、行は予約を消すまで残るだけで害は無い。
   - **成功**: 3 の `succeeded`。
7. 確定の後、Google の仕事を起こす（今の queue の起動の経路。replay では起こさない）。

### 成功の応答

| フィールド | 意味 |
|---|---|
| `contractVersion` | `reservation-menu-change-v1` |
| `ok` / `replayed` | 保存の成功と、既に適用した操作の再提示かどうか |
| `operationId` | この変更の 1 回を指す ID |
| `change.before` / `change.after` | この操作が適用した前後（replay でも変えない） |
| `change.beforeVersion` / `change.appliedVersion` | 読んだ版と、確定した版 |
| `reservation` | 応答のときに読んだ今の予約（`id`・`version`・状態（チェックイン済みは `checked_in`）・店舗・席・開始・終了・予約の長さ・メニューの並び） |
| `effects.notification` | `{ kind: "none", reason: "menu_change_not_notified" }` |
| `effects.calendar` | upsert の仕事の ID と、応答のときに読んだ今の状態（`status`。最初の保存でも replay でも読む。保存はしない） |
| `effects.locks` | `unchanged` か `rewritten` |

画面は今の `reservation` を出し、古い `change.after` で上書きしない。replay と照合も、今の権限を確かめてから返す（所属が変わったスタッフには `forbidden`）。

## 4. 失敗の応答

新しい符号は作らない（`src/admin/admin-error-codes.ts` の今の一覧から使う）。どの失敗の応答（`feature_disabled` を含む）でも、画面は旧い書き込みの経路へ自動で切り替えない（FR-010、憲法 VII）。

| HTTP | reason | 画面の動き |
|---|---|---|
| 400 | `invalid_request` / `unsupported_contract` | 入力を直す（施術時間が 235 分を超える、件数・重複・形の誤りを含む）。旧い書き込みへ切り替えない |
| 403 | `forbidden` | その操作を止める（照合では止めず、鍵を保つ。表の下） |
| 404 | `not_found` / `feature_disabled` | 最新の予約を読む / メニューの変更を無効にして閲覧を続ける（`/me` を取り直すまで） |
| 409 | `version_conflict` | 最新の予約を読み、選び直してもらう（自動で新しい版を使って送り直さない） |
| 409 | `invalid_transition` | 完了・取消などの最新の状態を出す |
| 409 | `preview_stale` | 確認し直す |
| 409 | `no_change` | 「変更がありません」と出し、書かずに閉じる（FR-008） |
| 409 | `slot_unavailable` / `customer_time_conflict` | 重なりを伝え、選び直せる状態に戻す |
| 400 | `outside_business_hours` / `store_closed` | 理由を伝え、選び直せる状態に戻す |
| 400 | `service_not_available` | 使えないメニューがあることを伝え、選ぶ画面を読み直す |
| 409 | `idempotency_conflict` / `idempotency_in_progress` / `operation_not_applied` | ADR 0001 と同じ |
| 429 | `rate_limited` | 少し待ってもらう |
| 500/503 | `write_failed` など | 未適用と言い切れなければ結果不明として、同じ鍵で「確認する」 |

表の「画面の動き」は、確認（preview）と最初の保存の失敗のもの。照合（`?mode=check`）の失敗は、`operation_not_applied` のほかは、どれも鍵と結果不明を保つ（403 の `forbidden` で、ログインの範囲が同じまま権限だけ変わったときも、404・409・429・5xx・通信の失敗・`replayed: true` でない応答も同じ）。照合の拒否は、最初の送信が保存されなかったことを示さないため。`feature_disabled`・`unsupported_contract` と理由の無い 404 / 405 は、鍵を保ったまま新しい変更の入口も止める（§5）。鍵が無くなるのは、§5 の「状態の持ち主」に挙げたとき（照合の結果・成功・24 時間・ログインの範囲の変化・ページの再読み込み）だけ。2026-12-07 に決めた。

認可の後の競合の応答のうち、今の版と状態を入れるのは `version_conflict` だけ（画面が最新の予約を選び直すため）。`slot_unavailable` などほかの失敗は `reason` だけを返す。どの応答にも、ほかの予約やお客様の情報は入れない。`no_change` は確認でも保存でも返る（同じ確かめ。画面の動きは同じ）。

## 5. 画面（管理画面）

- **受け渡し**: `/me` の `menuChange` は `auth-provider.tsx` が context に入れる（`data.menuChange === true`）。`AppRoutes` は管理画面全体で 1 つのフック `use-reservation-menu-change.ts` を持つ。4 つの画面（予定表の今の画面と新しい画面・予約一覧・顧客の画面）は、context で受け取った値を `ReservationDetailPanel` の任意の prop `menuChange={{ disabled, change }}` として渡す（顧客の画面は `customer-detail-panel.tsx` を通す）。詳細は、`disabled` が false のときだけ「メニューを変更」を出す。フックは、切り替えがオフか、`feature_disabled` を受けて止まっている間（`/me` を取り直すまで）は `disabled` を true にし、詳細は新しい変更の入口（「メニューを変更」）を出さない。ただし鍵を持っている間（送信中・結果不明）は、その状態・「確認する」・ほかの書き込みとの排他を返し続ける（ADR 0001 の照合期間。停止中も手で照合する）。鍵も無くオフのときは何も返さず、画面は prop を渡さない。無いときの詳細の見た目と動きは今と同じ。サーバーは、オフの間の照合に、既存の行からの replay・`idempotency_in_progress` を返し、行が無ければ書かずに `feature_disabled` を返す（§1）。
- **状態の持ち主**: 送信中・結果不明と冪等キーは、`AppRoutes` が持つ管理画面全体で 1 つのフックに残り、別のページへ移っても管理画面の外枠が入れ替わっても引き継ぐ。ページを離れたときは、途中の選択を取り消し、完了した変更の通知を消す。送信中に離れた変更の結果は、その予約の詳細を次に開いたときに出す（離れる前には見ていない結果なので消さない。次にページを離れるときに消す）。結果不明の予約の詳細を開くと、「保存できたか確認できていません」と「確認する」（同じ鍵・同じ本体で `?mode=check`）を出す。鍵が無くなるのは、照合の結果・成功・送信から端末の起きている時間で 24 時間（画面に戻ったときにも確かめる）・ログインの範囲の変化・ページの再読み込みのときだけ。スリープ中に `performance.now()` が進まない環境では、実際の時計で 24 時間を過ぎても鍵が残ることがある。サーバーは操作の行を保管しているので、その後に「確認する」を押しても保存された操作の状態に従って答える。自動で送り直さない。新しい予定表は、鍵を持つ間、切り替えがオフになっても保つ（T100）。再読み込みの後は、開き直した詳細で最新の予約を確かめる（ADR 0001）。本番は `calendarV2` が常にオフで、外枠は入れ替わらない。
- **ほかの操作との排他**: メニューの送信中・結果不明の間は、詳細のほかの書き込み（承認・却下などの操作、時刻・長さの変更、変更を戻す）を押せない。メニューの保存で詳細を閉じる操作と「カルテを開く」を止めるのは、送信中だけ。結果不明の間は閉じてよく、鍵は共有のフックに残る。逆に、時刻の変更が送信中・結果不明・読み直し中の間は「メニューを変更」を押せない。鍵は管理画面全体で 1 つなので、詳細の中で止めるのは鍵の予約の詳細のほかの書き込みだけで、別の予約の詳細の書き込みとカルテは止めない（2026-12-07 に決めた。ページを移っても鍵が残るので、どの予約も止めると、確かめるまで管理画面のどこでも書けなくなる）。「メニューを変更」だけは、どの予約の鍵でも鍵を持つ間は押せない（変更は 1 件ずつ。別の予約の詳細には「他の予約の保存の確認が終わるまで、変更はできません。」を出す）。新しい予定表（本番はオフ）は、鍵を持つ間、予定表の上の書き込み（空いた枠と「予約を追加」からの作成・ドラッグ・戻す・予定のブロックの取り消し）とコマンドパレットを止める（別のページで残した鍵も含む。その鍵の予約の詳細を開いて「確認する」で解く）。詳細が開いていないときは、「予約を追加」を押せない形にし、予定表の上に理由を出す。次回予約から来た作成も開かずに捨てる（予定表の上の理由を見て、鍵を解いてから、もう一度押す。待たせると、ログインや予定表の切り替えをまたいで古い顧客の作成が後から開くため）。
- **詳細の外の入口**（2026-12-07 に決めた）: 鍵を持つ間（送信中・結果不明）は、鍵の予約の承認・却下を、詳細の外のどの入口からも送らない。ほかの予約は今までどおり操作できる。一括承認では、一覧を閉じたり画面を移ったりした後も、各予約の送信直前に管理画面全体で持つ鍵を確かめる。
  - 承認待ちのカード（今の予定表の 2 か所、新しい予定表の「承認待ち」、予約一覧の承認待ちの表示）: 鍵の予約の「承認」「却下」を止めて理由を出す。承認・却下の確認を開いた後に保留になったときも、確定を止めて確認の説明に理由を出す。一括承認では「承認対象外」に理由とともに出して送らない（送る直前にも確かめる）。
  - 予約一覧の結果の行（狭い画面のカードと、広い画面の表）: 鍵の予約の「承認」「却下」を止めて理由を出し、確定のときにも送らない。
  - 理由の文は「メニューの変更を保存できたか確認するまで、承認・却下はできません。」（新しい文）。鍵の予約は、共有のフックの `busy` が真のときの `reservationId` で決める（`busy` が偽の通知の `reservationId` では止めない）。
  - 新しい予定表の上の操作（予約のドラッグ・リサイズ、予定表の上の「変更を戻す」、画面移動のパレット）は、鍵を持つ間、どの予約も止める（予定表の上からは何も書かない。T099）。
  - 顧客の画面には、詳細の外に予約へ書く入口が無い（施術メモは来店記録に書き、予約の版を変えない）。顧客の削除は、承認待ち・確定の予約がある顧客を断るので、鍵の予約には届かない。顧客の統合は止めない。統合は予約の版を進めるので、先に入ればメニューの保存は版の条件で書かれず、照合は `operation_not_applied` を返す（ADR 0001 の不変条件 1〜3）。
  - Google の同期の競合の操作（予約の取り消し・削除）は連携の画面にだけあり、その画面へ移っても鍵は残る。
- 「メニューを変更」は、状態が承認待ち・確定・チェックイン済みのときだけ出す（`canChangeReservationMenu`）。
- **ダイアログ**（モーダル）: 作成の画面と同じメニューの選び方（`service-picker.tsx`）。一覧は予約の店舗の有効なメニューと、予約に今付いているメニュー（無効でも）。今付いている無効のメニューには「使われていないメニューです。外すと選び直せません」。最初の選択は予約の今のメニューの並び（無ければ代表のメニュー 1 件）。件数（12 件）と施術時間（235 分）の限度の説明は、作成の画面と同じ文。「確認」で preview →「メニュー」「施術時間」「予約の長さ」「終了」の前後、Google の行（店舗が Google につながっているとき。判断は管理画面の設定の `stores[].googleCalendarId` で、予約の詳細と同じ）、「お客様へは通知されません」→「変更する」で commit。冪等キーは「変更する」ごとに 1 回作り、照合まで同じものを使う。閉じたら「メニューを変更」へフォーカスを戻す。
- 成功: 「メニューを変更しました」。`['reservations']`・`['customers']` を読み直す（前方一致で詳細の鍵も含む）。Google の同期の遅れ・失敗は、今の同期の注意（FR-013）に出す。「Googleへ同期中」の別表示は作らない（008 の時刻の変更の画面にも無く、spec の FR にも無い。2026-12-06 に決めた）。確認の表の Google の行（「Googleカレンダーへ反映されます」）は、店舗がつながっているときだけ出す。
- **画面の文と動き**（フックの `notice` は `{ text, error?, ends? }`。`error` が true の文は、ダイアログの中の `role="alert"` に出して選び直せる状態で残す。ただし `ends` が true の失敗（`invalid_transition`・`not_found`・`forbidden`。選び直しても通らない）は、ダイアログを閉じ、詳細に `role="alert"` の失敗の文（`text-destructive`）として出す。`error` が無い文（成功と `no_change`）は、ダイアログを閉じて詳細に通常の文（`font-medium`）で出す。止まる失敗（`feature_disabled`・`unsupported_contract`・405・理由が `feature_disabled` の 404・理由の無い 404 / 405）は `disabled` にして閉じる。理由が `not_found` の 404 は止めず、上の表のとおり予約を読み直す）。2026-12-06 に決めた。文は、008 の時刻の変更と共有の `error-messages.ts` の文を使い回す。メニューの変更に合わない 4 つ（下）と、共有の文が無い 2 つだけを新しく決める:

  | 場面 | 文 | `error` | 動き |
  |---|---|---|---|
  | 成功（保存・照合の replay） | メニューを変更しました | なし | 閉じる。鍵を捨てる |
  | `no_change`（確認でも保存でも） | 変更がありません | なし | 閉じる（書かない） |
  | `version_conflict` | 他の操作で予約が更新されました。最新の予約をご確認ください。 | あり | `['reservations']` を読み直し、選び直せる状態で残す。選び直しの確認は、読み直した予約の版を使う |
  | `service_not_available` | 共有の文（選択されたメニューは現在ご利用いただけません。メニューを選び直してください） | あり | `['settings']` を読み直し、残す |
  | `slot_unavailable` | 次の予約や予定と重なるため変更できません。 | あり | 残す |
  | `customer_time_conflict` | お客様のほかの予約と重なるため変更できません。 | あり | 残す |
  | `outside_business_hours` | 営業時間を過ぎるため変更できません。 | あり | 残す |
  | `store_closed` | 休業日にかかるため変更できません。 | あり | 残す |
  | `preview_stale` | メニューの内容が確認のあとで変わりました。もう一度確認してください。 | あり | 残す（鍵は捨てる） |
  | `operation_not_applied`（保存でも照合でも） | 保存されていません。この変更はこの後も保存されません。 | あり | `['reservations']` を読み直し、鍵を捨てる |
  | `invalid_transition`・`not_found` | 共有の文 | あり（`ends`） | `['reservations']` を読み直し、ダイアログを閉じて詳細に失敗として出す |
  | `forbidden`（確認・最初の保存。照合では §4 の表の下のとおり鍵を保つ） | 共有の文 | あり（`ends`） | ダイアログを閉じて詳細に失敗として出す（読み直しは要らない） |
  | `rate_limited` | 共有の文 | あり | 残す。自動で送り直さない |
  | 24 時間の期限切れ | 保存結果の確認期限が過ぎました。最新の予約情報をご確認ください。 | なし | `['reservations']` を読み直し、鍵を捨てる |

- **メニューの選択**: 予約に含まれるメニューが手元の設定一覧に無ければ、設定を読み直し、すべてそろうまで変更の確認と保存を止める。
- **詳細からの操作**: 新しい予定表では、どの予約の鍵でも、鍵を持つ間は詳細の「次回予約」から作成画面を開かない。保存の送信中を除き、予約の状態がメニューを変更できなくなったときや機能がオフになったときは、未送信のメニュー変更画面を閉じて選択を破棄する。
- **結果不明と照合**（ADR 0001 不変条件 5。2026-12-06 に決めた）: 鍵は、送信から端末の起きている時間で 24 時間に達したら捨てる（タイマーと `visibilitychange` の両方で確かめ、期限の後の「確認する」は送らずに期限切れにする）。ログインの範囲が変わったら捨て、範囲が元に戻っても戻さない。保存の応答が ok でも契約の識別子が違う、または照合の応答が `replayed: true` でないときは、結果として扱わず結果不明のままにする。照合が `operation_not_applied` のほかの失敗（5xx・通信失敗・`idempotency_in_progress`・`feature_disabled`・`unsupported_contract`・403 など、すべて。§4 の表の下）を返しても結果不明のまま（鍵を残す）。`feature_disabled` と `unsupported_contract` は、入口も止める（`/me` を取り直すまで）。
