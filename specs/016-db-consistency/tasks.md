# Tasks: データの整合を DB で守る（時刻の比較の規約、予約メニューの正本、ロックの owner）

**Input**: `specs/016-db-consistency/` の spec.md、plan.md、research.md、data-model.md、quickstart.md

**Tests**: 憲法 VI により必須。新しい振る舞いの試験を先に書き、今のコードで失敗することを見てから実装する。新しい SQL（migration、trigger、試験の SQL）は、workerd の D1（`*.worker.test.ts`）でも実行し、`LIKE`・`GLOB` のパターンは 50 バイト以下にする（spec.md の FR-002）。

**Organization**: 公開側は、spec の PR → US1 の PR → US2 の PR（`0066`）→ US3 の PR（`0067`）の順。1 つの PR に migration は 1 つまで。「（非公開）」の印の作業は、非公開の運用リポジトリで、story ごとの別の phase で行う。公開側の文書と PR に、本番の件数、店舗名、お客様の情報、非公開の運用の詳細を書かない（結果は非公開の ADR と「#623（非公開）」にだけ残す）。story の対応: US1 は #623（非公開）の C（時刻）、US2 は A（メニュー）、US3 は B（ロックの owner）。

## Format: `- [ ] [ID] [P?] [Story] Description`

- **[P]**: 別のファイルで、前の作業に依存しないので並べてよい
- **[Story]**: spec.md の user story（US1〜US3）

---

## Phase 1: Setup と spec の PR

- [X] T001 公開 source の main（`410ea0d`）から `016-db-consistency` の branch を作り、`specs/016-db-consistency/` に spec・plan・research・data-model・quickstart・checklists・tasks を置く
- [X] T002 公開 main の最新の migration の番号（`migrations/`）と、開いている PR（公開 #38、#151）と、`specs/*/tasks.md` の未完了の項目を、始める前と各 PR の前に確かめる。番号が `0066`・`0067` と違えば、spec.md、plan.md、tasks.md の番号をまとめて直す（憲法 V）（FR-001）
  - 2026-12-11: 始める前と各 PR の前に、公開 main の最新の migration の番号と、開いている PR（公開 #38）を確かめた。番号は US2 が `0066`（公開 #155）、US3 が `0067`（公開 #160）のまま入り、spec・plan・tasks の番号の直しは要らなかった。戻しの branch の migration の番号は仮のもので、main の番号が進んだら付け直す（US3 の `0067` と T051 の `0068` に合わせて付け直した）
- [X] T003 spec の PR（文書だけ。`specs/016-db-consistency/` 以外に触れない）を、`review-changes`（OCR と ponytail）→ commit → PR → CI とボットの指摘 → `review-changes`（4 つすべて）→ マージする。PR の本文と文書を `grep` し、手元の絶対パス、本番の件数、店舗名、データベース名が無いことを確かめる（FR-003）
  - 2026-12-10: spec の PR を公開 #152（`a6703f3`）でマージした。文書だけで、`specs/016-db-consistency/` 以外に触れていない。`review-changes` の確定した指摘は直してから、CI（validate、Sonar など）が通ったのを見てマージした。PR の本文と文書に、絶対パス、本番の件数、店舗名、データベース名が無いことを確かめた
- [X] T004 （非公開）非公開の文書の PR（scope は skip）で、`docs/adr/0005-db-consistency-623.md`（番号はマージの時点で空きを確かめる。決定の中身は spec.md の Assumptions）、`docs/adr/0003-db-consistency-and-notification-retention.md` の「決めていないこと」の 3 つを ADR-0005 への指し先に、`docs/README.md` の ADR の行、非公開の `CLAUDE.md` の Active feature の段落（公開 `specs/016-db-consistency/`）を書く
  - 2026-12-10: 非公開の文書の PR（scope は skip。非公開 #843）でマージした。ADR 0005 を足し、ADR 0003 の「決めていないこと」の 3 つを ADR 0005 への指し先に直し、`docs/README.md` の ADR の行と、非公開の `CLAUDE.md` の Active feature の段落（公開 `specs/015-notification-retention/` と `specs/016-db-consistency/`）を書いた
- [X] T005 （非公開）quickstart.md の「2. 事前の確認」の PF1〜PF9 を、staging、本番の順に、読み取りだけで 1 回に 1 文、件数だけで流し、結果を非公開の ADR と「#623（非公開）」に残す（公開側に件数を書かない）。PF6〜PF8 が 0 でなければ、その列を legacy にして包む設計に直してから T006 に進む。PF1 が 0 でなければ、US3 は PF1 が 0 になるまで進めない（FR-023）
  - 2026-12-10: 事前の確認 PF1〜PF9 を、staging と本番で読み取りだけで流し、結果を非公開の ADR 0005（非公開 #843）と「#623（非公開）」に残した（件数は非公開側）。PF6〜PF8 と PF1 はすべて 0 で、設計は変えず、US3 も止めなかった

**Checkpoint**: spec が公開 main に入り、非公開側に ADR と事前の確認の結果がある。

---

## Phase 2: User Story 1 - 時刻の列の比較が 1 つの規約にそろう（Priority: P1、公開の PR）🎯 MVP

**Goal**: legacy の列の比較を両辺 `datetime()` で包む規約と、それを schema から守る試験と、今の 9 か所の直し（spec.md の FR-007〜FR-014）

**Independent Test**: 規約の試験が、今の `src` でちょうど 9 か所で失敗し、9 か所を直すと通る。4 つの振る舞いの試験が、変更前に失敗する

### Tests for User Story 1

