# Research: 既存の予約のメニューを、後から管理画面で変更する

基点 `7f63b7f` のコードを読んで決めた（2026-12-06）。行番号はその時点のもの。同じ日に、計画の反証のレビューの確かな指摘 20 件を反映した。

## D1. 入口と契約: 時刻の変更とは別にする

- **Decision**: `POST /api/admin/reservations/:id/menu-change/preview` と `.../menu-change/commit`（照合は `?mode=check`）を新しく作り、契約の識別子を `reservation-menu-change-v1` にする。中身の流れ（認可 → 冪等の解決と切り替え → 確かめ → 操作行の確保 → batch → 結果の保存）は `src/admin/reservation-reschedule.ts` の `commitAdminRescheduleReservation` と同じにする。
- **Rationale**: 時刻の変更の契約 `calendar-interactions-v1` は、要求の形を厳しく決めている（intent は `move`・`resize`・`undo` のどれか 1 つ、鍵の数も固定）。そこへメニューを足すと、進行中の公開 source の spec 008（`specs/008-admin-calendar-ux`）の parser・スナップショット・「元に戻す」に手を入れることになる。別の入口なら、008 の試験と動きに触れずに済み、旧 API への切り替えも起こらない。
- **Alternatives considered**:
  - 008 の intent に `{ kind: "menu" }` を足す: 共有の厳しい parser、スナップショットの形（時刻の窓）、Undo の読み取り（`readUndoSource` は種類を見ない）を全部直す必要があり、008 の回帰の危険が大きい。
  - 承認・取消と同じ旧い形（`idempotency_keys` の `admin_action`）で 1 つの入口にする: 移行が要らず小さいが、結果の照合（未適用の確定）が無く、憲法 VII に反する。

## D2. 操作の記録: 別の表 `reservation_menu_change_operations`

- **Decision**: migration `0062` で新しい表を作る。列・CHECK・trigger は `migrations/0061_reservation_change_operations.sql` と同じ形にし、`kind`・`inverse_of_operation_id` は持たない。冪等キーに長さの CHECK（128 字まで、NUL を含まない）を足す（鍵の形は D3 で 109 字に決まるので、入口の確かめの上に重ねる守り。`length()` は NUL で止まる）。成功の結果の JSON の 3 列も NUL を含まないことを CHECK で縛る（`json_valid()` も NUL で読むのを止めるので、後ろが残ると読み戻せない）。
- **Rationale**: `reservation_change_operations.kind` の CHECK は `move`・`resize`・`undo` だけで（`0061:12`）、SQLite は CHECK を変えられない。変えるには、本番で使っている表（trigger 2 つ）を作り直す必要がある。新しい表なら追加だけで、今の Worker はこの表を読まないので互換（憲法 V）。Undo（`readUndoSource`、`reservation-reschedule.ts:445`）はこの表を読まないので、メニューの変更を時刻の窓として戻す取り違えも起きない。
- **Alternatives considered**: 表の作り直し（危険が大きい、trigger の作り直し）、`idempotency_keys` への同居（scope と status の CHECK が合わない、`0001:288–300`）。

## D3. 要求の形・冪等キー・要求の hash・確認の照合値

- **Decision**:
  - 要求の形は、DB に触れる前に入口で確かめる（008 の `src/routes/admin-api.ts:490–501` と同じ）。preview の本文はちょうど 3 項目（`contractVersion`・`expectedVersion`・`serviceIds`）、commit は 5 項目（それに `idempotencyKey`・`previewFingerprint`）。`serviceIds` の各要素は 1〜128 字の文字列で、それ以外は `invalid_request`（`normalizeServiceIds` のように黙って捨てない）。
  - 冪等キー: `menu-v1:<UUID>:<previewFingerprint の SHA-256>`。形の正本は data-model.md §7 の正規表現（UUID の部分は 008 の `CALENDAR_IDEMPOTENCY_KEY`、`src/routes/admin-api.ts:490` と同じく大文字・小文字の 16 進、最後は小文字の 16 進 64 字）。画面が「変更する」ごとに 1 回作り、照合まで同じものを使う。照合値と合わない鍵は確保の前に `idempotency_conflict`。
  - `previewFingerprint`: 形は `^[0-9a-f]{64}$`。契約の識別子・予約 ID・操作者・版・前後（メニューの ID・施術時間・有効かどうかの並び、予約の長さ、開始・終了）・`lockPlan`・Google の予定・通知の予定から作る。時刻や期限は入れない。
  - 要求の hash: 契約の識別子・予約 ID・`expectedVersion`・メニューの ID の並び（順番どおり）・`previewFingerprint` の SHA-256。`mode` は入れない。
