# Feature Specification: データの整合を DB で守る（時刻の比較の規約、予約メニューの正本、ロックの owner）

**Feature Branch**: `016-db-consistency`

**Created**: 2026-12-10

**Status**: Draft

**Input**: User description: 非公開リポジトリの issue「#623（非公開）」の残りの作業を、1 つの spec にまとめる。3 つの独立した話に分ける。US1: 時刻の列の比較を 1 つの規約にそろえる（#623（非公開）の C）。US2: 予約のメニューの正本を `reservation_services` に決め、`reservations.service_id` との食い違いを DB で止める（#623（非公開）の A）。US3: ロックの持ち主（owner）が存在しないロックを DB で止める（#623（非公開）の B）。お客様に見える変更は無い。表の作り直しも、本番の行の書き換えもしない。3 つは別々の PR、別々の非公開側の採用で出し、migration は 1 つの PR に 1 つだけ入れる。

**依存**: US2 は migration `0066`、US3 は migration `0067`。どちらも Worker の変更を伴わず（足すだけ）、前の Worker と互換。公開 main の最新は `0065`（spec 015 の索引）。番号は、入れる時点で main の最新の次かを確かめる（憲法 V）。US1 は migration を持たない。

**進め方の順**: US1 → US2 → US3。US1 の試験（時刻のガード）が、US2 と US3 の migration の SQL も調べるので、先に入れる。公開側の PR、非公開側の採用、staging への配備、本番への昇格は、story ごとに別に行う。US2 と US3 の trigger を同じ staging の配備に入れない。

## Clarifications

### Session 2026-12-10（設計の決定と、clarify の自己点検）

- Q: spec は 1 つか 3 つか → A: 1 つ（016）。1 つの issue、共通の事前の確認、共通の試験のファイル（`test/db-consistency-guards.test.ts`）があり、story は独立して出せる。憲法 II により、新しい DB の trigger と Worker の比較の変更は spec を要する（数行の修正ではない）。
- Q: 3 つの story の順は → A: US1 時刻 → US2 メニュー → US3 ロック。US1 は migration が無く、ガードが後の migration を調べる。US2 は小さく、事前の確認で止まる条件が無い。US3 は書き手が多く、止まる条件（事前の確認がすべて 0）があるので最後。
- Q: trigger を切り替えの後ろに置けるか → A: 置けない。trigger は入れた時点で全部の書き込みに効く。だから関門は、(a) 非公開側の本番の読み取りの事前の確認、(b) trigger が入った staging で、全部の書き込みの経路を画面から通すこと、(c) 昇格の直前の再確認、(d) 昇格の後の確認（trigger の有無と Sentry）、の 4 つにする（憲法 I の「切り替えの後ろ」は、この story ではこの 4 つで代える。理由を plan.md の Complexity Tracking に書く）。
- Q: D1 の制限で、試験と事前の確認の SQL に守ることはあるか → A: ある。D1 は 50 バイトを超える `LIKE`・`GLOB` のパターンを「LIKE or GLOB pattern too complex」で拒否する。workerd の D1 も同じ。`node:sqlite` は拒否しない。だから、新しい SQL と trigger は workerd の D1（`*.worker.test.ts`）で実行し、パターンは 50 バイト以下にする。ISO の形の確認は `GLOB '????-??-??T??:??:??.???Z'`（24 バイト）と書き、数字 1 桁ごとの文字クラスは使わない。
- Q: 本番の件数を公開側に書くか → A: 書かない。事前の確認の結果は、非公開の ADR と非公開の issue にだけ残す。2026-12-10 に非公開側で本番を読み取りだけで数え、止める条件になる件数はすべて 0 だった（件数は非公開の ADR に残す）。
- Q: `calendar_sync_jobs.available_at` を ISO の列に格上げするか → A: しない。`0060` の trigger が `CURRENT_TIMESTAMP` をこの列に写すので、legacy のまま。格上げするのは `rate_limit_events.occurred_at` と `google_calendar_import_jobs.next_run_at` の 2 つだけ（どの migration もこの 2 つの表に書かない）。
- Q: 時刻の比較の包みに、専用の試験が要るか → A: `src/admin/recurring-commit.ts` の包みは、規約のために入れる。この比較の古い版が失敗するのは、実行環境の時間帯が UTC でないときだけで、UTC の試験は変更前でも通る。だから専用の振る舞いの試験は付けず、ガードの src の走査（今のコードで失敗する）を変更前に失敗する証拠にする。二重の commit が起きるとも書かない。
- Q: メニューの不整合を運用の監視に足すか → A: 足さない。表示のずれだけで、直す手段が本番の書き込みしか無く、監視が赤のまま残る。残る穴は、`quickstart.md` の読み取りで見つける。
- Q: 既存の不整合の行を直すか → A: 直さない。backfill も修復の UPDATE も作らない。trigger は、これからの書き込みだけを調べる。本番の書き込みが要る修復は、オーナーが決めたときだけ、別の変更として行う（Assumptions）。