- [X] T006 [US1] `test/db-consistency-guards.test.ts` の時刻の試験を、規約に合わせて直す。列の分類を、すべての migration を当てた schema から作る。ISO の列として格上げするのは `isoWithLegacyDefault` の 2 列（data-model.md の `rate_limit_events.occurred_at` と `google_calendar_import_jobs.next_run_at`）だけで、`calendar_sync_jobs` は入れない（data-model.md の `calendar_sync_jobs.available_at` は legacy のまま）。既定値は無いが legacy の値が入る 4 列は `legacyWithoutDefault` に置く（data-model.md の `google_calendar_events.last_imported_at`、`google_calendar_events.google_updated_at`、`google_calendar_event_history.google_updated_at`、`google_calendar_import_jobs.resume_time_min`）。`DEFAULT` を書き込みとして数える。`0064` より後の migration の SQL も調べる。`rate_limit_events` と `google_calendar_import_jobs` に書く migration が無いことの確認（tripwire）を足す。「トリガを含むすべての書き手」のコメントを残す。INSERT の単体の場合には、`calendar_sync_jobs` ではなく、`next_run_at` を省く `google_calendar_import_jobs` の INSERT を使い、長さ 1（既定値の書き込みが 1 件）を期待する。今の `src` でちょうど 9 か所で失敗することを見る（FR-007、FR-008、FR-010、FR-011）
- [X] T007 [P] [US1] `test/google-calendar-import.test.ts` に、ずれの件数の試験を足す。ISO の形の `last_seen_at` が、掃除の開始と同じ UTC の日の、開始より前にあるとき、数えない（data-model.md の `google_calendar_events.last_seen_at`。`d1SweepCount` が変更前は 3、変更後は 2）。今のコードで失敗することを見る（FR-009、FR-012）
- [X] T008 [P] [US1] `test/notifications-daily-ops-summary.test.ts` に、`updated_at` が `YYYY-MM-DD HH:MM:SS` の形で 24 時間の窓の中にある失敗した通知とカレンダーのジョブを数える試験を足す（data-model.md の `notification_jobs.updated_at` と `calendar_sync_jobs.updated_at`。変更前は 0、変更後は 1）。今のコードで失敗することを見る（FR-009、FR-012）
- [X] T009 [P] [US1] `test/line-notifications-fifo-eligibility.test.ts` に、`available_at` が `2026-09-01 02:00:00`（同じ UTC の日の、まだ先）の待ち状態のジョブを取り出さない試験を足す（data-model.md の `notification_jobs.available_at`。選ぶ 2 つの枝と取り出しの UPDATE の 3 か所を通る）。今のコードで失敗することを見る（FR-009、FR-012）
- [X] T010 [P] [US1] `test/google-calendar-sync.test.ts` に、`available_at` が `2026-05-09 23:40:00` の待ち状態のジョブが、今が 23:10Z のとき、処理されず待ち状態のまま残る試験を足す（data-model.md の `calendar_sync_jobs.available_at`。取り出しの SELECT と UPDATE の両方）。今のコードで失敗することを見る（FR-009、FR-012）
- [X] T011 [P] [US1] `test/helpers/hot-path-indexes.ts` の問い合わせの一覧に、通知の取り出しとカレンダー同期の取り出しの、包んだ後の問い合わせを足す（索引 `idx_notification_jobs_status_available` と `idx_calendar_sync_jobs_status_available`、`status=?` の前置の検索を確かめる）。`Q9 recent dead notification jobs` を、包んだ後の本番の問い合わせに直す。`status=?` の確認が今の試験の形（索引の名前が計画に含まれるか）で足りなければ、`test/hot-path-indexes.test.ts` と `test/hot-path-indexes.worker.test.ts` に任意の項目を足す。`node:sqlite` と workerd の両方で通ることを見る（R4 の実行計画）（FR-002、FR-013）
  - 2026-12-11: T051 の `0068` の後は、Q10・Q11 は式の索引の `<expr><?` の検索を期待し、Q9 は `status` で始まる索引のどれかを期待する。この項目の `status=?` の前置の検索は、式の索引を足す前の形

### Implementation for User Story 1

- [X] T012 [P] [US1] `src/google/import-sync.ts` のカレンダーのずれの件数の比較を、`datetime(last_seen_at) >= datetime(?, 'unixepoch')` の形に包む（data-model.md の `google_calendar_events.last_seen_at`）（FR-009）
- [X] T013 [P] [US1] `src/notifications/daily-ops-summary.ts` の 2 か所の `updated_at >= ?` を、`datetime(updated_at) >= datetime(?)` に包む（data-model.md の `notification_jobs.updated_at` と `calendar_sync_jobs.updated_at`）（FR-009）
- [X] T014 [P] [US1] `src/line/notifications.ts` の待ち行列の取り出しの 3 か所（2 つの枝と取り出しの UPDATE）の `available_at <= ?` を、`datetime(available_at) <= datetime(?)` に、同時に包む（data-model.md の `notification_jobs.available_at`）（FR-009）
- [X] T015 [P] [US1] `src/admin/recurring-commit.ts` の `updated_at < ?` を、`julianday()` で包む（data-model.md の `idempotency_keys.updated_at`。アプリがミリ秒で判定するため）。アプリの判定（`Date.parse()` が読めない値と、境ちょうどを期限切れとする）に合わせ、`julianday(updated_at) IS NULL OR julianday(updated_at) <= julianday(?)` にする（2026-12-10 のレビューで決めた）。同じ秒の中の境で取れることの試験を足す（research.md の R5。`datetime()` に戻すと失敗する。変更前の証拠は T006 の走査）（FR-009）
- [X] T016 [P] [US1] `src/google/calendar-sync.ts` の取り出しの SELECT と UPDATE の 2 か所の `available_at <= ?` を、`datetime(available_at) <= datetime(?)` に、同時に包む（data-model.md の `calendar_sync_jobs.available_at`）（FR-009）
- [X] T017 [US1] T006〜T011 の試験が通り、規約の試験の `src` の走査がちょうど 9 か所を直した後に 0 件になることを確かめる。`git diff --name-only` に `migrations/` が無いことを確かめる。取り出しの 2 つの問い合わせが T011 の Worker の試験で流れることも確かめる（FR-002、FR-014）
  - 2026-12-10 証拠: 変更前のコードで、規約の試験の `src` の走査がちょうど 9 か所（import-sync 1、daily-ops-summary 2、line/notifications 3、recurring-commit 1、calendar-sync 2）で失敗し、4 つの振る舞いの試験（`does not count an ISO last_seen_at written before sweep_start on the same UTC day`、`counts dead jobs whose SQLite-format updated_at falls inside the 24h window`、`does not claim a queued job whose SQLite-format available_at is later the same UTC day`、`waits for a SQLite-format available_at later on the same UTC day`）が失敗した。同じ秒の境の試験（`claims a parent whose lease expired within the same second as the stale-before instant`）は変更前でも通り、`datetime()` に戻すと失敗することを確かめた。変更後は（レビューの直しと公開 main への載せ直しの後、2efb488 で）規約の試験 102 件、`npm test` 5648 件、Worker の試験 52 件がすべて通り、`cf:types`、`typecheck`、`knip`、`cf:check` も通った。取り出しの 2 つの問い合わせ（Q10・Q11）は `node:sqlite` と workerd の両方で `status=?` の前置の検索を保ち、全表の走査に落ちない。`git diff --name-only origin/main` に `migrations/` は無い。
  - 2026-12-10 レビューの直し（4 回）: 規約の試験は、同じ列どうしの比較を既定値だけで書かれる 2 列（`notification_jobs.created_at`、`google_calendar_import_jobs.created_at`）に限って許し、`julianday()` と ISO の値の比較も見つけ、`DROP TRIGGER` を trigger の始まりと読まず、引用符や `main.` の付いた表の名前も読む。`recurring-commit` のリースの取り直しは、読めない `updated_at` を期限切れとして扱い（アプリの `Date.parse()` の判定と同じ）、境ちょうど（`<=`）も期限切れとする。どの直しも、外すと試験が落ちる。日次の dead の数え（`daily-ops-summary`）が範囲の検索を失うことは、FR-013 で受け入れた（1 日 1 回で、件数は少ない）