- **Rationale**: ADR 0001 の決定 (b) と同じ。鍵の頭を `calendar-v1:` と分けて、取り違えを読みやすくする（表も別なので重ならない）。形を入口で縛ると、照合（`?mode=check`）が新しい鍵ごとに残す行の大きさも決まる。

## D4. 施術時間と予約の長さ

- **Decision**: 選んだメニューの今の `services.duration_minutes` を、予約のときと同じ `resolveTotalTreatmentDuration`（`src/reservations/slot-times.ts:101–114`）に渡す。返る `durationMinutes` は、写真の追加の吸収（`applyPhotoComboDuration`）の後の施術の合計に、片付けの 5 分（`RESERVATION_INTERVAL_MINUTES`、`calculateReservationDuration` の `:68–69`）を**もう足した値**で、これがそのまま予約の長さ（`reservations.duration_minutes`）になる。終了 = 開始 + その値。さらに 5 分を足さない。施術時間だけが要るところ（スナップショット・監査）は、`durationMinutes - 5` を使う。235 分の上限は、関数の中で 5 分を足す前の合計に当てる（超えたら `duration_limit_exceeded` → `invalid_request`）。前に手で変えた長さ（`resize`）は置き換える。メニューの一覧の控え（`reservation_services.duration_minutes`）には、予約のときと同じく各メニューの施術の長さをそのまま入れる（`slot-times.ts:187–191`）。
- **Rationale**: オーナーの決定（終了時刻も変える）と、予約の作成と同じ計算で食い違いを作らないため。カット 60 分をカラー 90 分に変えると、予約の長さは 65 分から 95 分になる（10:00 開始なら終了 11:35）。施術の合計が 235 分なら予約の長さは 240 分で、枠は 48 個（`transitions.ts` の上限）に収まる。
- **試験**: 60→90 分で 95 分・終了 11:35、合計 235 分で 240 分、240 分（5 分刻みのメニューで作れる、上限を超える最小の合計）で `invalid_request`。

## D5. 選べるメニュー

- **Decision**: 1〜12 件、重複なし。新しく足すメニューは、予約の店舗の有効なもの（`active = 1`、施術の長さが 5 分の倍数で正）。予約に今付いているメニュー（`reservation_services` か、控えの無い古い予約は `reservations.service_id`）は、無効になっていても残せる。並びの最初を `reservations.service_id` にする。
- **Rationale**: 確定・承認待ちの将来の予約が使うメニューは無効にできない（`settings-services.ts:381–402`）が、開始を過ぎた予約などで無効のメニューが残ることはある。記録を無理に変えさせない。他店舗のメニューは、DB の trigger（`0056:15–26,56–74`）も断る。

## D6. 確かめの順と重なり

- **Decision**: 確かめの順は `validateRescheduleProposal`（`reservation-reschedule.ts:544–550`）と同じにする: 認可 → 版（`version_conflict`）→ 状態（`invalid_transition`）→ メニュー → 予約の長さ → 変更の有無。版を状態より先に見るので、古い版で終わった予約に送ると `version_conflict` が返り、commit の replay（同じ鍵を読み直して成功済みなら replay）が 008 と同じに働く。
- 予約の長さが変わるとき（`lockPlan = rewrite`）だけ、営業時間・休業（`ensureBusinessTime`。メンズの受付時間は当てはめない、`serviceIds` を渡さない）と、枠・お客様の時間・外部ブロックの重なり（`findPreviewConflict`、自分の予約の枠を除く、`reservation-reschedule.ts:489–520`）を確かめる。保存の batch の予約の UPDATE も、外部ブロックが無いことの条件（`ACTIVE_EXTERNAL_BLOCK_OVERLAP_SQL`、`:485`）を `lockPlan = rewrite` のときだけ付ける。予約の長さが同じなら、確認でも保存でも、重なり・外部ブロック・営業時間を見ず、枠も付け直さない。
- 保存の batch では、UNIQUE の衝突を `slot_unavailable`・`customer_time_conflict` に、休業の trigger（`store_closed`）を `store_closed` に、メニューの確かめ（D13）を `service_not_available` に読み替える（時刻の変更と同じ）。
- **Rationale**: 時刻の変更の resize と同じ規則（契約 008 の第 3 章 5 分単位の検証）。予約の後に外部ブロック（Google の取り込みやスタッフの作成）が重なることはあるので、長さが同じ変更で外部ブロックを条件にすると、確認は通るのに保存の UPDATE が 0 行になり、誤った理由（`operation_not_applied`）で断ってしまう。チェックイン済みは対象に入れるので、予約の UPDATE は `transitions.ts` の `checked_in_at IS NULL` を含む文を使わず、新しいモジュールで書く。ロックの付け直しの部分だけを切り出して共有する（`transitions.ts:291–362`）。
- **試験**: 外部ブロックに重なっている今の予約で、同じ長さのメニューへの変更が `succeeded` になる。長さを変えて外部ブロックに重なると、確認で `slot_unavailable`、保存も同じ。