## User Scenarios & Testing *(mandatory)*

### User Story 1 - 時刻の列の比較が 1 つの規約にそろう（Priority: P1、#623（非公開）の C）

運用者は、時刻の列を比べる SQL が、列の形式（データベースの既定の形 `YYYY-MM-DD HH:MM:SS` か、アプリが書く ISO の形か）に左右されず、同じ結果になってほしい。今は、形式が混ざる列を文字のまま比べる 9 か所があり、同じ日の中で数が合わない、待つはずのジョブを先に動かす、といったずれが起きうる。規約と、それを守らせる試験と、9 か所の直しを入れる。

**Why this priority**: 後の story の migration の SQL も、この規約の試験で調べる。migration が無く、本番の書き込みも要らないので、最初に入れられる。

**Independent Test**: 規約を守らない比較を 1 つ足すと試験が失敗する。今の `src` に対して試験を流すと、ちょうど 9 か所で失敗し、9 か所を直すと通る。直した 4 つの振る舞い（カレンダーのずれの件数、日次のまとめ、LINE の通知の送る順、カレンダー同期の待ち時間）は、変更前に失敗する試験で確かめる。

**Acceptance Scenarios**:

1. **Given** 最後に見た時刻が ISO の形で、同じ UTC の日の、掃除の開始より前のカレンダーの予定がある, **When** ずれの件数を数える, **Then** その予定は数えない（変更前は数えた）。
2. **Given** 最後の更新が `2026-12-09 12:00:00` の形で、24 時間の窓の中にある、失敗した通知とカレンダーのジョブがある, **When** 日次のまとめが数える, **Then** どちらも数える。
3. **Given** 送る時刻が `2026-09-01 02:00:00`（同じ UTC の日の、まだ先）の通知ジョブがある, **When** 送る処理が「送る時刻になった」ジョブを選ぶ, **Then** 選ばない。
4. **Given** 送る時刻が `2026-05-09 23:40:00` の、待ち状態のカレンダー同期のジョブがあり、今が 23:10Z である, **When** 同期の処理が動く, **Then** 処理せず、待ち状態のまま残る。
5. **Given** 時刻の列の分類（ISO の列と legacy の列）, **When** すべての migration を当てた schema から試験が分類を作る, **Then** 新しい列が分類されないままだと試験が失敗する。
6. **Given** legacy の列を、束縛の値・時刻の関数・別の列と文字のまま比べる SQL を `src` に足す, **When** 試験を流す, **Then** 失敗する。

---

### User Story 2 - 予約のメニューは `reservation_services` が正本で、食い違いを DB が止める（Priority: P2、#623（非公開）の A）

お客様が選んだメニューは、`reservation_services`（並びが `display_order`、0 番が主のメニュー）に持つ。`reservations.service_id` は、その 0 番の写しで、互換のために残す。今は、2 つが食い違う書き込みを止める仕組みが無い。0 番の行を、`service_id` と違うメニューで書こうとすると、DB が batch ごと失敗させる。