- [X] T018 [US1] `npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` を通す。`review-changes`（OCR と ponytail）→ commit → PR → CI とボット → `review-changes`（4 つすべて）→ マージ。公開側の品質の設定のファイル（`vitest.config.ts`、`tsconfig.json`、`.gitignore`、CI と Sonar の workflow、`.npmrc` など）に触れない。マージの前に、US1 の `[X]` のタスクを `/speckit-verify-tasks T006 T007 T008 T009 T010 T011 T012 T013 T014 T015 T016 T017` で、実装の文脈を持たないサブエージェントに確かめさせ、report を PR に含める。PR の本文を `grep` し、非公開の情報が無いことを確かめる（FR-003）
  - 2026-12-10: 公開 #154（`2f7435f`）でマージした。`npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` と Worker の試験が通り、`review-changes` を 4 回まわして確かな指摘を直した。T006〜T017 は `/speckit-verify-tasks` を実装の文脈を持たないエージェントで流し、report（`verify-tasks-report.md`）を PR に含めた。`migrations/` と品質の設定のファイルには触れず、PR の本文に非公開の情報は無い

**Checkpoint**: US1 の試験が通り、公開 main に規約が入る。`0065` 以降の migration の SQL が、規約の試験で調べられる。

---

## Phase 3: US1 の非公開側の採用と本番の確認（非公開）

- [X] T019 [US1] （非公開）US1 の公開の merge commit を採用する PR（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision。`src` と試験だけで、migration を含めない）で取り込み、importer が書かない非公開の試験の overlay（`test/google-calendar-import.test.ts`、`test/notifications-daily-ops-summary.test.ts`、`test/google-calendar-sync.test.ts`）に、T007・T008・T010 の新しい場合を移植する。migration の番号の上限は変えない。`node scripts/public-source.mjs verify <公開 source の checkout>` と、非公開側の CI と同じ一式を通す
  - 2026-12-10: 公開 #153 と一緒に、非公開側の 1 つの採用 PR でマージした。importer が書かない 3 つの試験の overlay には、公開の差分をそのまま当てた（衝突なし）。migration の番号の上限は変えていない
- [X] T020 [US1] （非公開）T021 の中で、staging の確認が済んだ後、本番へ昇格するコマンドの直前に、本番で PF5〜PF8 をもう一度流し、すべて 0 であることを確かめる（結果は非公開側だけ）。0 でなければ、昇格せず、オーナーに値の修復の承認を求める
  - 2026-12-10: 本番への昇格の直前に、本番で PF5〜PF8 を読み取りだけで流し、すべて 0 だった（結果は非公開側に記録）
- [X] T021 [US1] （非公開）採用 PR を `review-changes` で確かめてマージし、staging への配備を見届ける。staging の確認の後、T020 の再確認がすべて 0 であることを確かめてから、`docs/ENVIRONMENT.md` の Deploy scope and production promotion の手順のコマンドブロックをそのままコピペして本番へ昇格し、返った run ID を最後まで見届ける。昇格の後、Sentry とログが静か、staging の LINE とカレンダーの待ち行列が減る、次の日次のまとめとずれの検知が普通の値、を確かめ、日付つきで書く（件数は書かない）
  - 2026-12-10: 採用 PR をマージし、staging で管理画面からテスト予約を 1 件作った。そのカレンダー同期のジョブが、包んだ取り出しで数秒のうちに `succeeded` になることを確かめてから、本番へ昇格した。昇格の後、Sentry に新しい問題は無い。本番の LINE とカレンダーの取り出しの昇格後の数えと、次の日次のまとめ・ずれの検知の確認は未了
  - 2026-12-11: 昇格の後に作られた本番の LINE の通知とカレンダー同期は、どちらも `succeeded` になり、期限を過ぎた待ちは無かった。次の日次のまとめ（12-10 と 12-11）はどちらも `succeeded` で、ずれの知らせ（`google_drift_alert`）は作られず、12-10 の全件の照合は誤りなく済んだ（読み取りだけ。件数は非公開側）

**Checkpoint**: US1 が本番で動く。

---

## Phase 4: User Story 2 - 予約のメニューは `reservation_services` が正本（Priority: P2、公開の PR、`0066`）

**Goal**: `reservation_services` の 0 番の行と `reservations.service_id` の食い違う書き込みを DB が止める（spec.md の FR-015〜FR-019）

**Independent Test**: 食い違う 0 番の追加と更新が batch ごと失敗し、予約が残らない。一覧の無い古い予約と、メニュー変更の既存の経路は成功する

### Tests for User Story 2

- [X] T022 [P] [US2] `test/migration-reservation-primary-service.test.ts` を書く（`node:sqlite` で migration を順に当てる）。食い違う 0 番の追加、3 つの更新の形（`display_order` を 0 にする、`service_id` を変える、`reservation_id` を変える。data-model.md の `reservation_services.display_order`、`reservation_services.service_id`、`reservation_services.reservation_id`、`reservations.service_id`）、batch の戻りは失敗し、一覧の無い古い予約、予約を先に書く順、ずれの修復は成功する。戻しの SQL（`DROP TRIGGER IF EXISTS` の 2 文。試験の中の文字列で、`migrations/` には置かない）が trigger を消し、行を変えないことを確かめる。`0066` が無い今は、3 つ失敗することを見る（FR-006、FR-016、FR-017）
- [X] T023 [P] [US2] `test/db-consistency-guards.test.ts` に、静的な試験 `writes reservations.service_id only in files that also write reservation_services` を足す。`reservations.service_id` を書く `src` のファイル（INSERT または `UPDATE ... SET service_id`）が、`reservation_services` も書くことを確かめる。対になっていない書き手を足すと失敗することを見る（FR-018）
- [X] T024 [P] [US2] 試験の fixture を、予約を先に書き、一覧を後に書く順に直す。`test/admin-reservation-menu-change-preview.test.ts`（設計時の位置は :215-216 と :347-352）、`test/admin-reservation-menu-change-recovery.test.ts`（:563-566、:679-680、:702、:721-722）、`test/admin-customer-chart.test.ts`（:298）、`test/admin-operations.test.ts`（:747）。行番号は設計の時点のもので、`0066` を当てて失敗する試験（設計の時点は 4 ファイル・11 試験）から確かめる。期待値は変えない（FR-018）
- [X] T025 [US2] `test/db-integrity-triggers.worker.test.ts` を作り、メニューの場合を workerd の D1 で書く。0 番の行が `reservations.service_id` と違う batch が、追加の trigger で `env.DB.batch` ごと失敗し、予約が残らないこと。0 番を更新で食い違わせると、更新の trigger で失敗すること。文言が Worker に届き、`classifyReservationWriteError`（`src/reservations/write-error.ts`）が `null` を返すこと（`vitest.worker.config.ts`）。`0066` が無い今は失敗することを見る（FR-002、FR-016）

### Implementation for User Story 2