## D7. リマインダーは、メニューの変更が無かったときと同じに届ける

- **Decision**: メニューの変更だけで上がった版では、リマインダーの仕事を作り直さず、前の版で作った仕事をそのまま有効にする。「メニューの変更だけ」の判定を 1 つの SQL の断片にまとめ、3 か所で使う: その予約のリマインダーの仕事の版 `r`（鍵の `:revision:<r>`。`r` は今の版より小さい）から今の版までのすべての版が、メニューの変更の成功で説明できる。式は `(SELECT COUNT(DISTINCT applied_version) FROM reservation_menu_change_operations WHERE reservation_id = <予約> AND status = 'succeeded' AND applied_version > r AND applied_version <= <今の版>) = <今の版> - r`（`DISTINCT` は、同じ版の成功の行が 2 つあっても、時刻の変更をメニューの変更に見せないため）。索引 `(reservation_id, status, applied_version)` を使う。
  - 送信の判定（`src/line/notifications.ts` の `customerNotificationEligibilitySql`、`:916–922`、と同じ判定の JS、`:1051–1058`）: 今は鍵の版が今の版と同じときだけ送る。これに「`r` が今の版より小さく、メニューの変更だけで上がった」枝を足す。版が同じ枝と、版の無い古い鍵の枝は変えない。JS は、`r` が今の版より小さいときだけ数える問い合わせを 1 回する。
  - 選び出し（`src/notifications/reminder-dispatcher.ts` の `FIND_ELIGIBLE_SQL`、今の `NOT EXISTS` は `:77–80`）: その予約に、版 `r` のリマインダーの仕事（`template_key = 'reservation_reminder'`）があり、メニューの変更だけで今の版になっていて、その仕事が古いとして閉じられていない（`status = 'succeeded'` かつ `last_error = 'superseded_by_reservation_state'` ではない）なら、新しい仕事を作らない。前の版の仕事は、`dedupe_key` の一意の索引の範囲（`'reservation:<予約>:template:reservation_reminder:revision:'` 以上、同じ頭の最後の `:` を `;` にしたもの未満）で探し、表ごと読まない。メニューの変更の成功の行が無い予約は、先にこの表の索引で数えて飛ばす。登録は 1 つの `INSERT … SELECT … WHERE` にして、鍵の版は同じ文の中で読んだ予約の今の版にし、上の条件と開始前などの選び出しの条件も同じ文で確かめ直す（選んでから登録するまでにメニューの変更が挟まっても、今の版の仕事を 1 つだけ作る。重ねて走る選び出しは同じ鍵になり、`INSERT OR IGNORE` で 1 つに残る。登録が 0 行にならないので、その回のリマインダーを取りこぼさない。前の案では古い版の仕事が送るときに閉じられたので要らなかった守り）。
  - 前の版の仕事の状態ごとの動き（変更が無かったときと同じ）:
    - 届いた・送らないと決めた（月の上限 `suppressed_line_monthly_soft_cap`、本番以外のチャネル `suppressed_non_production_line_channel`）・あきらめた（`dead`・`failed`）: そのまま。新しく作らない。
    - 送る前（`queued`・`retryable`）・送信中（`processing`）: 古いとして閉じられず、その仕事のまま送られる。新しく作らない。送ったか分からないまま `retryable` に戻った仕事は、同じ `X-Line-Retry-Key`（仕事の ID、`notifications.ts:1281`）で送り直すので、LINE が先に受け付けていれば 409 を受けて「届いた」として閉じ、2 通にならない（`:1290` 付近）。LINE がこの鍵で重ねて受け付けないのは最初の要求から 24 時間（LINE の決まり）なので、それより後の送り直しは 2 通目を止められないが、これはメニューの変更が無い仕事の送り直しと同じ。
    - 古いとして閉じられた（メニューの変更だけの版では起きない。ほかの理由で閉じられていたとき）: 今どおり、今の版で作り直す。
  - 開始時刻の変更など、メニュー以外の理由で版が上がると判定は成り立たず、今どおり古い仕事は閉じられ、新しい版で作られる。
