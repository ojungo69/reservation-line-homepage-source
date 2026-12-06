# Implementation Plan: 既存の予約のメニューを、後から管理画面で変更する

**Branch**: `011-reservation-menu-change` | **Date**: 2026-12-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/011-reservation-menu-change/spec.md`

基点: `7f63b7f`（公開 main、2026-12-06）。2026-12-06 に、計画の反証のレビュー（設計・コードとの照合・画面・安全の 4 つ）の確かな指摘 20 件を反映した。

## Summary

予約の詳細に「メニューを変更」を足し、スタッフが承認待ち・確定・来店中の予約のメニューを選び直せるようにする。書き込みは公開 source の spec 008（`specs/008-admin-calendar-ux`）の時刻の変更（`reschedule/preview`・`reschedule/commit`）と同じ形にする: 確認（preview）は書かずに前後と重なりを返し、保存（commit）は版を条件にした 1 つの D1 batch で、予約・メニューの一覧・占める時間の枠・Google の仕事・監査・操作の記録をまとめて書く。結果が分からないときは同じ鍵で照合（`?mode=check`）する。

時刻の変更の契約（`calendar-interactions-v1`）は広げず、別の入口と別の契約 `reservation-menu-change-v1` を作る。操作の記録も別の表 `reservation_menu_change_operations` にする（[research.md](research.md) の D1・D2）。表は先に別の PR で入れる（憲法 V）。

お客様への通知は作らない。リマインダーは、メニューの変更が無かったときと同じに届く: メニューの変更だけで上がった版では、前の版で作った仕事をそのまま送り、作り直さない（D7）。

本番では切り替え（`ENVIRONMENT` が `staging` か `local` のときだけオン）で閉じる。確認用環境で確かめて問題が無ければ、判断の条件を変える別の PR で本番を開く（憲法 I、D9。オーナーは 2026-12-06 に、問題が無ければ本番に出してよいと承認した）。

## Technical Context

**Language/Version**: TypeScript（Worker は Cloudflare Workers、管理画面は React の SPA）

**Primary Dependencies**: Hono（API）、D1（SQLite）、React・TanStack Query・Tailwind（`admin-app/`）。試験の構文木の読み取りは既存の `typescript-ast`（TS 6 の別名）。新しい依存は足さない。

**Storage**: D1。新しい表 1 つ（migration `0062`）。既存の `reservations`・`reservation_services`・`slot_locks`・`customer_time_locks`・`slot_lock_history`・`calendar_sync_jobs`・`audit_logs`・`idempotency_keys`（確かめの仕組みだけ）・`notification_jobs`（読むだけ）を使う。

**Testing**: vitest。Worker 側は node の単体の試験（`test/helpers/sqlite-d1.ts` の `createMigratedSqliteD1` で全 migration を当てた SQLite）、管理画面は jsdom の試験（`admin-app`）。`test:worker` は変えない。

**Target Platform**: Cloudflare Workers（staging と本番）、管理画面は PC・iPhone・iPad・Mac のブラウザ。

**Project Type**: Web サービス（Worker の API）と SPA（管理画面）。

**Performance Goals**: 数の目安は置かない。確認と保存は、時刻の変更と同じ形（D1 の数回の読み取りと 1 回の batch）にする。batch の文は最大 167（D14）。node の SQLite の試験は D1 の 1 回あたりの問い合わせの上限を再現しないので、試験は「文の数 167 以下・1 文の bind 100 未満」を確かめ、上限そのものは本番で動いている 48 枠の作成・時刻の変更（約 146 文）を根拠にする。

**Constraints**: D1 の batch は 1 つの取引（1 文の失敗で全体が戻る。0 行の UPDATE では失敗しない）。1 文の bind は 100 まで。枠の数は 48 まで（`transitions.ts` の上限）。施術時間 235 分・12 件まで（`slot-times.ts`）。主 DB（`env.DB`）だけで判断する（ADR 0001 の不変条件 6）。

**Scale/Scope**: 4 店舗程度、1 日数十件の予約。メニューの変更は 1 日数件の想定。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 確かめ | 結果 |
|---|---|---|
| I. 本番を壊さない | 新しい入口と画面は、`ENVIRONMENT` が `staging`・`local` のときだけオンの切り替えの後ろに置く。本番は、確認用環境で問題が無かった後の別の PR で開く（オーナー承認済み）。今の画面の部品には任意の prop だけを足す。作業は採用・staging・昇格まで行う。 | 合格 |
| II. 計画してから作る | spec・Clarifications（2026-12-06）・この plan・tasks の順。食い違えば spec と plan を先に直す。 | 合格 |
| III. 公開と非公開を分ける | 実装・試験・レビューは公開 source。非公開側は固定の SHA の採用（migration の関門の番号の更新を含む）、`docs/SPEC.md`（非公開）の追記、staging の確認、昇格。公開に店舗の値・個人情報を入れない。 | 合格 |
| IV. データ・個人情報 | 本番データの一括の書き換えはしない（古い予約のメニューの控えは、変えたときだけ作る）。監査とログにお客様の名前・電話番号・LINE の ID を書かない。staging の試しの予約は架空のお客様と先の日付だけ。 | 合格 |
| V. migration の互換 | `0062` は表・索引・trigger を足すだけで、今の Worker はこの表を読まない。Worker の変更より前の別の PR で入れる。番号は main の最新（`0061`）の次。公開 #38（spec 014 の draft。オーナーの指示でマージしない）も `0062` を使うので、011 の PR-A を先に入れ、#38 を進めるときは `0063` 以降へ振り直す。非公開側の migration の関門（`THRESHOLD`）も同じ採用で上げる。 | 合格 |
| VI. 試験と証拠 | 新しい振る舞いごとに、変更の前のコードで落ちる試験を付ける。既存の試験の期待値を弱めない。typecheck・単体・knip・build、`review-changes`（OCR・Codex・ponytail、マージ前は全部）。実機の確認はオーナーの結果を tasks.md に書く。 | 合格 |
| VII. 認可と安全な書き込み | batch の最初に `adminWriteGuard`。版を条件にした UPDATE、後続のすべての文に `applied` の条件、冪等キー・要求の hash・結果の照合（ADR 0001 と同じ形）。操作行の書き込みにも今の権限と予約の店舗の条件。旧 API へ自動で切り替えない。`docs/admin-authz-matrix.md` の 2 行と、`/me`・店舗スタッフ・書き込みの確かめの欄を直す。`/speckit-checklist` でセキュリティのチェックリストを `/speckit-tasks` の前に作る。 | 合格 |
| VIII. 画面の品質 | `DESIGN.md`、コントラストの試験、キーボード・読み上げ・閉じた後のフォーカスの戻り先、自然な日本語。共有の部品（`ReservationDetailPanel`、作成の画面のメニューの選び方）は任意の prop だけで、無いときは今と同じ（DOM が同じことを試験で確かめる）。本番の画面の変更は、オーナーが承認済み（2026-12-06）。 | 合格 |

Phase 1 の後の見直し: 設計（[data-model.md](data-model.md)、[contracts/reservation-menu-change.md](contracts/reservation-menu-change.md)）は上の表のとおりで、破る点は無い。

## 設計の概要

### 1. DB（PR-A、先に入れる）

`migrations/0062_reservation_menu_change_operations.sql` で `reservation_menu_change_operations` を作る。列・CHECK・trigger は `0061` の `reservation_change_operations` と同じ形にし、`kind`・`inverse_of_operation_id` は持たない。冪等キーの長さの CHECK（128 字まで、NUL を含まない）と、成功の結果の JSON の 3 列が NUL を含まない CHECK を足す。前後のスナップショットはメニューの一覧と時刻（[data-model.md](data-model.md)）。試験は `test/migration-reservation-change-operations.test.ts` を手本に、新しいファイルで CHECK・trigger・外部キーの連動を確かめる。

非公開側への採用では、`.github/workflows/migrations-guard.yml` の `THRESHOLD` を `63` にして `0062` の説明を足し、`test/migrations-guard.test.ts` の受け入れる一覧に `0062_reservation_menu_change_operations.sql` を足し、拒む例を `0063_unreviewed.sql` にする（`0061` の採用と同じ）。

### 2. サーバー（PR-B）

- **契約と入口**: `POST /api/admin/reservations/:id/menu-change/preview` と `POST /api/admin/reservations/:id/menu-change/commit`（照合は同じ本体を `?mode=check`）。契約 `reservation-menu-change-v1`。詳しくは [contracts/reservation-menu-change.md](contracts/reservation-menu-change.md)。
- **要求の形**（入口で DB の前に）: preview はちょうど 3 項目、commit は 5 項目。`idempotencyKey`（`menu-v1:<UUID>:<照合値の SHA-256>`）と `previewFingerprint` の形は、[data-model.md](data-model.md) §7 の正規表現。`serviceIds` の各要素は 1〜128 字の文字列（ほかは `invalid_request`。黙って捨てない）。
- **新しいモジュール**: `src/admin/reservation-menu-change.ts`。確認・保存・照合を置く。`reservation-reschedule.ts` の非公開の部品（予約の読み取りと認可、重なりの読み取り、Google の仕事の鍵、外部ブロックの SQL）は、振る舞いを変えずに export して共有する。ロックの付け直しは `src/reservations/transitions.ts` から、予約の UPDATE を含まない関数として切り出し、今の `buildAdminRescheduleStatements` もそれを呼ぶ（振る舞いは同じ）。切り出した関数を新しい経路から呼ぶときは、`applied` の条件を必ず渡す（型で必須にする。条件なしは今の旧い `/reschedule` の経路だけ）。
- **切り替え**: `src/runtime-config.ts` に `isReservationMenuChangeEnabled(env)`（`ENVIRONMENT` が `staging` か `local` のときだけ true）。`GET /api/admin/me` の 2 つの返し方（`local` と通常）の両方が `menuChange` を返す。オフのときの入口の応答は ADR 0001 の「停止」と同じ（preview は認可の後に `feature_disabled`、commit・照合は既存の行からの replay・`idempotency_conflict`・`idempotency_in_progress` だけを返し、ほかは書かずに `feature_disabled`）。
- **確かめ（preview と commit で同じ関数、`validateRescheduleProposal` と同じ順）**: 認可（店舗スタッフは自店舗）→ 版（`version_conflict` を状態より先に返す。commit の replay が 008 と同じに働くため）→ 状態（`pending_approval` か `confirmed`、チェックイン済みも可）→ メニュー（1〜12 件・重複なし・同じ店舗・新しく足すものは有効・今付いているものは無効でも可・5 分刻み）→ 予約の長さ（`resolveTotalTreatmentDuration` の `durationMinutes` がそのまま予約の長さ。片付けの 5 分を含む。施術時間はそこから 5 分を引いた値。235 分の上限はこの関数の中）→ 変更が無ければ `no_change` → 予約の長さが変わるとき（`lockPlan = rewrite`）だけ、営業時間と休業（`ensureBusinessTime`、メンズの受付時間は当てはめない）と、枠・お客様の時間・外部ブロックの重なり（`findPreviewConflict`、自分の予約を除く）。長さが同じなら、重なりも外部ブロックも見ない。
- **操作行の書き込み**: 確保（`started`）、照合の挿入（`not_applied`）、未適用への更新は、どれも 008 の `changeWriteAuthorization` と同じ条件（`adminWriteSnapshot(admin)` と `EXISTS (SELECT 1 FROM reservations WHERE id = ? AND store_id = ?)`）を付けた `INSERT … SELECT … WHERE` / `UPDATE … WHERE` にする。確保が権限で 0 行なら行を読み直し、自分の行でなければ `forbidden` を返して何も書かない。
- **保存の batch**（ADR 0001 の不変条件 1）:
  1. `adminWriteGuard`
  2. 予約の UPDATE: `service_id`（新しい並びの最初）、`lockPlan = rewrite` なら `duration_minutes`・`end_at`、`google_sync_state = 'pending'`、`version + 1`、`updated_by` に batch の印。条件は版・状態（`pending_approval` か `confirmed`）・店舗・席・お客様・LINE のつながり・承認の期限（読んだ値と同じ。008 の `pending_expires_at IS ?`。期限が過ぎていても、期限切れの処理の前なら変えられる）・`started` の操作行。`lockPlan = rewrite` のときだけ、新しい範囲の外部ブロックが無いことも条件にする。
  3. 監査の行（`admin_reservation_menu_changed`。この行が操作の印）。`changes() = 1` と自分の UPDATE を条件にする。
  4. ここから後のすべての文に `applied`（予約が `expectedVersion + 1` で `updated_by` が印、かつ監査の印がある）を付ける。0 行の UPDATE の後では、どれも何も書かない。
  5. `lockPlan = rewrite` のときだけ、ロックの解放の履歴・削除・新しい範囲の挿入（承認待ちは `pending` と期限を保つ。履歴の理由は `admin_menu_change`）。
  6. `reservation_services` の削除と、新しい並びの挿入（その時点のメニュー名と施術の長さの控え）。
  7. メニューの確かめ（D13、`applied` の条件付き）: 選んだメニューの店舗と施術の長さが確認のときと同じで、新しく足すものが有効であることを、`idempotency_keys` の scope の CHECK を破る仕組みで確かめる。今付いているか新しく足すかは、保存の前に読んだ一覧で分ける。席の有効は見ない（席は変えない）。
  8. Google の仕事（`reservation:<id>:google:upsert:revision:<新しい版>`）。
  9. 操作行を `succeeded` に（Google の仕事があり、`reservation_services` の行の数が新しい並びの数と同じことも条件）。
  10. 最後の確かめ: 自分の UPDATE が当たったのに、印・成功の行・メニューの行の数がそろわなければ、版を 0 にして batch ごと戻す（`restoreActor` と同じ形）。
- **リマインダー**（FR-016、[research.md](research.md) の D7）: 「版 `r` から今の版までが、メニューの変更の成功だけで上がった」（`COUNT(DISTINCT applied_version) = 今の版 - r`）を 1 つの SQL の断片にして、3 か所で使う。送信の判定（`src/line/notifications.ts` の `customerNotificationEligibilitySql` と、同じ判定の JS）は、`r` が今の版より小さくてもこの判定が成り立てば送る（版が同じ枝と、版の無い古い鍵の枝は変えない）。選び出し（`src/notifications/reminder-dispatcher.ts`）は、この判定が成り立つ版 `r` の仕事があり、それが古いとして閉じられていなければ、新しい仕事を作らない。前の版の仕事は、届いていればそのまま、送る前・送信中・再送待ちならそのまま送られる（送り直しは同じ `X-Line-Retry-Key` なので 2 通にならない）。メニューの変更の無い予約の今の動き（`test/notifications-reminder-version-supersede.test.ts`）は変わらない。
- **Sentry**: `src/sentry-path-templates.ts` に、2 つの入口の型（`/api/admin/reservations/:id/menu-change/preview` と `/commit`）を、時刻の変更の型の隣に足す（予約の ID を Sentry に出さないため。`test/sentry-traces-sampler-path-normalize.test.ts` の整合の試験が見張る）。
- **ログ**: 新しい経路の console の記録は、予約の ID・操作の ID・理由の符号だけにする。失敗の記録のエラーは `errorText`（`src/logging.ts`、公開 #124 で入る共通の消し込み）を通し、生のエラーの文を出さない（#124 の構文木の見張り「log no raw error message」が新しいコードにも効く）。お客様の名前・電話番号・LINE の ID は出さない。
- **監査の表示**: `admin-app/src/lib/audit-format.ts` に「予約のメニューを変更」を足す。
- **権限の表**: `docs/admin-authz-matrix.md` に preview と commit の 2 行（008 の 2 行と同じ書き方: `adminWriteGuard`、予約の行の条件付きの書き込み、通常の保存・照合・replay の認可の確かめ直し）。`/me` の行（`menuChange` と条件）、店舗スタッフの役割の操作の一覧、書き込みの中で操作者を確かめ直す操作の一覧も直す（同期の試験はこれらの欄を見ないので、手で確かめる）。失敗の符号は今の `AdminApiFailureCode` の中のものを使い、新しい符号は作らない（`test/admin-error-codes-drift.test.ts` が見張る）。

### 3. 管理画面（PR-B に同梱）

- **`/me` の受け渡し**: `admin-app/src/providers/auth-context.ts` に `menuChange?: boolean`、`auth-provider.tsx` で `data.menuChange === true`（欠けている・真偽でないときは false）。
- **状態の持ち主**: `AppRoutes` が `admin-app/src/hooks/use-reservation-menu-change.ts` のフックを 1 つ持ち、4 つの画面（`pages/schedule.tsx`・`pages/schedule-v2.tsx`・`pages/reservations.tsx`・`pages/customers.tsx`）が context で受け取り、`ReservationDetailPanel` に `menuChange={{ disabled, change }}` として渡す（008 の `calendarReschedule` の `disabled`・`change` と同じ）。詳細は、`disabled` が false のときだけ「メニューを変更」を出す。ダイアログや詳細の中では作らない。provider が `useAuth().menuChange` をフックに渡す。フックは、切り替えがオフか、`feature_disabled` を受けて止まっている間（`/me` を取り直すまで）は `disabled` を true にし、詳細は新しい変更の入口（「メニューを変更」）を出さない。ただし鍵を持っている間（送信中・結果不明）は、その状態・「確認する」・ほかの書き込みとの排他を返し続ける（ADR 0001 の照合期間。停止中も手で照合する）。鍵も無くオフのときは何も返さず、画面は prop を渡さない。
- **フックの状態**: 待機・確認中・確認済み・保存中・結果不明（鍵・本体・送った時刻）。ページや外枠が変わっても鍵を保ち、ページを離れたら途中の選択と完了した変更の通知を消す。結果不明の間は、ダイアログや詳細を閉じても、別の予約を開いても鍵を捨てず、その予約の詳細で「保存できたか確認できていません」と「確認する」を出す。鍵を捨てるのは、照合の結果・成功・24 時間（送ってから端末が起きている時間で数える。画面に戻ったときにも確かめる。眠っても時計が進まない端末では実際の時刻で 24 時間を過ぎても残るが、サーバーは操作の行を消さないので、後の照合も正しく答える）・ログインの範囲の変化・ページの再読み込みのときだけ。閉じる操作は、保存中（送信中）だけ受け付けない。詳細の `onOpenChange` の守り（`reservation-detail-panel.tsx:550`）は今、時刻の変更の `pending`（送信中だけ）を見ているので、メニューの送信中もそこに足す。結果不明の間は閉じてよく、鍵は共有のフックに残る。予約が変わったときの初期化（`:365`）は詳細の中の状態だけを戻し、共有のフックが持つ結果不明と鍵には触れない。
- **ほかの操作との排他**: 詳細の中で `menuChangeBusy = menuChange?.change の 送信中 または 結果不明` を、今の `calendarChangePending`（`:398`。時刻の変更の `busy`）にまとめ、変更を戻す（`:833`）・承認や却下などの操作（`:452`・`:789`）・`calendarChangeUnavailable`（`:402`）に効かせる。メニューの変更で「カルテを開く」を止めるのは送信中だけ。`calendarReschedule` を持たない画面でも、承認・却下・時刻・長さのボタンを止める。逆に、時刻の変更が送信中・結果不明・読み直し中のときは「メニューを変更」を押せない。
- **ボタンを出す条件**: `canChangeReservationMenu(reservation)` = 状態が `pending_approval`・`confirmed`・`checked_in` のいずれか。`use-reservation-menu-change.ts` に置き、`use-calendar-reschedule.ts:154` の `canChangeReservationTime` と同じ形にする。
- **メニューの選び方の共有**: `reservation-create-panel.tsx` の非公開の `ServiceSelectionFieldset` を `admin-app/src/components/schedule/service-picker.tsx` に切り出して export する。任意の prop だけを足す: `idPrefix`（既定は今の `rcp-service`。作成の画面の DOM は同じ）、無効だが今付いているメニューの印と注意の文（既定は無し）。`ServiceChoice` の型も export する。作成の画面の試験は変えずに通し、切り出した部品の既定の DOM が今と同じことを試験で確かめる。
- **ダイアログ**: `admin-app/src/components/schedule/reservation-menu-dialog.tsx`（モーダル。開いている間は作成の画面と並ばない）。選べる一覧は、予約の店舗の有効なメニューと、予約に今付いているメニュー（無効でも。`settings.services` は無効も含む）。今付いている無効のメニューには「使われていないメニューです。外すと選び直せません」を出す。最初の選択は `detail.serviceIds ?? [detail.serviceId]`。件数（12 件）と施術時間（235 分）の限度の説明は、作成の画面と同じ文を出す。「確認」で preview → 前後の表（メニュー・施術時間・予約の長さ・終了）、Google の行（店舗が Google につながっているときだけ。判断は `settings.stores[].googleCalendarId` で、`reservation-detail-panel.tsx:81` と同じ）、「お客様へは通知されません」→「変更する」で commit。重なりなどの理由、版の不一致、結果不明を spec 008 と同じ文で扱う。成功で `['reservations']`・`['customers']` を読み直す（前方一致で詳細の鍵も含む）。閉じたら「メニューを変更」へフォーカスを戻す。

### 4. 文書

- 公開: `docs/admin-authz-matrix.md`（上の 2 の「権限の表」）、この spec の文書。
- 非公開（採用の PR で）: PR-A の採用で、`docs/SPEC.md:170` の「成功済み予約の所要時間・ロックは後のメニュー変更で書き換えない」を、メニューの定義の変更（施術時間の変更・無効化）の話だと分かる文に直す（今の動きのまま、spec 011 と食い違わないように先に直す）。PR-B の採用で、管理画面の予約の操作に、メニューの変更の決まり（対象の状態・予約の長さ・通知なし・Google・監査・本番の切り替え）を足す。PR-A の採用では migration の関門も直す（上の 1）。

### 5. 出し方の順序

1. PR-A（migration 0062）を公開 main へ → 非公開へ採用（migration の関門の番号を上げる）→ staging → 本番へ昇格（今の Worker のまま動くことを確かめる）。
2. PR-B（サーバーと管理画面。本番では切り替えでオフ）。PR を出す前に `/speckit-converge` と、新しいセッションの `/speckit-verify-tasks` を行い、結果を `tasks.md` に書いて PR に含める（憲法の流れ 3・4。PR-A と PR-C も、その PR の作業の分を同じく確かめる）→ 採用（staging へ出る）→ staging でオーナーのアカウントの Chrome から試す（架空のお客様・先の日付の予約）→ 本番へ昇格（オフのまま）。本番でオフであることは、`ENVIRONMENT=production` の単体の試験（`test/admin-calendar-v2-switch.test.ts` を手本にした新しい試験: `/me` の `menuChange` が false、preview・commit・照合が書かずに `feature_disabled`）と、配備した SHA で確かめる（本番の配備の smoke の試験は `/me` を読めない）。
3. 確認用環境で問題が無ければ、オーナーの確認を待たずに次へ進む（2026-12-06 の承認）。問題があれば、直す PR を新しく作り（試験・レビュー・CI）、採用し直してから staging で確かめ直す。
4. PR-C（本番を開く: 切り替えの条件に `production` を足し、上の試験の本番の期待を true にする。権限の表の `/me` の行も直す）→ 採用 → staging → 本番へ昇格。本番では読むだけの確かめもしない（本番の管理画面は開かない）。確かめは試験と配備した SHA。確認用環境の画面は、この後にオーナーへ報告する。本番の予約は変えない。

PR-A と PR-B は、公開 main へ別々にマージする（憲法 V）。PR-B は、PR-A の採用と本番への昇格（今の Worker のまま動くことの確かめ）が終わるまで、公開 main へマージしない。実装と試験は、#124 と PR-A が公開 main に入った後の main から始めてよい（T010）。

## Project Structure

### Documentation (this feature)

```text
specs/011-reservation-menu-change/
├── spec.md
├── plan.md                       # この文書
├── research.md                   # 決めたことと理由
├── data-model.md                 # 表・スナップショット・状態
├── quickstart.md                 # 確かめ方
├── contracts/
│   └── reservation-menu-change.md
├── checklists/
│   ├── requirements.md
│   └── security.md               # /speckit-checklist（/speckit-tasks の前）
└── tasks.md                      # /speckit-tasks が作る
```

### Source Code (repository root)

```text
migrations/
└── 0062_reservation_menu_change_operations.sql     # 新（PR-A）
src/
├── admin/
│   ├── reservation-menu-change.ts                  # 新: preview・commit・check
│   └── reservation-reschedule.ts                   # 共有する部品の export だけ
├── reservations/
│   └── transitions.ts                              # ロックの付け直しを切り出す（振る舞いは同じ）
├── line/
│   └── notifications.ts                          # メニューの変更だけで上がった版でも、前の版のリマインダーを送る
├── notifications/
│   └── reminder-dispatcher.ts                      # メニューの変更だけで上がった版でリマインダーを作り直さない
├── routes/
│   └── admin-api.ts                                # 入口 2 つ、/me の menuChange（2 つの返し方）
├── runtime-config.ts                               # isReservationMenuChangeEnabled
└── sentry-path-templates.ts                        # 入口 2 つの型
admin-app/src/
├── providers/
│   ├── auth-context.ts                             # menuChange
│   └── auth-provider.tsx                           # data.menuChange === true
├── components/schedule/
│   ├── service-picker.tsx                          # 新: 作成の画面から切り出す
│   ├── reservation-create-panel.tsx                # 切り出した部品を使う（DOM は同じ）
│   ├── reservation-menu-dialog.tsx                 # 新
│   └── reservation-detail-panel.tsx                # 任意の prop menuChange、排他
├── hooks/
│   └── use-reservation-menu-change.ts              # 新（管理画面全体で 1 つ）。canChangeReservationMenu も置く
│                                                   # （use-calendar-reschedule.ts:154 の canChangeReservationTime と同じ形）
├── lib/
│   └── audit-format.ts                             # 監査の表示の文
├── pages/
│   ├── schedule.tsx, schedule-v2.tsx, reservations.tsx, customers.tsx
└── components/customers/customer-detail-panel.tsx  # menuChange を受け取って詳細へ渡す
docs/
└── admin-authz-matrix.md
test/
├── migration-reservation-menu-change-operations.test.ts   # 新
├── admin-reservation-menu-change-request.test.ts           # 新: 要求の形（DB の前）
├── admin-reservation-menu-change-preview.test.ts           # 新: 確認・断る理由
├── admin-reservation-menu-change-commit.test.ts            # 新: 保存の batch・batch の中の確かめ
├── admin-reservation-menu-change-recovery.test.ts          # 新: 冪等・照合・割り込み・権限・0 行の batch
├── admin-reservation-menu-change-switch.test.ts            # 新: ENVIRONMENT ごとの切り替え
├── reservation-reminder-dispatch.test.ts（既存）            # 扱い済み・未送信・時刻の変更との組み合わせ
├── notifications-reminder-menu-change.test.ts               # 新: メニューの変更だけの版で前の版のリマインダーを送る（`notifications-reminder-version-supersede.test.ts` は変えない）
├── admin-authz-matrix-sync.test.ts（既存）                  # 権限の表の 2 行が入口と合うこと
└── sentry-traces-sampler-path-normalize.test.ts（既存）     # 入口の型の整合

非公開側（採用の PR）:
├── .github/workflows/migrations-guard.yml                  # THRESHOLD=63、0062 の説明
├── test/migrations-guard.test.ts                           # 0062 を受け入れ、0063 を拒む
└── docs/SPEC.md                                            # メニューの変更の決まり
```

**Structure Decision**: 今の Worker（`src/`）と管理画面（`admin-app/`）の構成のまま。新しいモジュールはサーバーの 1 つ、画面の 3 つ（フック・ダイアログ・切り出しの部品）。

## Complexity Tracking

憲法を破る点は無い。似た表が 2 つになること（`reservation_change_operations` と `reservation_menu_change_operations`）は、[research.md](research.md) の D2 のとおり、生きている表の作り直し（trigger と CHECK を含む）を避け、元に戻す処理の取り違えを作らないための選択で、表の形はそろえる。