- [X] T026 [US2] `migrations/0066_reservation_primary_service_guard.sql` に、`trg_reservation_services_primary_insert` と `trg_reservation_services_primary_update` の 2 つの AFTER trigger を書く（`CREATE TRIGGER IF NOT EXISTS`。data-model.md の `reservation_services.display_order` が 0 の行と `reservations.service_id` の比較。文言は `reservation_primary_service_mismatch`）。先頭に、AFTER にする理由（`0056` の店舗の検査と一意・外部キーの文言を保つ）、削除と `reservations` に付けない理由（メニュー変更の順）、既存の行を検査しない理由のコメントを書く。`BEGIN`・`COMMIT` と、50 バイトを超えるパターンを書かない。`src` と運用の監視を変えない（`git diff --name-only` で確かめる。FR-019）。T022・T023・T025 が通ることを見る（FR-004、FR-016、FR-017、FR-019）
- [X] T027 [US2] `test/migrations.test.ts`、`test/migration-behavior.test.ts`、`test/hot-path-indexes.test.ts`、`test/hot-path-indexes.worker.test.ts` と、US1 の規約の試験（`0066` の SQL を調べる）が通ることを確かめ、`npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` を通す（FR-001）
  - 2026-12-10 証拠: `0066` が無い今のコードで、`test/migration-reservation-primary-service.test.ts` が 3 つ失敗した（`rejects a first menu that differs from reservations.service_id`、`rejects updates that put another service first`、`rolls back the whole batch when the first menu does not match`。戻しの SQL の試験は `0066` が無くても通る）。`test/db-integrity-triggers.worker.test.ts` は、同じ状態で 3 つのうち 2 つ（batch の失敗、更新の失敗）が失敗した。T023 の静的な試験は、対になっていない書き手（`UPDATE reservations SET service_id`、`INSERT OR IGNORE INTO reservations`、別名付きの `UPDATE`）を `src` に足すと失敗し、足さなければ通る（今の書き手は `public-submit.ts`、`reservation-create.ts`、`reservation-menu-change.ts` の 3 つで、どれも一覧も書く）。`0066` を足すと、試験の fixture が一覧の 0 番の行を予約より先に書く（または `reservations.service_id` と違う 0 番にする）4 ファイル・11 試験が失敗したので、予約の `service_id` を先に書く順に直した（期待値は変えていない）: `test/admin-reservation-menu-change-preview.test.ts`（:215-216 と :346-351 の入れ替え）、`test/admin-reservation-menu-change-recovery.test.ts`（:564-566、:680-681、:702-705、:725-726）、`test/admin-customer-chart.test.ts`（:299 に `UPDATE reservations` を足す）、`test/admin-operations.test.ts`（:748-750 に同じ）。レビュー（2026-12-10）で、`reservation_id` だけを変える更新の場合（`UPDATE OF` から外すと落ちる）、戻しの 2 文を workerd の D1 でも流す試験、静的な試験の表の名前（引用符や `main.` 付き）を足した。`src` と運用の監視は変えていない（`git diff --name-only origin/main` に `src/` は無く、`migrations/` は `0066` だけ）。今は `npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` が通り（レビューの直しと公開 main への載せ直しの後、単体 210 ファイル・5658 試験、worker 8 ファイル・56 試験）、`npx vitest run --config vitest.worker.config.ts` も通る
- [X] T028 [US2] `review-changes`（OCR と ponytail）→ commit → PR（migration は `0066` だけ）→ CI とボット → `review-changes`（4 つすべて）→ マージ。マージの前に、US2 の `[X]` のタスクを `/speckit-verify-tasks` で実装の文脈を持たないサブエージェントに確かめさせ、report を PR に含める。PR の本文に、戻し方（`DROP TRIGGER IF EXISTS` の migration と、非公開側の上限の引き上げ）と、非公開の情報が無いことを書く（FR-003、FR-006）
  - 2026-12-10: 公開 #155（`eb35677`）でマージした。migration は `0066` だけ。`review-changes` を 2 回まわし（2 回目は 5 つすべて。CodeRabbit CLI は上限で止まったので、最後の head で流し直し、指摘なし）、確かな指摘は直すか、静的な試験の限界として記録した。T022〜T027 は `/speckit-verify-tasks` を実装の文脈を持たないエージェントで流し、すべて確かめられ、report を PR に含めた。PR の本文に、戻し方（2 つの `DROP TRIGGER IF EXISTS` と非公開側の上限の引き上げ）を書き、非公開の情報は無い

**Checkpoint**: 公開 main に `0066` が入る。今の Worker の振る舞いは変わらない。

---

## Phase 5: US2 の非公開側の採用と本番の確認（非公開）

- [X] T029 [US2] （非公開）US2 の公開の merge commit を採用する PR で、共有の試験を importer で取り込み、`migrations/0066_reservation_primary_service_guard.sql` をバイトのまま overlay に写して lock の entry を足す。`.github/workflows/migrations-guard.yml` の `THRESHOLD` を 66 から 67 にして `0066` の理由の行を足し（品質の設定のファイルではなく、非公開の guard の workflow）、`test/migrations-guard.test.ts` に `0066` の受け入れと `0067_unreviewed.sql` の拒否を足す。非公開の overlay の `test/admin-customer-chart.test.ts`（:298）と `test/admin-operations.test.ts`（:747）に T024 の修正を移植する。`docs/SPEC.md` の予約メニューの節に、`reservation_services` が正本（0 番が主）、`service_id` は写し、`0066` が守る、の 1 文を足す。`node scripts/public-source.mjs verify <公開 source の checkout>` と、非公開側の CI と同じ一式を通す（FR-015）
  - 2026-12-10: 公開 `eb35677`（#155）を、非公開の採用 PR #846 で取り込み、`237cfe1` でマージした。`0066` はバイトのまま overlay に写し、migration の守りの上限を 67 にした。2 つの overlay の試験に T024 の修正を移し、`docs/SPEC.md` に 1 文を足した。`review-changes` のすべてのレビューで、確かな指摘は 0 件（却下した 4 件は ADR 0005 に書いた対象外か、この repo の慣例）。非公開の全部の試験と Worker の試験は通った（1 件は、負荷の高い時の `test/runtime-apply.test.ts` で、単独では通り、`main` でも同じ）