- **Rationale**: リマインダーの文面は送るときに作り、中身は日時と店舗だけ（`notifications.ts` の `buildReservationBodyLines`）。メニューの変更では開始時刻も店舗も変わらないので、前の版の仕事を送っても文面は変わらない。前の案（前の版の仕事を古いとして閉じ、次の選び出しで作り直す）は、送信中の仕事を待つ 1 回分の遅れ、開始の直前に閉じられたときの取りこぼし、送ったか分からない仕事の 2 通という窓を生んだ。前の版の仕事を有効のまま送れば、どれも生まれない。判定は、メニューの変更の成功の行がある予約にしか効かないので、ほかの予約と経路のリマインダーの動きは変わらない（`test/notifications-reminder-version-supersede.test.ts` を変えずに緑）。
- **試験**:
  - 選び出し（`test/reservation-reminder-dispatch.test.ts`）:
    - (a) 版 `r` のリマインダーが届いた → メニューの変更 → 新しい仕事を作らない。続けて開始時刻を変えると、今どおり作る。
    - (b) 版 `r` が queued・retryable・processing → メニューの変更 → 新しい仕事を作らない。
    - (c) 版 `r` が届いた → 時刻の変更で `r+1` が作られ未送信 → メニューの変更で `r+2` → 新しい仕事を作らない（`r+1` の仕事が送られる）。
    - (d) 版 `r` が dead → メニューの変更 → 作らない。月の上限・本番以外のチャネルで送らなかった仕事も同じ。
    - (e) 版 `r` が古いとして閉じられていた → メニューの変更 → 今の版で作る。
    - (f) 版 `r` → 時刻の変更 → メニューの変更（同じ版の成功の行が 2 つある場合も）→ 判定は成り立たず、今どおり作る。
  - 選び出しの `INSERT … SELECT` の `EXPLAIN QUERY PLAN`（2026-12-06 に足した試験）は、`notification_jobs` を表ごと読まないこと（`dedupe_key` の一意の索引の範囲）を固定する。同じ文の計画に `SCAN notification_logs` が出るのは、SQLite の外部キーの内部処理で、ほかの `notification_jobs` への `INSERT … SELECT`（予約の作成・時刻の変更など）も同じ。node の SQLite（3.54.1）での確認で、D1 では未確認。送る側の「新しい仕事が無い」確かめの `SCAN newer` は、この変更の前からある（`notification_jobs` に `reservation_id` の索引が無いため。直すには migration が要るので、この spec では扱わない）。
  - 送信（`test/notifications-reminder-version-supersede.test.ts` は変えずに緑。メニューの変更の試験は同じ形で足す）:
    - 版 `r` の queued の仕事 → メニューの変更 → 古いとして閉じずに送る（文面の日時は今の予約から）。
    - 版 `r` の retryable の仕事（前の送信が LINE に届いていた）→ メニューの変更 → 送り直しが 409 を受けて「届いた」として閉じ、2 通目を送らない。
    - 版 `r` → 時刻の変更 → メニューの変更 → 今どおり古いとして閉じる。
- **Alternatives considered**:
  - 前の版の仕事を古いとして閉じ、新しい版で作り直す（前の案）: 上の 3 つの窓が生まれ、SC-004 を例外なしに満たせない。
  - 保存の batch で、新しい版のリマインダーの仕事を「送り済み」の印として入れる: 送っていない通知が送り済みに見え、通知の記録と運用の集計を汚す。
  - リマインダーの鍵を版ではなく開始時刻にする: 既存の鍵との移行が要り、時刻の変更などほかの経路の振る舞いも変わる。