**Why this priority**: 小さく、止まる条件が無い。表示のずれは今は起きていないが、新しい書き手がずれを作る道を DB で閉じる。

**Independent Test**: `service_id` が A の予約に、0 番を B で書くと失敗し、予約も残らない。0 番を A で書く、1 番以降を別のメニューで書く、一覧の無い古い予約が残る、はどれも成功する。

**Acceptance Scenarios**:

1. **Given** `service_id` が A の予約, **When** 0 番を B にした `reservation_services` の行を追加する, **Then** `reservation_primary_service_mismatch` で失敗する。
2. **Given** 0 番の行がある予約, **When** その行の `reservation_id`、`service_id`、`display_order` のどれかを、0 番が `service_id` と食い違う形に更新する, **Then** 同じ理由で失敗する（`display_order` を 0 に変える更新を含む）。
3. **Given** 1 つの batch が、予約と、その 0 番の行（食い違うメニュー）を書く, **When** 失敗する, **Then** batch 全体が戻り、予約は残らない。
4. **Given** 予約を先に書き、`service_id` と同じメニューで 0 番の行を書く, **When** 書く, **Then** 成功する。
5. **Given** `reservation_services` の行が 1 つも無い古い予約（0006 より前）, **When** migration を当てる, **Then** 予約は変わらず、有効のまま残る。
6. **Given** 予約のメニュー変更の既存の経路（先に `service_id` を変え、一覧を消して書き直す）, **When** 変更する, **Then** 今までどおり成功する。
7. **Given** `reservations.service_id` を書く `src` のファイル, **When** 静的な試験を流す, **Then** そのファイルは `reservation_services` も書いている。書いていない書き手を足すと失敗する。

---

### User Story 3 - ロックは、存在する owner にしか付かない（Priority: P3、#623（非公開）の B）

予約の枠のロック（`slot_locks`）と、お客様の時間のロック（`customer_time_locks`）は、`owner_type` と `owner_id` で持ち主を指す。外部キーが無いので、持ち主が無いロックを DB が受け付けてしまう。持ち主の行が無いロックの追加と、持ち主の書き換えと、ロックが残る予約の削除を、DB が止める。

**Why this priority**: 守る価値は最も大きいが、書き手が多く、お客様の予約を直接止めうる。事前の確認がすべて 0 であること、staging で全部の書き込みの経路を通すことが条件になるので、最後に出す。

**Independent Test**: 存在しない予約・ブロックを持ち主にしたロック、持ち主を変える更新、ロックが残る予約の削除は、どれも失敗する。持ち主が存在するときの今までの書き込みは、どれも成功する。

**Acceptance Scenarios**:

1. **Given** 存在しない予約を持ち主にした `slot_locks` の行, **When** 追加する, **Then** `lock_owner_missing` で失敗し、同じ batch の書き込みも戻る。持ち主がブロック（`external_block`）のときは `external_blocks` の行を、お客様の時間のロックは `reservations` の行を見る。
2. **Given** `owner_type` が `admin_hold` の行（持ち主の表も書き手も無い）, **When** 追加する, **Then** 常に `lock_owner_missing` で失敗する。
3. **Given** 既存のロック, **When** `owner_type` か `owner_id` を別の値に更新する, **Then** `lock_owner_immutable` で失敗する。ほかの列（期限、状態など）の更新は成功する。
4. **Given** ロックが 1 つでも残る予約, **When** その予約を直接削除する, **Then** `reservation_has_locks` で失敗する。ロックを先に消した後なら成功する。
5. **Given** 予約の枠がすでに埋まっている, **When** 持ち主が存在するロックを足す, **Then** 今までどおり「枠が埋まっている」（`slot_unavailable`）、お客様の時間の重なりは `customer_time_conflict` と分類される。新しい trigger の失敗の文言は、これらの分類に当たらない。
6. **Given** 店舗や枠の資源の削除が、ブロックを連鎖で消す, **When** 削除する, **Then** 止まらない（ブロックの削除には guard を付けない）。
7. **Given** trigger が入る前から、持ち主を持たないロックが残るデータ, **When** migration を当てる, **Then** 行も schema も変わらず、外部キーの検査は空のまま。新しい持ち主の無い追加だけが拒まれる。