- [X] T030 [US2] （非公開）採用 PR を `review-changes` で確かめてマージし、staging への配備を見届ける。この配備に `0067` を含めない。staging で、読み取りの `SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'trg_reservation_services_primary_%'` が 2 行を返すことを確かめる。次に、quickstart.md の「3. staging の通し」の全部の経路（前提の確認、公開の予約、管理画面での作成、日時の変更、メニューの変更、ブロックの作成と取り消し、お客様の削除、承認・取り消し）を、`0066` が入った staging で通し、失敗がなく、Sentry に `reservation_primary_service_mismatch` が出ないことを確かめる。結果を日付つきで書く（FR-005）
  - 2026-12-10 の注記: 公開の予約ページは LINE ログイン（LIFF）と Turnstile を通るので、エージェントは通しの 1（公開の予約）と 6（承認・取り消し）を通さない。オーナーに「通していただけるのはいつか」を聞き、答えは「任せるよ」だった。そこで US2 に限り、1 と 6 を次の証拠で代える。(a) 本番と staging の読み取りで、0 番のメニューの行の `service_id` が `reservations.service_id` と違う予約が、公開の予約・管理画面の経路とも 0 件（件数は非公開側）。(b) `reservation_services` を書く `src` は `public-submit.ts`・`reservation-create.ts`・`reservation-menu-change.ts` の 3 つだけで、UPDATE は無く、承認・却下・取り消し・期限切れは書かない。(c) 公開の予約と管理画面の作成は、同じ `collectBookingServices` で、選んだ順のまま一覧を作り、`reservations.service_id` を `serviceIds[0]` にする。(d) 公開の予約と承認の経路の試験が、`0066` を当てて通る。この代わりは US3（`0067`）には持ち越さない（公開の予約と承認はロックを書く経路なので、T047 の前にオーナーに聞き直す）
  - 2026-12-10（staging の通し）: 配備の run は成功し、`0067` は含まない。読み取りで trigger が 2 行あった。前提として、staging の店舗のカレンダーが本番のどれとも違うことを、値を出さずに確かめた。架空のお客様と先の日付を使い、作った予約は残した。通した経路（staging の管理画面、オーナーの Chrome のログイン）: 2（メニュー 2 つの予約の作成）、3（開始時刻の変更）、4（メニューの変更で先頭のメニューを入れ替える）。4 は、`0066` の後に作った予約と、`0066` の前に作った予約の両方で行った。どれも画面にエラーが無く、コンソールのエラーも無い。読み取りで、どちらの予約も 0 番の行が `reservations.service_id` と一致し、staging 全体の食い違いは 0 件。Sentry に `reservation_primary_service_mismatch` は無い。代えた経路: 1（公開の予約）と 6（承認・取り消し）は上の注記の (a)〜(d) で代えた。5（ブロックの作成と取り消し）と 7（お客様の削除）は、`reservation_services` を INSERT も UPDATE もしないので、`0066` の trigger に届かない。予定表（V2）には単発のブロックを作る入口が無く（ブロックは、店舗設定の繰り返しのブロックと、Google カレンダーの取り込みから作られる。2026-12-10 に `admin-app/src` で確かめた）、お客様の削除は `reservations` の DELETE と、その連鎖の DELETE だけ。この 2 つは、ロックを書く経路として US3 の通しで staging で行う（ブロックは、繰り返しのブロックの作成と取り消しで通す）。公開の予約ページは、読むだけで開けることを確かめた（送信はしていない）
- [X] T031 [US2] （非公開）`docs/ENVIRONMENT.md` の Deploy scope and production promotion の手順のコマンドブロックをそのままコピペして本番へ昇格し、返った run ID を最後まで見届ける。本番で同じ読み取りが 2 行を返し、Sentry が静かで、既存の行が書き換わっていないことを確かめ、日付つきで書く（件数は書かない）。この昇格が終わるまで、US3 の採用を staging に出さない
  - 2026-12-10（昇格の後の確認）: 昇格の後の最初の公開の予約が、本番で `0066` の trigger を通って作られた。0 番のメニューの行は `reservations.service_id` と一致し、Sentry に `reservation_primary_service_mismatch` は無い（読み取りだけ。件数は非公開側）

**Checkpoint**: US2 が本番で動く。

---

## Phase 6: User Story 3 - ロックは、存在する owner にしか付かない（Priority: P3、公開の PR、`0067`）

**Goal**: 持ち主の無いロックの追加、持ち主の書き換え、ロックが残る予約の削除を DB が止める（spec.md の FR-020〜FR-025）

**Independent Test**: 持ち主の無いロックの追加、`owner_type`・`owner_id` の更新、ロックが残る予約の削除が失敗し、持ち主が存在するときの今までの書き込みは成功する

### Tests for User Story 3

  - 2026-12-10: `docs/ENVIRONMENT.md` の塊をそのまま使い、`237cfe1` を本番へ昇格した。run 48494045241 は success（classify・deploy-staging・deploy-production）で、`ops/production-live` は `237cfe1` になった。本番の読み取りで trigger が 2 行あり、適用された最後の migration は `0066`。`0066` は trigger を作るだけで、行は書き換えない（昇格の直後の読み取りで、本番の食い違いは 0 件のまま）。昇格の直後、Sentry に新しい issue は無かった。その後の見届け（昇格の後の最初の公開の予約と Sentry）は非公開側で行う
- [X] T032 [US3] 公開 main に US2 が入った状態で、T041 の 5 つの trigger の SQL を手元の複製の migration にだけ書いて当て（commit しない）、公開側の全部の試験を流して、失敗するファイルと試験の数を数える。設計の時点の測定は 16 ファイル・48 試験（`test/admin-available-slots.test.ts`、`test/admin-create-reservation.test.ts`、`test/admin-customer-delete.test.ts`、`test/admin-external-blocks.test.ts`、`test/admin-reschedule-commit.test.ts`、`test/admin-reschedule-preview.test.ts`、`test/admin-reservation-menu-change-commit.test.ts`、`test/admin-reservation-menu-change-preview.test.ts`、`test/all-day-linked-cancellation.test.ts`、`test/app.test.ts`、`test/google-calendar-import.test.ts`、`test/google-calendar-sync-owner-serialization.test.ts`、`test/google-import-resume-checkpoint.test.ts`、`test/public-availability-google-live.test.ts`、`test/reservation-submit.test.ts`、`test/retention-sweep.test.ts`）。食い違ったら T035〜T039 の一覧を直す
- [X] T033 [P] [US3] `test/migration-lock-owner-integrity.test.ts` を書く（`node:sqlite` で migration を順に当てる）。持ち主の無い追加が `lock_owner_missing` で失敗し、`classifyReservationWriteError` が `null` を返すこと（予約、`external_block`、`admin_hold`、予約のロックにブロックの id を指す場合、お客様の時間のロック。data-model.md の `slot_locks.owner_type`、`slot_locks.owner_id`、`customer_time_locks.owner_type`、`customer_time_locks.owner_id`）。`owner_type`・`owner_id` の更新が `lock_owner_immutable` で失敗し、ほかの列の更新は成功すること。ロックが残る予約の削除が `reservation_has_locks` で失敗し、2 つの表から解放した後は成功すること。`external_blocks` の削除が止まらないこと。trigger の前のデータ（持ち主の無いロック）に当てても、行と schema が変わらず、`foreign_key_check` が空、`integrity_check` が ok で、新しい持ち主の無い追加だけが拒まれること。持ち主が存在する追加が、今までの `slot_unavailable` と `customer_time_conflict` の分類のままであること。戻しの SQL（`DROP TRIGGER IF EXISTS` の 5 文。試験の中の文字列）が trigger を消し、行を変えないこと。`0067` が無い今は失敗することを見る（FR-006、FR-020、FR-021、FR-022）
- [X] T034 [P] [US3] `test/helpers/lock-owner.ts` に、持ち主の予約（または `external_blocks` の行）を作る補助 `seedLockOwnerReservation` を書き、T033 とほかの fixture から使う（FR-020）
- [X] T035 [P] [US3] 試験の fixture を、持ち主を実際に作ってからロックを書き、ロックを解放してから予約を消す順に直す（予約）: `test/admin-available-slots.test.ts`、`test/admin-create-reservation.test.ts`、`test/admin-reschedule-preview.test.ts`、`test/admin-reschedule-commit.test.ts`。期待値は変えない
- [X] T036 [P] [US3] 同じ直しをメニュー変更の試験に: `test/admin-reservation-menu-change-preview.test.ts`、`test/admin-reservation-menu-change-commit.test.ts`
- [X] T037 [P] [US3] 同じ直しをブロック、お客様の削除、休業の試験に: `test/admin-external-blocks.test.ts`、`test/admin-customer-delete.test.ts`、`test/all-day-linked-cancellation.test.ts`
- [X] T038 [P] [US3] 同じ直しを Google の同期と取り込みの試験に: `test/google-calendar-import.test.ts`、`test/google-import-resume-checkpoint.test.ts`、`test/google-calendar-sync-owner-serialization.test.ts`、`test/public-availability-google-live.test.ts`
- [X] T039 [P] [US3] 同じ直しを予約と app の試験に: `test/reservation-submit.test.ts`、`test/app.test.ts`。`test/retention-sweep.test.ts` は、履歴（`0067` より前の行）を表す 2 つの追加の trigger（`trg_slot_locks_owner_insert`、`trg_customer_time_locks_owner_insert`）を `beforeEach` で落とす（公開 #151 の merge の後に rebase する）
- [X] T040 [US3] `test/db-integrity-triggers.worker.test.ts` に、ロックの場合を足す。持ち主の無い `slot_locks` の追加と持ち主の無い `customer_time_locks` の追加が、それぞれ `env.DB.batch` ごと失敗し、同じ batch の予約が残らないこと。`owner_type`・`owner_id` の更新が `lock_owner_immutable` で失敗すること（2 つの表）。ロックが残る予約の削除が `reservation_has_locks` で失敗すること。文言が Worker に届き、`classifyReservationWriteError` が `null` を返すこと。これで 7 つの trigger（`0066` の 2 つと `0067` の 5 つ）が workerd の D1 で実行される。`0067` が無い今は、ロックの場合が失敗することを見る（FR-002、FR-020）
  - 2026-12-10（追加）: `test/lock-owner-writers.worker.test.ts` が、staging で手で通せない本物の書き手を、workerd の D1 で `0067` 入りで通す。公開の予約（`createPublicReservation`）、その承認（`runAdminReservationAction`）、Google の取り込み（`processDueGoogleCalendarImportJobs`）の新しいブロックと、既にあるブロックの書き直し（毎晩の全件の取り込みが通る経路）。持ち主のブロックが無いロックを D1 が拒むことも確かめる。ロックを予約やブロックより先に入れる変異で、対応する試験が落ちることを確かめた。`0067` を外すと同じ変異でも試験は通るので、順番の誤りを止めているのは `0067` の trigger である。承認はロックの `lock_status` だけを書き換え、`0067` の trigger は動かない