## D8. Google カレンダー

- **Decision**: 保存の batch で `calendar_sync_jobs` に upsert の仕事を入れる（鍵 `reservation:<id>:google:upsert:revision:<新しい版>`、`reservation-reschedule.ts:411`）。`calendar-sync.ts` は変えない。予定の題名は `reservation_services.name_snapshot` から、終了は `end_at` から作られる（`src/google/calendar-sync.ts:230–261,363–371`）。
- **Rationale**: 時刻の変更と同じ仕組みで、仕事は予約と同じ取引で確定する。控えの無い古い予約は、今は Google の題名が「メニュー未登録」になるが、変えた後は控えができて直る。

## D9. 切り替え（本番を閉じる）と、画面への受け渡し

- **Decision**: `src/runtime-config.ts` に `isReservationMenuChangeEnabled(env)` を足し、`ENVIRONMENT` が `staging` か `local` のときだけ true にする。環境変数は足さない。`GET /api/admin/me` の 2 つの返し方（`local` と通常、`src/routes/admin-api.ts:280–315` 付近）の両方が `menuChange: isReservationMenuChangeEnabled(c.env)` を返す。管理画面は `admin-app/src/providers/auth-provider.tsx` で `data.menuChange === true`（欠けている・真偽でないときは false）を context に入れ、`auth-context.ts` に `menuChange?: boolean` を足す。本番で開くのは、確認用環境で確かめて問題が無かった後の別の PR（条件に `production` を足す）とする（オーナー承認、2026-12-06）。
- 本番でオフであることの証拠は、`ENVIRONMENT=production` の単体の試験（`test/admin-calendar-v2-switch.test.ts` を手本にする: `/me` の `menuChange` が false、preview・commit・照合が書かずに `feature_disabled`、staging と local では true）と、配備した SHA にする。本番の配備の smoke の試験は `/api/health` と管理画面の入口の応答しか見ず、`/me`（Access の JWT が要る）を読めないので、証拠にしない。PR-C は、この試験の本番の期待を true に変える。
- **Rationale**: 憲法 I（新しい書き込みの経路は staging だけで有効な切り替えの後ろ、本番は別の変更）。確認用環境で止めたり付けたりする必要は無いので、`ADMIN_CALENDAR_V2_ENABLED` のような値（配備の手順・`--keep-vars` の注意・値の検査）を増やさない。
- **Alternatives considered**: 環境変数（`ADMIN_RESERVATION_MENU_CHANGE_ENABLED`）: 非公開側の値の適用・検査の手順と文書が増える。本番で値が残る心配もある。

## D10. 画面