---

### Edge Cases

- US1: legacy の列が NULL のとき、`datetime()` も NULL を返し、その行は包んだ比較から外れる。読めない値の行は、数えず、動かさない（読めないものを古い・新しいとみなさない）。本番の読み取りで、包む比較が読む値がすべて読めることを、昇格の前に確かめる（`quickstart.md` の事前の確認）。
- US1: 包んだ比較は、時刻の範囲の索引の検索を使えず、`status` の前置だけで絞る。待ち行列の取り出しの実行計画が `status` の前置の検索を保つことを、実行計画の試験で固定する。
- US1: `ORDER BY`・`MIN`・`MAX` での legacy の列の使い方、JS の中の比較、非公開側の scripts の SQL は、この規約の試験では調べない（既知の穴）。とくに、`ORDER BY` を文字のまま使う待ち行列（`notification_jobs.available_at`、`calendar_sync_jobs.available_at`）は、同じ日に 2 つの形が混ざると順が前後しうる（空白は `T` より前に並ぶ）。これは送る順の公平さにだけ響き、送ってよいかの判定（FR-009 で包む比較）には響かない。同じ列どうしの比較で、その列が既定値だけで書かれるもの（`notification_jobs.created_at` と `google_calendar_import_jobs.created_at` の行の並びの比較。どの INSERT もこの列を書かない）は、形が 1 つなので規約の対象外とし、試験もそう扱う。
- US1: `datetime()` は秒の精度で、ミリ秒の差を落とす。ミリ秒の順が要る比較には `julianday()` を使う。
- US2: `reservations.service_id` を、`UPDATE reservations SET service_id` で手作業に変えると、一覧との食い違いは止まらない。0 番の行を持たない一覧も、止まらない。静的な試験は `src` だけを調べ、手作業は調べない。
- US2: 一覧の無い古い予約では、カレンダーの題名が「メニュー未登録」、ほかの読み手が `services.name` になる食い違いが、今もある。この spec は直さない。
- US3: 予約を消す経路（お客様の削除）は、ロックを先に消してから予約を消す。順を逆にした書き手は、batch ごと失敗する。
- US3: `external_blocks` の直接の削除は、ロックが残っていても止まらない。店舗や資源の削除の連鎖が、ブロックを先に消す順になりうるため。ロックが残るブロックは、非公開側の運用の監視が見る（非公開側の作業）。
- US3: 古い試験の fixture は、持ち主を作らずにロックを書く、ロックを消さずに予約を消す。trigger の後は失敗するので、fixture を先に直す。
- trigger は、D1 では入れた後に無効にできない。戻すには、`DROP TRIGGER IF EXISTS` の新しい migration を足し、配備する（適用済みの migration は編集しない）。

## Requirements *(mandatory)*

### Functional Requirements

#### 共通