### Implementation for User Story 3

- [X] T041 [US3] `migrations/0067_lock_owner_integrity.sql` に、5 つの trigger（`trg_slot_locks_owner_insert`、`trg_customer_time_locks_owner_insert`、`trg_slot_locks_owner_immutable`、`trg_customer_time_locks_owner_immutable`、`trg_reservations_delete_requires_released_locks`）を書く（data-model.md の `slot_locks.owner_type`、`slot_locks.owner_id`、`customer_time_locks.owner_id`）。先頭に、既存の行を検査しないこと、適用の前に PF1 が 0 であること、文言が分類の部分文字列（`slot_locks`、`customer_time_locks`、`store_closed`）を含まないこと、`admin_hold` は常に拒むこと、`external_blocks` の削除に guard を付けない理由（連鎖）を書く。`BEGIN`・`COMMIT` と、50 バイトを超えるパターンを書かない。`src` を変えない。T033・T040 が通ることを見る（FR-004、FR-020、FR-023）
- [X] T042 [US3] 公開側の全部の試験（T035〜T039 で直していない失敗がないこと）、US1 の規約の試験（`0067` の SQL を調べる）、`test/migrations.test.ts`、`test/migration-behavior.test.ts`、`test/hot-path-indexes.worker.test.ts` が通ることを確かめ、`npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` を通す
  - 2026-12-10 証拠: `0067` が無い今のコードで、`test/migration-lock-owner-integrity.test.ts` が 10 試験失敗した（`rejects %s whose owner row does not exist` の 5 件、`keeps lock owners immutable and other lock columns writable`、`refuses to delete a reservation until both lock tables release it`、`is undone by the five DROP TRIGGER statements without changing any row`、`keeps rows and schema objects, adds five triggers, and checks only future writes`、`can be applied twice`。後ろの 2 件は migration のファイルが無いため）。`test/db-integrity-triggers.worker.test.ts` の workerd D1 では 4 試験失敗した（`fails the whole batch when a slot_locks row has no owner, and leaves no reservation`、同じ `customer_time_locks`、`fails an update of the owner of a lock, in both tables`、`fails the deletion of a reservation that still has locks, and allows it after release`）。T032 の測定: 5 つの trigger を当てて fixture を直す前に全部の試験を流すと、失敗は設計の時点と同じ 16 ファイルで、試験は 49 件（設計の測定は 48 件。1 件多い）。ファイルごとの件数は `admin-available-slots` 10、`admin-create-reservation` 1、`admin-customer-delete` 1、`admin-external-blocks` 2、`admin-reschedule-commit` 4、`admin-reschedule-preview` 4、`admin-reservation-menu-change-commit` 3、`admin-reservation-menu-change-preview` 3、`all-day-linked-cancellation` 1、`app` 2、`google-calendar-import` 6、`google-calendar-sync-owner-serialization` 1、`google-import-resume-checkpoint` 1、`public-availability-google-live` 2、`reservation-submit` 4、`retention-sweep` 4。T035〜T039 の一覧は、この 16 ファイルのままで足りた。今は、`npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` がすべて通る（`npm test` は node 側が 211 ファイル・5670 試験、workerd 側が 8 ファイル・62 試験）。US1 の規約の試験は `0067` の SQL も調べて通る。`src/` は変えていない（`git diff --name-only 016-us2-menu-guard` に `src/` が無く、`migrations/` は `0067_lock_owner_integrity.sql` だけ）。
- [X] T043 [US3] （非公開）非公開リポジトリの手元の複製（scratch。本物の checkout は変えない）に、公開の US3 の差分（`0067` の migration、試験、補助）を取り込み、非公開側の全部の試験を流して、非公開だけの overlay の失敗を数え、直し方を決める。設計の時点の測定は、overlay の 8 ファイル・27 試験（`admin-available-slots`、`admin-create-reservation`、`all-day-linked-cancellation`、`app`、`google-calendar-import`、`google-import-resume-checkpoint`、`public-availability-google-live`、`reservation-submit`）と、非公開だけの `test/backfill-phone-canonical.test.ts` の 4 試験。これは T044 の前に終える（FR-024）
  - 2026-12-10: 済み。非公開側の全部の試験を流し、`0067` に合わせて直す試験と直し方を決めた（細部は非公開側の記録）