- **Decision**:
  - `ReservationDetailPanel` に任意の prop `menuChange`（`{ disabled: boolean; change }`。008 の `calendarReschedule` の `disabled`・`change` と同じ形）を足し、prop があり `disabled` が false のときだけ「メニューを変更」を出す。`disabled` が true のときは入口を出さず、`change` が持つ状態（送信中・結果不明）・「確認する」・排他だけを効かせる。詳細は `useAuth` を読まず、prop だけを切り替えにする（今の詳細の試験は AuthProvider 無しで描く）。
  - 状態（送信中・結果不明と冪等キー）は、4 つの画面（`pages/schedule.tsx`・`pages/schedule-v2.tsx`・`pages/reservations.tsx`・`pages/customers.tsx` → `customer-detail-panel.tsx`）がそれぞれ 1 つ作るフック `use-reservation-menu-change.ts` が持ち、`menuChange={{ disabled, change }}` で詳細へ渡す（008 の `useCalendarReschedule` と `calendarReschedule` と同じ）。ダイアログや詳細の中では作らない。フックは `useAuth().menuChange` を読み、`feature_disabled` を受けたら `/me` を取り直すまで止める（`schedule-v2.tsx:177–183` の `meRevision`・`unavailableAt` と同じ形）。フックは、切り替えがオフか、`feature_disabled` を受けて止まっている間（`/me` を取り直すまで）は `disabled` を true にし、詳細は新しい変更の入口（「メニューを変更」）を出さない。ただし鍵を持っている間（送信中・結果不明）は、その状態・「確認する」・ほかの書き込みとの排他を返し続ける（ADR 0001 の照合期間。停止中も手で照合する）。鍵も無くオフのときは何も返さず、画面は prop を渡さない。
  - 結果不明は、ダイアログや詳細を閉じても、別の予約を開いても消えない。鍵を捨てるのは、照合の結果・成功・送った時刻から 24 時間（画面に戻ったときにも確かめる）のときだけ。閉じる操作は保存中（送信中）だけ受け付けない（詳細の閉じる守り `reservation-detail-panel.tsx:550` は時刻の変更の `pending` を見ているので、メニューの送信中もそこに足す）。結果不明の間は閉じてよい。
  - 詳細の中のほかの書き込みとの排他: メニューの送信中・結果不明を今の `calendarChangePending`（`reservation-detail-panel.tsx:398`）にまとめ、カルテ（`:620`・`:848`）・変更を戻す（`:833`）・承認や却下などの操作（`:452`・`:789`）・離れる理由・`calendarChangeUnavailable`（`:402`）に効かせる（閉じる守りは上のとおり送信中だけ）。`calendarReschedule` を持たない画面でも、承認・却下・時刻・長さのボタンを止める。逆に、時刻の変更が送信中・結果不明・読み直し中のときは「メニューを変更」を押せない。予約が変わったときの初期化（`:365`）は詳細の中の状態だけを戻し、画面のフックが持つ結果不明と鍵には触れない。
  - ボタンを出す条件は `canChangeReservationMenu(reservation)` = 状態が `pending_approval` か `confirmed`。チェックイン済みは、予約の詳細の API では `confirmed` と `checked_in_at` で届く（`checked_in` を返すのは 008 と 011 の preview・commit の応答だけ、`reservation-reschedule.ts:540`・`:1003`）。`use-reservation-menu-change.ts` に置き、`use-calendar-reschedule.ts:154` の `canChangeReservationTime` と同じ形にして、名前で意図を分ける。
  - メニューの選び方は、作成の画面の非公開の `ServiceSelectionFieldset`（`reservation-create-panel.tsx:216–280`）を `service-picker.tsx` に切り出して共有する。足す prop は任意のものだけ: `idPrefix`（既定は今の `rcp-service`）、無効だが今付いているメニューの印と注意の文（既定は無し）。`ServiceChoice` の型も export する。作成の画面の見た目と動き（DOM）は変えない。
  - ダイアログはモーダルにする（開いている間、作成の画面と並ばない。並ぶ場面が出たら `idPrefix` を分ける）。選べる一覧は、予約の店舗の有効なメニューと、予約に今付いているメニュー（無効でも。`settings.services` は無効も含む）。今付いている無効のメニューには「使われていないメニューです。外すと選び直せません」を出す。最初の選択は `detail.serviceIds ?? [detail.serviceId]`。施術時間の合計の表示は、今の `lib/service-selection.ts` の `totalServiceDuration` を使い、最後はサーバーの確認の結果を見せる。件数（12 件）と施術時間（235 分）の限度の説明は作成の画面と同じ文。Google の行は、店舗が Google につながっているとき（`settings.stores[].googleCalendarId`、`reservation-detail-panel.tsx:81` と同じ判断）だけ出す。サーバーは店舗によらず Google の仕事を入れる。つながっていない店舗の仕事は、今の同期の仕組みでは拾われずに残る（`src/google/calendar-sync.ts:409` の `stores.google_calendar_id IS NOT NULL`。予約の作成・時刻の変更と同じ）。
- **Rationale**: 憲法 VIII（共有の部品は任意の prop だけ、無いときは今と同じ）。作成と同じ選び方なら、スタッフが新しく覚えることが無い。状態を画面ごとの持ち主に置くのは、ADR 0001 の「鍵を失わない・自動で送り直さない」を、詳細を閉じたり予約を切り替えたりしても守るため。排他は、メニューの保存中にほかの書き込みが版を上げて、メニューの保存が `version_conflict` や結果不明になるのを防ぐため。

## D11. 通知

- **Decision**: お客様への通知の仕事は作らない。確認の結果の `notificationPlan` は `{ kind: "none", reason: "menu_change_not_notified" }` に固定し、画面は「お客様へは通知されません」と出す。
- **Rationale**: オーナーの決定（2026-12-06）。LINE の月 200 通の枠も使わない。

## D12. 監査