- **FR-001**: 3 つの story は別々の PR、別々の非公開側の採用、別々の staging の配備、別々の本番への昇格で出さなければならない。1 つの PR に入れる migration は 1 つまでにする。US2 と US3 の trigger を同じ staging の配備に入れてはならない。
- **FR-002**: 新しい SQL（migration の SQL と trigger を含む）は、workerd の D1 で動く試験（`*.worker.test.ts`）で実行しなければならない。`LIKE`・`GLOB` のパターンは 50 バイト以下にする。`node:sqlite` の試験だけで、D1 で動くとみなしてはならない。既存の比較を `datetime()`・`julianday()` で包む直し（FR-009）は、SQLite の基本の関数だけを使い、新しい SQL に当たらないので、`node:sqlite` の試験で確かめる。取り出しの 2 つの問い合わせは、T011 の hot-path の Worker の試験でも流す。
- **FR-003**: 公開側の文書と PR に、本番の件数、店舗名、お客様の情報、非公開の運用の詳細を書いてはならない。事前の確認の結果は、非公開の ADR と「#623（非公開）」にだけ残す。
- **FR-004**: US2 と US3 の migration は、trigger を足すだけにする（足すだけ、前の Worker と互換）。既存の行を検査せず、書き換えず、表を作り直さない。新しい trigger の失敗の文言は `slot_locks`、`customer_time_locks`、`store_closed` を含んではならない（書き込みの失敗の分類が部分一致で決まるため）。
- **FR-005**: US2 と US3 の trigger が入った staging で、予約と枠に触れる全部の書き込みの経路（公開の予約、管理画面での予約の作成、日時の変更、メニューの変更、ブロックの作成と取り消し、予約の承認と取り消し、お客様の削除）を、架空のお客様と先の日付で画面から通し、失敗が出ないことを確かめなければならない。画面から通せない経路（Google の取り込み、お客様の統合、期限切れの掃除）は、公開側の全部の試験で、trigger が入った状態の成功を確かめる。通す前に、staging の店舗のカレンダーが、本番のどのカレンダーとも違うことを、値を出さずに読み取りだけで確かめる。件数がすべて 0 でも、これの代わりにはならない（trigger は無効にできず、0 件は書き込みが通ることを示さない）。
- **FR-006**: US2 と US3 の戻し方は、`DROP TRIGGER IF EXISTS` を実行する新しい migration と、非公開側の migration の番号の上限の引き上げ、その配備にしなければならない。US1 の戻し方は revert の PR にする。昇格の後に、新しい trigger の文言（`reservation_primary_service_mismatch`、`lock_owner_missing`、`lock_owner_immutable`、`reservation_has_locks`）が Sentry に出たら、止まった書き込みの書き手を特定し、直すか、戻す migration を出すかを、その場で決める（止まった書き込みは、batch ごと失敗した状態のまま残り、予約は作られない）。

#### User Story 1（時刻の規約）

- **FR-007**: 時刻の列は 2 つに分類しなければならない。ISO の列（既定値の無い列と、格上げした 2 列）は、アプリが ISO 8601（UTC、ミリ秒と `Z`、24 文字）で書く。legacy の列（`DEFAULT CURRENT_TIMESTAMP` の列と、既定値が無くても legacy の値が入る 4 列）は、形式が混ざりうる。分類は、すべての migration を当てた schema から試験が決めなければならない（`data-model.md`）。
- **FR-008**: legacy の列は、束縛の値・時刻の関数・別の列と文字のまま比べてはならない。両辺を同じ関数（秒で足りれば `datetime()`、ミリ秒の順が要れば `julianday()`）で包んで比べる。`datetime()` の結果を ISO の値と比べない。ISO の列は、ISO の束縛の値と文字のまま比べてよい。
- **FR-009**: 次の 9 か所の比較を、両辺を同じ関数で包む形に直さなければならない。`src/admin/recurring-commit.ts` の 1 か所（リースの切れの判定。アプリはミリ秒で比べるので、同じ秒の中でずれないように）は `julianday()`、ほかの 8 か所は `datetime()`: `src/google/import-sync.ts` のカレンダーのずれの件数、`src/notifications/daily-ops-summary.ts` の 2 か所、`src/line/notifications.ts` の 3 か所（待ち行列の取り出しの 2 つの枝と、取り出しの UPDATE。3 つを同時に直す）、`src/admin/recurring-commit.ts` の 1 か所、`src/google/calendar-sync.ts` の 2 か所（取り出しの SELECT と UPDATE。2 つを同時に直す）。
- **FR-010**: `calendar_sync_jobs.available_at` は legacy の列のままにしなければならない。ISO の列に格上げするのは `rate_limit_events.occurred_at` と `google_calendar_import_jobs.next_run_at` の 2 つだけで、どの migration もこの 2 つの表に書いてはならない（試験で固定する）。
- **FR-011**: 規約の試験は、`src` の SQL と、`0064` より後のすべての migration の SQL を調べなければならない。列の `DEFAULT` を書き込みとして数え、「トリガを含むすべての書き手」で見る。今の `src` で、ちょうど 9 か所で失敗し、直した後に通らなければならない。
- **FR-012**: 直した 4 つの振る舞い（カレンダーのずれの件数、日次のまとめ、LINE の通知の送る順、カレンダー同期の待ち時間）には、変更前に失敗し、変更後に通る試験を付けなければならない。`src/admin/recurring-commit.ts` の包みには、専用の振る舞いの試験を付けない。変更前の証拠は規約の試験の `src` の走査とする。二重の commit が起きるとは書かない。
- **FR-013**: 待ち行列の取り出しの問い合わせ（LINE の通知とカレンダー同期）は、包んだ後も `status` の前置の検索を保たなければならない。実行計画の試験（`node:sqlite` と workerd の両方）で固定する。
- **FR-014**: DB の既定値と、既存の行は変えてはならない。migration は無い。