- [X] T044 [US3] PR（migration は `0067` だけ）を、`review-changes`（OCR と ponytail）→ commit → PR → CI とボット → `review-changes`（4 つすべて）→ マージする。マージするのは、直前に本番で PF1 を流してすべて 0 のときだけ（非公開側で確かめ、結果は非公開側にだけ書く）で、T043 が済んでいるときだけ。マージの前に、US3 の `[X]` のタスクを `/speckit-verify-tasks` で実装の文脈を持たないサブエージェントに確かめさせ、report を PR に含める。PR の本文に、戻し方と、非公開の情報が無いことを書く（FR-003、FR-023）
  - 2026-12-11: 公開 #160（`150dd41`）でマージした。migration は `0067` だけ。マージの直前に、本番で PF1 を読み取りだけで流し、すべて 0 だった（非公開側に記録。件数は書かない）。T043 は済み。`review-changes` を最後の branch で流し、確かな指摘は試験の不足 3 つで、直した。T032〜T042 は `/speckit-verify-tasks` を実装の文脈を持たないエージェントで確かめ、report を PR に含めた。PR の本文に、戻し方（5 つの `DROP TRIGGER IF EXISTS`、戻し用の branch `016-us3-rollback-ready`）を書き、非公開の情報は無い

**Checkpoint**: 公開 main に `0067` が入る。今の Worker の振る舞いは変わらない。

---

## Phase 7: US3 の非公開側の採用と本番の確認（非公開）

- [X] T045 [US3] （非公開）運用の監視の PR（scope は gated）を、PF1 の `slot_lock_block_missing` と PF2 の `slot_lock_block_not_active` が本番でどちらも 0 のときだけ出す。`scripts/cloudflare-ops-evidence.mjs` に `orphaned_block_lock` の項目（ブロックが持ち主で、そのブロックが無いか `active` でないロック。猶予なし、自動の掃除なし）を足し、「進める処理の無い行は attention にしない」という既存の規則の例外として、理由と、オーナーが承認する修復の書き方をコメントに書く。`test/cloudflare-ops-evidence.test.ts`（変更前に失敗する試験。Sonar は vitest だけを数えるので、新しい確認はこの `.ts` に書く）と `test/cloudflare-ops-evidence.test.mjs`（schema の fixture）を直し、`docs/CLOUDFLARE_OPS_MONITOR.md` に 1 行足す。マージの前に、新しい SQL を staging で読み取りだけで流し、D1 が受け付けることを確かめる。マージし、昇格し、次の定期の監視が緑であることを確かめる。US3 を本番へ昇格する前に終える（FR-025）
  - 2026-12-10: 非公開 #850（scope は gated）でマージし、本番へ昇格した（run 48523110594）。運用の監視に `orphaned_block_lock` を足した（猶予なし、自動の掃除なし）。「進める処理の無い行は attention にしない」という規則の例外として、理由と、オーナーが承認する修復のことをコメントに書いた。新しい SQL は、マージの前に staging と本番で読み取りだけで流し、D1 が受け付けた。事前の確認（PF1 の `slot_lock_block_missing` と PF2 の `slot_lock_block_not_active`）は本番でどちらも 0。昇格の後の最初の定期の運用の監視は緑だった。US3 の昇格より前に済ませた
- [X] T046 [US3] （非公開）US3 の公開の merge commit を採用する PR で、共有の試験と補助（`test/helpers/lock-owner.ts`）を importer で取り込み、`migrations/0067_lock_owner_integrity.sql` を overlay に写して lock の entry を足す。`.github/workflows/migrations-guard.yml` の `THRESHOLD` を 67 から 68 にし、`test/migrations-guard.test.ts` を直す。T043 の結果に沿って、overlay の試験と `test/backfill-phone-canonical.test.ts` の fixture を直す。`docs/PHASE2_SMOKE.md` の Step 3 に、手作業の `DELETE` の前に `cleanupFixtureReservation` を流す手順を足す。`docs/SPEC.md`（予約とロックの節）に、持ち主の種類ごとの不変条件と、DB が守るものを書く。`node scripts/public-source.mjs verify <公開 source の checkout>` と、非公開側の CI と同じ一式を通してから push する
  - 2026-12-11: 公開 `150dd41`（#160）を、非公開の採用 PR #852（`9ea1100`）で取り込んだ。共有の試験と補助（`test/helpers/lock-owner.ts`）は importer で、`migrations/0067_lock_owner_integrity.sql` は overlay にバイトのまま写して lock の entry を足した。migration の守りの上限を 68 にして `test/migrations-guard.test.ts` を直し、非公開だけの試験の fixture を持ち主を先に作る順に直し、`docs/PHASE2_SMOKE.md` と `docs/SPEC.md` に手順と不変条件を足した。`node scripts/public-source.mjs verify` と非公開側の CI と同じ一式を通してから push した
- [X] T047 [US3] （非公開）採用 PR を `review-changes` で確かめてマージし、staging への配備を見届ける（US2 が本番に昇格済みであること。T031）。マージの直前（`0067` が staging に当たる前）に staging で PF1 を流して 0 であることを確かめる。配備の後に、もう一度 PF1 が 0 であることと、読み取りの `sqlite_schema` の確認で `trg_slot_locks_owner_%`、`trg_customer_time_locks_owner_%`、`trg_reservations_delete_requires_released_locks` が合計 5 つあることを確かめる。次に、quickstart.md の「3. staging の通し」の全部の経路を、`0067` が入った staging で通し、失敗がなく、Sentry に `lock_owner_missing`、`lock_owner_immutable`、`reservation_has_locks` が出ないことを確かめる。結果を日付つきで書く（FR-005）
  - 2026-12-11: 採用 PR（非公開 #852）のマージの直前に staging で PF1 を流して 0 だった。staging の配備（run 48637028220）で `0067` が当たり、その後も PF1 は 0 で、`trg_slot_locks_owner_%`・`trg_customer_time_locks_owner_%`・`trg_reservations_delete_requires_released_locks` は合計 5 つだった。架空のお客様で、staging の管理画面から、予約の作成、日時の変更、メニューの変更、繰り返しのブロックの作成と取り消し、予約の取り消し、お客様の完全な削除を通し、各段の後にロックを読み取りで確かめた。画面とコンソールのエラーは無く、Sentry に `lock_owner_missing`・`lock_owner_immutable`・`reservation_has_locks` は出なかった。公開の予約（LINE ログインと Turnstile）と承認は、T030 と同じく、`test/lock-owner-writers.worker.test.ts`（workerd の D1 で `0067` 入り）で代えた
- [X] T048 [US3] （非公開）昇格の直前に、本番で PF1 をもう一度流し、すべて 0 であることを確かめる。`docs/ENVIRONMENT.md` の Deploy scope and production promotion の手順のコマンドブロックをそのままコピペして本番へ昇格し、返った run ID を最後まで見届ける。本番で 5 つの trigger があり、Sentry が静かで、次の運用の監視が緑で、既存の行が書き換わっていないことを確かめ、日付つきで書く（件数は書かない）（FR-023）
  - 2026-12-11: 昇格の直前（05:23 JST）に本番で PF1 を流し、すべて 0 だった。`docs/ENVIRONMENT.md` の手順のコマンドブロックで、非公開 main の `9ea1100`（#852）を昇格した（Deploy run 48639390244）。昇格の後、本番の trigger は 5 つで、PF1 はすべて 0、health は `ok`、Sentry に `lock_owner_missing`・`lock_owner_immutable`・`reservation_has_locks` は無い。`0067` は `CREATE TRIGGER` だけで、既存の行は書き換わっていない。昇格の後の運用の監視（run 48795904461。手動で起動した。22:49 JST）はすべて OK で、昇格の後の Google の取り込みはすべて誤りなく済んだ。戻し方は公開の branch `016-us3-rollback-ready`