- **Decision**: `audit_logs` に `admin_reservation_menu_changed`（`actor_type = 'staff'`）を入れ、`metadata_json` に前後のメニュー（ID・名前・各メニューの施術の長さ、順番どおり）・前後の予約の長さ・終了時刻を入れる（項目は data-model.md §5）。お客様の名前・電話番号・LINE の ID は入れない。この行は batch の「操作の印」も兼ねる（ADR 0001 の不変条件 1）。画面の履歴の文は「予約のメニューを変更」。
- **Rationale**: 時刻の変更の監査（`reservation-reschedule.ts:1153–1166`）と同じ形。メニュー名はお客様の個人情報ではない。

## D13. 確認と保存の間にメニューが変わったとき

- **Decision**: 新しい確かめの文を書く。仕組みは `bookingCatalogGuard`（`slot-times.ts:122–139`）と同じで、`idempotency_keys` の scope の CHECK を破って batch ごと戻し、読み替えも `isBookingCatalogGuardError`（`:118`）→ `service_not_available` を使う。中身は違う: 選んだすべてのメニューの `(id, duration_minutes, store_id, active)` が保存の前に読んだ値（照合値に入れた値と同じ）と同じで、新しく足すものは `active = 1` を求める。今付いているメニューは、確認のときから無効なら無効のまま残せるが、確認の後に無効にされたら保存しない（FR-009）。確認の後に無効にされたときの応答は、見つかる所で決まる: 新しく足すメニューは、保存の前のメニューの確かめ（data-model.md §7 の順で照合値より前）で `service_not_available`。今付いているメニュー（確認のときは有効）は、そこでは通るが、照合値に有効・無効が入るので `preview_stale`。確かめと batch の間に無効にされたら、どちらも batch ごと戻って `service_not_available`。今付いているか新しく足すかは、保存の前に読んだ予約のメニューの一覧で分けて bind する（batch の中で `reservation_services` を読まない。入れ直しの後に読むと、すべてが今付いているに見える）。席（`store_resources.active`）は見ない（席は変えない）。この文も `applied` の条件を持ち、予約の UPDATE が 0 行なら何もしない。
- **Rationale**: 確認の後にメニューが無効にされたり長さが変わったりすると、古い長さでロックを付けてしまう。保存の前の確かめでも見るが、確かめと batch の間の変更は batch の中でしか防げない。`bookingCatalogGuard` をそのまま使うと、残してよい無効のメニューや、席を無効にした予約で、毎回断ってしまう。
- **試験**: 無効の今付いているメニューを残し、もう 1 件足す変更が通る。確認の後に新しく足すメニューを無効にすると `service_not_available`、今付いている有効なメニューを無効にすると `preview_stale`。確かめと batch の間に無効にすると、どちらも batch ごと戻って `service_not_available`。4 つの列をすべて比べるので、今付いているメニューが確かめと batch の間に有効に戻された場合も `service_not_available` になる（保守的。何も書かない。2026-12-06 に、この読み方でよいと決めた）。

## D14. batch の大きさ

- **Decision**: 予約の長さが変わるとき、文の数は `adminWriteGuard` 1・予約の UPDATE 1・監査 1・ロックの解放の履歴 1・削除 2・枠ごとに 3（最大 48 枠で 144）・メニューの削除 1・挿入（最大 12）・メニューの確かめ 1・Google 1・成功 1・最後の確かめ 1 で、最大 167。メニューの挿入は 1 件 1 文にする（bind の数を小さく保つ）。1 文の bind は 100 未満。
- **Rationale**: 枠ごとに 3 文を積む形は、本番で動いている手動予約の作成と時刻の変更（`transitions.ts:304–362`）と同じで、規模も同じ（48 枠で約 146 文）。D1 の 1 回の呼び出しあたりの問い合わせの上限との関係は、この本番の経路を根拠にした設計の前提とする。試験の node の SQLite（`test/helpers/sqlite-d1.ts`）は D1 の上限を再現しないので、試験は最大の場面（48 枠・12 件）で「文の数が 167 以下・各文の bind が 100 未満」を確かめるだけで、上限そのものの証拠にはしない。

## D15. 操作行の書き込みの認可