#### User Story 2（メニューの正本）

- **FR-015**: `reservation_services` を予約のメニューの正本にしなければならない。`display_order` の 0 番が主のメニューで、`reservations.service_id` はその写しとして残す。名前と時間は、予約の時点の写しである。
- **FR-016**: migration `0066` は、`reservation_services` に 2 つの AFTER trigger を足さなければならない（行の追加と、`reservation_id`・`service_id`・`display_order` の更新）。`display_order` が 0 の行が、同じ予約の `reservations.service_id` と違うとき、`reservation_primary_service_mismatch` で失敗させる。`reservations` と、`reservation_services` の削除には trigger を付けない。
- **FR-017**: `0066` は AFTER の trigger にして、既存の店舗の検査（`0056`）と、一意・外部キーの失敗の文言を変えてはならない。一覧の無い古い予約は有効のままにする。backfill と修復の UPDATE は作らない。
- **FR-018**: 書き込みの順は、同じ batch で `service_id` を先に、0 番の行を後にする。`reservations.service_id` を書く `src` のファイルが、`reservation_services` も書くことを、静的な試験で固定する。
- **FR-019**: `0066` に `src` の変更も、運用の監視の項目も足してはならない。残る穴（手作業の `UPDATE reservations SET service_id`、0 番の無い一覧）は、`quickstart.md` の読み取りで見つける。

#### User Story 3（ロックの owner）

- **FR-020**: migration `0067` は、5 つの trigger を足さなければならない。`slot_locks` の追加（持ち主が存在する）、`customer_time_locks` の追加（持ち主の予約が存在する）、2 つの表の `owner_type`・`owner_id` の更新の禁止、予約の直接の削除（ロックが残るとき）の禁止。文言は `lock_owner_missing`、`lock_owner_immutable`、`reservation_has_locks`。
- **FR-021**: `slot_locks` の持ち主は、`owner_type` が `reservation` なら `reservations`、`external_block` なら `external_blocks` の行でなければならない。`admin_hold` は常に拒む。ほかの列の更新は拒まない。
- **FR-022**: `external_blocks` の削除には guard を付けてはならない（店舗や資源の削除の連鎖を止めるため）。
- **FR-023**: `0067` は、持ち主を持たない既存のロックを検査も書き換えもしてはならない。適用の前に、非公開側で、持ち主を持たないロックの件数がすべて 0 であることを確かめる（`quickstart.md` の PF1）。0 でなければ、まず原因の書き手を見つけ、オーナーが修復を承認するまで入れない。
- **FR-024**: `0067` を公開 main にマージする前に、非公開リポジトリの手元の複製（scratch）に migration を当て、非公開側の全部の試験を流して、非公開側だけの fixture の失敗を数え、直し方を決めておかなければならない。
- **FR-025**: ブロックが持ち主のロックで、ブロックが有効でないものを検知する運用の監視（`orphaned_block_lock`）は、非公開側の作業とする。`0067` を本番に昇格する前に、監視が本番で動いていること。