**Checkpoint**: US3 が本番で動く。

---

## Phase 8: Polish

- [X] T049 `/speckit-converge` を流し、計画に書いたのにまだ作っていない作業を `tasks.md` に足して、終わるまで繰り返す
  - 2026-12-11: `/speckit-converge` を、T051・T052 の PR と、この記録の branch を合わせた木で流した。spec と plan にあって作業の無いものは無く、`tasks.md` に足す作業は無かった（収束）
- [X] T050 すべての story の後の最後の確認として、`/speckit-verify-tasks` を、実装の文脈を持たない新しいセッションかサブエージェントで、対象を `specs/016-db-consistency` と明示して流す（story ごとの確認は T018・T028・T044 で済ませる）（非公開の `docs/spec-kit/README.md` の注意）。指摘は 1 件ずつコードで確かめて直し、report をこの PR に含める
  - 2026-12-11: `/speckit-verify-tasks` を、実装の文脈を持たないエージェントで、`[X]` のすべての項目に流した。中身の無い完了は無かった。非公開側の手順の項目（T004、T005、T019、T020、T029〜T031、T043、T045〜T047）は、公開の木では記録しか見られないので、記録の確かめとして扱った。report は `verify-tasks-report.md` の「T050 final check (2026-12-11)」
- [X] T051 `notification_jobs` と `calendar_sync_jobs` の取り出しに、`datetime(available_at)` の比較に合わせた式の索引を追加する。Q10・Q11 で実際の問い合わせが統計なしで範囲検索を使うことを確かめる（[research.md の R4](research.md#r4-包んだ比較の実行計画)）。
  - 2026-12-11　`0068` で両テーブルに `(status, datetime(available_at))` の索引を追加した。
  - 2026-12-12　[公開 #167](https://github.com/ojungo69/reservation-line-homepage-source/pull/167) で完了済みジョブが大半のデータを用意し、Q10・Q11 で実際の取り出し SQL が統計なしで範囲検索を使うことを Node SQLite と D1 で確認した。Q9 は専用索引の列と実行計画での `status` 検索を別々に検証する。統計を採ると `0068` があっても全表走査になる場合がある。本番 D1 で `ANALYZE` と `PRAGMA optimize` は実行しない。統計採取を導入する前に、偏ったデータでも範囲検索になるように修正し、隔離した D1 で採取前後を比較する。
- [X] T052 規約の試験の穴を塞ぐ。引用符付きの列名（`"created_at" >= ?` など）も比べ方を調べる。既定値だけで書かれる 2 列（`notification_jobs.created_at`、`google_calendar_import_jobs.created_at`）を書く INSERT・UPDATE が `src` と migration に無いことを、試験で確かめる（US1 の採用のレビュー、2026-12-10）
  - 2026-12-11: 規約の検査は、引用符付きの列名（`"x"`、`` `x` ``、`[x]`）と、引用符付きの修飾（`t."x"`）・表名も、引用符なしと同じに判定する。既定値だけで書かれる 2 列を書く INSERT・UPDATE（列名の一覧、`ON CONFLICT ... DO UPDATE SET`、列の一覧のない INSERT、表を作り直す `RENAME TO` を含む）が `src` と migration に無いことを、`test/db-consistency-guards.test.ts` で確かめる。許可リストへの追加はなし。
- [X] T053 （非公開）「#623（非公開）」の完了の項目を、PR へのリンクつきで 1 つずつ確かめて済みにする（メニューの正本の文書化は ADR-0005 の merge、`service_id` の不整合の防止は US2 の昇格の後、owner の存在確認は US3 の昇格の後、時刻の項目は US1 の merge の後）。非公開の `CLAUDE.md` の Active feature の段落を書き換える。US3 の本番の確認と T050 の後に、「#623（非公開）」を閉じる
  - 2026-12-12　ADR 0005 のメニュー正本、先頭メニューの整合性、ロック所有者の存在、時刻の比較規約について、関連 PR と反映後の確認結果を各完了条件に結び付け、非公開の課題を閉じた。時刻の比較規約はスキーマ付きの別名と運用スクリプトも検証した。
  - 2026-12-14　非公開側の `CLAUDE.md` に完了記録と本番での統計採取の注意を反映した。

---

## Dependencies & Execution Order

- Phase 1（spec の PR、ADR、事前の確認）→ Phase 2（US1）→ Phase 3（US1 の採用と昇格）→ Phase 4（US2）→ Phase 5（US2 の採用と昇格）→ Phase 6（US3）→ Phase 7（US3 の採用と昇格）→ Phase 8
- US1 を先に入れる（規約の試験が `0066`・`0067` の SQL を調べる）。US3 の採用を staging に出すのは、US2 の本番への昇格（T031）の後。US2 と US3 の trigger を同じ staging の配備に入れない
- T005 は T006 の前（PF6〜PF8 が格上げする列を決める）。T043 は T044 の前。T045 は T048 の前。T044 は、本番の PF1 が 0 のときだけ
- US1 の中: T006 は `test/db-consistency-guards.test.ts` を、T011 は `test/helpers/hot-path-indexes.ts` を触るので、T006 を先に、T007〜T011 は別のファイルなので並べてよい。T012〜T016 は別の `src` のファイルなので並べてよい
- US2 の中: T022・T023・T024 は別のファイルなので並べてよい。T025 は T026 の前に失敗を見る。T023 は US1 の PR の後なので、T006 と同じファイルでも競合しない
- US3 の中: T033〜T039 は別のファイルなので並べてよい（T034 の補助を先に作る）。T040 は T025 が作ったファイルに足す。T041 は T033・T040 の失敗を見た後

## Parallel Example

```text
US1: T006 → [T007, T008, T009, T010, T011] → [T012, T013, T014, T015, T016] → T017 → T018
US2: [T022, T023, T024] → T025 → T026 → T027 → T028
US3: T032 → [T033, T034, T035, T036, T037, T038, T039] → T040 → T041 → T042 → T043 → T044
```

## Implementation Strategy

- MVP は US1（時刻の規約）。migration が無く、本番の行の書き込みも要らない。US1 を出した後、US2、US3 を、それぞれ別の PR、別の非公開側の採用、別の staging の配備、別の昇格で出す
- 本番で trigger が効き始めるのは、US2 と US3 のそれぞれの昇格の後。それまで本番の書き込みは変わらない
- US3 は、事前の確認（PF1）がすべて 0、staging の通しが成功、運用の監視が本番で動いていること、の 3 つがそろったときだけ昇格する。1 つでも欠ければ、昇格せず、原因の書き手の特定か、オーナーの判断（修復の承認）に戻る