- **Decision**: 操作行への書き込み（確保の `started` の挿入、照合の `not_applied` の挿入、`started` から `not_applied` への更新）は、どれも 008 の `changeWriteAuthorization`（`reservation-reschedule.ts:1030`）と同じ条件を持つ: `adminWriteSnapshot(admin)` の SQL と `EXISTS (SELECT 1 FROM reservations WHERE id = ? AND store_id = ?)`。形は `INSERT … SELECT … WHERE <認可> ON CONFLICT (actor_id, idempotency_key) DO NOTHING` と `UPDATE … WHERE … AND <認可>`。確保が 0 行なら行を読み直し、自分の行でなければ（権限で書けなかった）`forbidden` を返して何も書かない。部品は、表の名前を受け取る形にして 008 と共有するか、同じ条件で書き直す。
- **Rationale**: ADR 0001 の不変条件 7（認可の無い操作者は永続の書き込みをしない）。入口で確かめた後、batch の前に店舗スタッフの所属が変わると、条件の無い書き込みは、もう扱えない予約に行を残す。
- **試験**: 確保の後・batch の前に権限を取り消すと 403 `forbidden` で、予約・メニュー・ロック・仕事・監査が変わらない。予約の店舗を確保の前に動かした後も同じ（確保が 0 行で、行を読み直しても自分の行が無い。オーナーも `forbidden`、何も書かれていない）。成功の後に所属が変わったスタッフの同じ鍵の commit・照合は、replay の本文を返さず `forbidden`。
- **確保の後に予約の店舗が動いたとき**（2026-12-06 に決めた。tasks T039 の読み方）: batch の先頭の確かめ（`adminWriteGuard`）は操作者の現在の権限だけを見るので、店舗の移動では落ちない。予約の UPDATE の店舗の条件が 0 行になり、書く前の読み直しで、オーナー（全店舗を扱える）は `operation_not_applied`（行は `not_applied`）、店舗スタッフ（もう扱えない店舗）は `forbidden`（行は `started` のまま。認可の無い書き込みをしない）。どちらも何も書かれない。`forbidden` になるのは、操作者の権限の取り消しと、店舗スタッフが扱えなくなったときだけ。

## D16. batch の後続の文の条件

- **Decision**: 監査の印（自分の UPDATE が当たったときだけ `changes() = 1` で入る）より後のすべての文（ロックの解放の履歴・削除・挿入、`reservation_services` の削除と挿入、メニューの確かめ、Google の仕事、成功の記録）に `applied`（予約が `version = expectedVersion + 1` で `updated_by` がこの batch の印、かつ監査の印の行がある）を付ける。`transitions.ts` から切り出すロックの関数は、新しい経路から呼ぶときに条件を必須にする（型で縛る。条件なしで呼べるのは今の旧い `/reschedule` の経路だけ）。最後の確かめで、予約の UPDATE が当たったのに、印・成功の行・`reservation_services` の行の数（新しい並びの数と同じ）がそろわなければ、版を 0 にして batch ごと戻す（`restoreActor`、`reservation-reschedule.ts:1201–1207` と同じ形）。
- **Rationale**: ADR 0001 の不変条件 1。D1 の batch は 0 行の UPDATE では失敗しないので、条件の無い削除や挿入は、競合に負けた batch でも確定する。そうなると、照合が「保存されていません」と答えたのに、予約のメニューの控えだけが変わったり消えたりする（お客様の予約一覧と Google の題名に出る）。`restoreActor` は自分の UPDATE が当たらないと何もしないので、最後の確かめには頼れない。
- **試験**（`admin-reschedule-commit.test.ts:581–612` の `holdNextStatement` を手本にする）: 確保と batch の間に照合を挟む場面と、別の書き込みで版を上げる場面。どちらも `reservation_services`・予約・ロック・仕事・監査が変わらず、結果は `operation_not_applied`。確保と batch の間に外部ブロックが入る場面（長さが変わるとき）も同じ。
- **0 行の後の応答**（2026-12-06 に決めた）: 予約の UPDATE が 0 行のときは、原因が版でも `operation_not_applied` を返す。008 は版が動いたときに新しい確認をして `version_conflict` を返すが、011 は確認を足さない（不変条件 3 の (ii) と同じ）。画面は読み直して選び直してもらう。batch が例外で戻った拒否（権限の取り消し・メニューの確かめ・UNIQUE・休業）は行を `started` のままにする（data-model §6）。