### Key Entities

- **時刻の列の分類**: ISO の列（アプリが ISO で書く）と、legacy の列（形式が混ざりうる）。試験が schema から作る。
- **予約のメニュー**: `reservation_services` の行（`display_order`、名前と時間の写し）。`display_order` の 0 番が主のメニューで、`reservations.service_id` がその写し。
- **ロック**: `slot_locks`（予約の枠）と `customer_time_locks`（お客様の時間）。`owner_type` と `owner_id` で持ち主を指す。持ち主は予約か、外部のブロック（`external_blocks`）。

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 規約の試験は、今の `src` でちょうど 9 か所で失敗し、9 か所を直した後に通る。legacy の列を文字のまま比べる SQL を 1 つ足すと、失敗する。
- **SC-002**: 直した 4 つの振る舞いの試験が、変更前のコードで失敗し、変更後に通る。待ち行列の取り出しの実行計画が `status` の前置の検索を保つ。
- **SC-003**: US2 で、0 番が `service_id` と食い違う書き込みは、すべて batch ごと失敗し、予約が残らない。一覧の無い古い予約と、メニュー変更の既存の経路は成功し続ける。
- **SC-004**: US3 で、持ち主の無いロックの追加、持ち主の書き換え、ロックが残る予約の削除は、すべて失敗する。持ち主が存在するときの今までの書き込みは、すべて成功する。
- **SC-005**: 新しい trigger と SQL は、workerd の D1 で実行した試験で、期待どおりに動く。どの `LIKE`・`GLOB` のパターンも 50 バイト以下である。
- **SC-006**: staging で、全部の書き込みの経路（FR-005）が、US2 と US3 の trigger のそれぞれが入った状態で、失敗なしに通る。昇格の後、Sentry に新しい trigger の文言が出ない。
- **SC-007**: 3 つの story の本番への昇格の後、既存の予約・ロック・メニューの行は 1 行も書き換わっていない（trigger の追加のみ）。
- **SC-008**: 公開側の文書と PR に、本番の件数、店舗名、お客様の情報、非公開の運用の詳細が 1 つも無い。

## Assumptions

- 公開 main の最新（`0065`）の次の番号は `0066` と `0067`。非公開側の migration の番号の上限は、US2 の採用で 67、US3 の採用で 68 になる。番号が変わるときは、migration のファイル名、試験の文字列、非公開側の上限と守りの試験の名前を、まとめて直す。T051 の索引の migration は `0068` で、非公開側の上限は、その採用で 69 になる。公開 #38（draft）は、取り込み直すときに `0069` 以降へ番号を変える。
- 非公開側の ADR は、この spec の決定を 1 つの文書（ADR-0005）にまとめる。メニューの正本の決定、`service_id` を段階的に廃止する案（Stage 1〜4）、ロックの持ち主の種類ごとの不変条件、専用の外部キーに分けない理由とその見直しの条件、時刻の形式と比較の規約、既定値を変えない理由と、legacy の列を ISO の列に移す 3 段（expand、migrate、contract）を書く。ADR の番号は、マージの時点で空きを確かめる。
- 本番の行の書き換えが要る修復（持ち主の無いロックの解放、メニューの食い違いの修復、読めない時刻の修復）は、この spec の範囲外。必要になったら、オーナーが決めたときだけ、別の変更として行う。
- 古い版（trigger の前）の Worker は、新しい trigger と互換である。すべての書き手の書き込みの順が、trigger の条件を満たす（設計の検証と staging の通しで確かめる）。
- 本番の事前の確認は、2026-12-10 に読み取りだけで 1 度行い、止める条件になる件数はすべて 0 だった。昇格の直前に再度確かめる。
- 非公開側の本番の運用の監視（`orphaned_block_lock` を含む）、運用の文書、ADR、migration の採用の手順は、非公開側で行う。公開側は、その作業の名前と順だけを書く。
