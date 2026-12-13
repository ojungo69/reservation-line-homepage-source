# Tasks: 通知の記録を 90 日で消す（日次の保持の掃除）

**Input**: `specs/015-notification-retention/` の spec.md、plan.md、research.md、data-model.md、quickstart.md

**Tests**: 憲法 VI により必須。新しい振る舞いの試験を先に書き、今のコードで失敗することを見てから実装する。

**Organization**: 公開側は PR-A（migration）→ PR-B（規則、本番では動かない）→ PR-C（本番を開く）の 3 つ。PR-B の中は user story ごと。「（非公開）」の印の作業は、非公開の運用リポジトリで行う。公開側の文書と PR に、本番の件数などの運用の値を書かない。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 別のファイルで、前の作業に依存しないので並べてよい
- **[Story]**: spec.md の user story（US1〜US3）

---

## Phase 1: Setup

- [X] T001 公開 source の main（`4f630cb`）から `015-notification-retention` の branch を作り、spec・plan・research・data-model・quickstart・checklists を `specs/015-notification-retention/` に置く

---

## Phase 2: Foundational（PR-A、migration だけ）

**Purpose**: 連鎖の削除が送信の試行の記録をジョブ ID で引けるよう、索引を先に足す（憲法 V。規則より前の別の PR）

- [X] T002 [P] 索引の試験を `test/notification-logs-job-index.test.ts` に書く。`node:sqlite` で `migrations/` を順に当て（`test/hot-path-indexes.test.ts` の当て方）、`0065` の後に `idx_notification_logs_job` があること、`EXPLAIN QUERY PLAN SELECT 1 FROM notification_logs WHERE notification_job_id = ?` がこの索引を使うこと、`0065` を 2 回当てても失敗しないことを確かめる。`0065` が無い今は失敗することを見る（data-model.md の notification_logs.notification_job_id）
- [X] T003 `migrations/0065_notification_logs_job_index.sql` に `CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(notification_job_id);` だけを書く（先頭に 1〜2 行の理由のコメント。`;` を含む行のコメントは書かない）。T002 が通ることを見る
- [X] T004 migration を全部当てる既存の試験（`test/migrations.test.ts`、`test/migration-behavior.test.ts`、`test/hot-path-indexes.test.ts`、`test/hot-path-indexes.worker.test.ts`）が通ることを確かめ、`npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` を通す
- [X] T005 `review-changes`（OCR と ponytail）→ commit → PR-A → CI とボットの指摘 → `review-changes`（4 つすべて）→ マージ。quality の設定のファイルには触れない
  - 2026-12-10: PR-A を公開 #148（`ae01f78`）でマージした。migration は `0065` だけで、試験は `0065` が無い間は失敗することを見てから通した。`review-changes`（OCR、Codex、code-review、CodeRabbit CLI、ponytail）の確かな指摘は、すべて spec の文書の直しで、反映した。CI と Sonar が通り、quality の設定のファイルには触れていない

**Checkpoint**: 公開 main に `0065` が入る。今の Worker の振る舞いは変わらない。

---

## Phase 3: User Story 1 - 送信済みの通知の記録が 90 日で消える（Priority: P1、PR-B）🎯 MVP

**Goal**: 送信済みで最後の更新から 90 日を超えた通知ジョブと、その送信の試行の記録が、日次の掃除で消える（spec.md FR-001、FR-004、FR-006）

**Independent Test**: 最後の更新が 91 日前・89 日前・今日の送信済みのジョブ（試行の記録つき）で掃除を 1 回動かし、91 日前のものだけが消える

### Tests for User Story 1

- [X] T006 [US1] `test/retention-sweep.test.ts` の「`notification_jobs` は消さない」の試験（`never sweeps notification_jobs`）を、切り替えを渡さない呼び出しでは今までどおり消さない試験に書き換える（期待を弱めない）。通知ジョブの種の作り方 `seedJob`（`seedCalendarSyncJob` と同じ形。id、status、created_at、updated_at、last_error、template_key）と、試行の記録・確認の記録の種の作り方を、同じ describe に足す
- [X] T007 [US1] `test/retention-sweep.test.ts` に、`notificationRetention: true` の試験を足す: 送信済みで 91 日前は消え、89 日前と今日は残る。消えたジョブの試行の記録も消える。`2026-03-09 12:00:00`（既定の形）と `2026-03-09T12:00:00.000Z`（ISO）の両方で境が同じになる。`updated_at` が日時として読めない行は残る。掃除の結果の `deleted.notification_jobs` に消したジョブの件数が出る（spec.md US1 の受け入れの場面 1〜3）。一緒に消えた試行の記録を件数に含めないことは、workerd の D1 で `test/notification-retention.worker.test.ts` に書く（D1 の `meta.changes` は連鎖も数えるが、手元の SQLite は数えない。research.md R8）。今日の送信済みのジョブの試行の記録が残り、当月の LINE の送信数（`src/line/quota.ts` の当月の集計）が掃除の前後で同じになる（spec.md FR-011、SC-005）。今のコードで失敗することを見る

### Implementation for User Story 1

- [X] T008 [US1] `src/retention-sweep.ts` に `NOTIFICATION_RETENTION_DAYS = 90` と、規則 `sweepNotificationJobs` を足す。`buildSweepRules` の配列と孤立した確定ロックの解放（`sweepOrphanedConfirmedLocks`）の後に、同じ try の中で動かす（research.md R3）。消した件数は `RETURNING id` の行の数（research.md R8）。（`cappedDelete` をモジュールの上に移して使う、`DELETE_BATCH_LIMIT`、`datetime(updated_at) < datetime(?)`、まず `status = 'succeeded'` の腕）。規則は `runRetentionSweepPhase1` の入力 `notificationRetention?: boolean`（既定は偽）が真のときだけ足す（data-model.md の notification_jobs.status と notification_jobs.updated_at、切り替え）。T007 が通ることを見る

**Checkpoint**: US1 の試験が通り、切り替えを渡さない掃除の結果は今と同じ。

---

## Phase 4: User Story 2 - 注意が要る失敗は消えず、確認済みの失敗は 90 日後に消える（Priority: P1、PR-B）

**Goal**: 未確認の失敗と進行中は消えず、確認済みの失敗は、最後の更新と最後の確認の両方から 90 日を超えたら消える（spec.md FR-002、FR-003、FR-005）

**Independent Test**: 未確認の失敗（200 日前）、確認済みの失敗（確認 10 日前と 100 日前）、確認が 2 回（100 日前と 10 日前）、進行中（200 日前）で掃除を 1 回動かし、確認が 100 日前だけのものだけが消える

### Tests for User Story 2

- [X] T009 [US2] `test/retention-sweep.test.ts` に、spec.md US2 の受け入れの場面 1〜5 の試験を足す: 未確認の `dead`（`last_error = 'line-monthly-quota-exhausted'` を含む）と `failed` は 200 日前でも残る。確認が 10 日前なら残り、100 日前なら消える。確認が 2 回で新しいほうが 10 日前なら残る。`queued`・`processing`・`retryable` は 200 日前でも残る。消したジョブの確認の記録（`audit_logs`）は残る。管理画面の注意に数える未確認の失敗の件数と、状態ごとの件数（未確認の失敗、月間上限で止まった失敗、進行中）が、掃除の前後で同じになる（spec.md FR-011、SC-005、SC-006）。確認の記録の時刻が読めない失敗は 200 日前でも残る（FR-006）。同じ予約に未確認の失敗か進行中のジョブがあると、その予約の送信済みのジョブも 90 日を超えて残る（FR-003。確定の失敗と、日時の変更の送信済みの組）。今のコードで失敗することを見る

### Implementation for User Story 2

- [X] T010 [US2] `src/retention-sweep.ts` の通知の規則に、失敗の腕を足す: `status IN ('failed', 'dead') AND datetime(updated_at) < datetime(?) AND EXISTS (確認) AND NOT EXISTS (確認 AND (datetime(audit_logs.created_at) IS NULL OR datetime(audit_logs.created_at) >= datetime(?)))`。規則全体に、同じ予約に進行中か未確認の失敗のジョブが無いこと（`NOT EXISTS`、別名の `open_job` で確認の条件を書く。`NOTIFICATION_ACKNOWLEDGEMENT_SQL` は `notification_jobs.id` を指すので使えない）を足す（FR-003）。確認の条件は `src/admin/sync-recovery.ts` の `NOTIFICATION_ACKNOWLEDGEMENT_SQL` を使う（`src/notifications/daily-ops-summary.ts` と同じ import。循環しないことを確かめる）。最後の確認の時刻は `datetime(audit_logs.created_at)` で比べる（data-model.md の audit_logs.action、audit_logs.target_type、audit_logs.target_id、audit_logs.created_at）。T009 が通ることを見る

**Checkpoint**: US1・US2 の試験が通る。

---

## Phase 5: User Story 3 - 消す作業が時間内に終わり、ほかの規則を邪魔しない（Priority: P2、PR-B）

**Goal**: 上限 500 件と翌日の繰り越し、規則の順（最後）、既存の規則の件数が変わらないこと、本番では動かないこと（spec.md FR-007、FR-008、FR-010、plan.md の PR-B）

**Independent Test**: 上限より多い対象で掃除を 2 回動かし、1 回目に 500 件、2 回目に残りが消える。新しい規則より前の規則の件数は、切り替えの有無で同じ

### Tests for User Story 3

- [X] T011 [US3] `test/retention-sweep.test.ts` に試験を足す: 対象が 501 件のとき 1 回目に 500 件、翌日に 1 件消える（既存の `caps each table at 500 rows per run and drains the remainder next day` と同じ形）。`deleted` の鍵の順で `notification_jobs` が最後。通知の削除が失敗しても、孤立した確定ロックはその前に解放されている（失敗を注入した D1 で確かめる）。ほかの表の件数が、切り替えの有無で同じ。今のコードで失敗することを見る
- [X] T012 [US3] 切り替えの試験を `test/retention-sweep.test.ts` に足す: `isNotificationRetentionSweepEnabled` が `staging` と `local` で真、`production` と未設定で偽（公開 source の specs/011 の `isReservationMenuChangeEnabled` の試験と同じ形）
  - PR-C（T019）で、`production` の期待を真に変えた（本番でも動く）。この作業の文は、PR-B までの決まりのまま残す

### Implementation for User Story 3

- [X] T013 [US3] `src/runtime-config.ts` に `isNotificationRetentionSweepEnabled(env)` を足す（`ENVIRONMENT` が `staging` か `local` のときだけ真。環境変数の切り替えにしない理由をコメント 1 行）。`src/index.ts` の日次の掃除の呼び出しを `runRetentionSweepPhase1({ db: env.DB, notificationRetention: isNotificationRetentionSweepEnabled(env) })` にする。T011・T012 が通ることを見る
  - PR-C（T019）で、`production` でも真にした。この作業の文は、PR-B までの決まりのまま残す
- [X] T014 [US3] `src/retention-sweep.ts` の冒頭の説明、`CALENDAR_SYNC_JOB_RETENTION_DAYS` の上のコメント（「notification_jobs are NOT swept」）、規則の配列の中のコメント（「notification_jobs / notification_logs are deliberately NOT swept here」）を、新しい規則に合わせて直す。規則の上に、リマインドの送る時刻の上限（72 時間）に依存する前提を 1 行で書く（spec.md Edge Cases）
  - 2026-12-10（実装と試験）: 規則は `sweepNotificationJobs` で、既存の規則の配列と孤立した確定ロックの解放の後に、同じ try の中で動く（掃除の結果の鍵の順でも最後）。`cappedDelete` をモジュールの上に移した（中身は同じ）。消した件数は `RETURNING id` の行の数で、workerd の D1 では `meta.changes` が連鎖したログも数えて落ちることを `test/notification-retention.worker.test.ts` で確かめた。同じ予約に進行中か未確認の失敗があれば、その予約のジョブを残す。日次の掃除の呼び出しが切り替えの値を渡すことは `test/sentry-hookup-scheduled.test.ts` で確かめた（staging で真、production で偽）。新しい試験は実装の前に失敗した。変異の確認: 保持を 89 日・91 日にする、時刻の読めない確認を条件から外す、最近の確認の条件を外す、`queued` も消す、規則をロックの解放の前に動かす、同じ予約の未確認の失敗・進行中の条件を外す、件数を `meta.changes` にする、呼び出しで切り替えを渡さない、のどれでも試験が落ちる。レビュー（2026-12-10）の指摘で、`datetime()` が古い日時として読む日付の無い値（`12:00:00`）と数だけの値（`0`）も読めない日時として残すようにした（`updated_at` と確認の時刻の両方。形の確かめを外すとそれぞれ試験が落ちる）。

**Checkpoint**: 公開側の全部の試験が通り、本番では規則が動かない。

---

## Phase 6: PR-B の仕上げ

- [X] T015 `npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check` を通す。`review-changes`（OCR と ponytail）→ commit → PR-B → CI とボット → `review-changes`（4 つすべて）→ マージ。PR の本文に、予約の詳細の通知の履歴が 90 日を超えた予約で空になることと、本番では動かないことを書く
  - 2026-12-10: 全部の確認とレビューの後に、PR-B を公開 #151 でマージした。後始末（公開の次の PR）: コメントの spec の名前を `specs/015-notification-retention` にそろえ、別の操作（再送の記録）や別の種類のジョブへの確認の記録では消えないこと（同じ予約の側も）を試験で固定した（action と target_type の条件を、どちらの側で外しても試験が落ちる）

---

## Phase 7: （非公開）採用と staging の確認

- [X] T016 （非公開）PR-A と PR-B の公開の commit を 1 つの採用 PR で取り込む（`docs/PUBLIC_SOURCE_OPERATIONS.md` の Import one fixed revision）。`migrations/0065_notification_logs_job_index.sql` をバイトのまま写し、lock の overlay に足し、`.github/workflows/migrations-guard.yml` の上限を 66 にして理由の行を足し、`test/migrations-guard.test.ts` の受け入れと拒否の例を直す
- [X] T017 （非公開）運用の文書を同じ PR で直す: `docs/policies/data-retention.md`（§2 の通知ログを 90 日、§4 の自動削除の対象と、未確認の失敗を消さないこと）、新しい ADR（通知の保持 90 日の決定。ADR 0003 の決定 5 を置き換える）、`docs/SPEC.md`・`docs/admin-authz-matrix.md`・`docs/README.md` の通知の保持の記述、運用の監視の説明（変わらないことの確認を含む）
  - 2026-12-10: T016 と T017 は非公開側の 1 つの採用 PR でマージした
- [X] T018 （非公開）採用 PR を `review-changes` で確かめてマージし、staging への配備を見届ける。次の日次の掃除の前と後に、staging の通知ジョブを状態ごと・90 日を超えたものごとに読み取りで数え、規則のとおりに消え、未確認の失敗と進行中が残り、掃除の日次の印が付いたことを確かめる（quickstart.md の 2）。結果をここに日付つきで書く（件数は書かない）
  - 2026-12-10: 採用 PR のマージ、staging への配備、本番への昇格（本番では規則は動かない）を見届け、staging の管理画面を読むだけで開いてコンソールのエラーが無いことを確かめた。次の日次の掃除の前後の数えは未了
  - 2026-12-11: staging の日次の掃除（01:05 JST）の前と後に、通知のジョブと記録を読み取りだけで数え、掃除の前に控えた id で照らした。規則の対象のジョブと、そのジョブの記録だけが消えた。残すジョブ（未確認の失敗を含む）とその記録は残り、どのジョブにもつながらない記録は無く、掃除の日次の印が付いた。掃除の前に控えた時点の staging には進行中のジョブが無かったので、進行中を残すことは試験（`test/retention-sweep.test.ts`）だけで確かめている（件数は非公開側）

---

## Phase 8: PR-C（本番を開く）

- [X] T019 `src/runtime-config.ts` の `isNotificationRetentionSweepEnabled` に `production` を足し、T012 の試験の本番の期待を真に変える（先に試験を変えて失敗を見る）。`review-changes` → PR-C → マージ
  - 2026-12-10: 先に試験（`test/retention-sweep.test.ts` の `switches on in staging, local and production (PR-C), and nowhere else` と、`test/sentry-hookup-scheduled.test.ts` の本番の場合）を変え、変更の前に 2 件とも失敗することを見てから、切り替えに `production` を足した。PR-C は T018（staging の初回の掃除の確かめ）の後にマージし、マージのときにこの作業を `[X]` にする
- [X] T020 （非公開）PR-C を採用する前に、本番の対象の件数（送信済みで 90 日を超えたもの、確認済みで 90 日を超えた失敗、未確認の失敗）を読み取りで数えて確かめる（quickstart.md の 3）。数えた件数（集計だけ。個人の値と公開側への記載なし）を非公開の PR か issue でオーナーに示し、承認を得てから、採用 PR をマージし、`docs/ENVIRONMENT.md` の Deploy scope and production promotion の手順で本番へ昇格し、返った run ID を最後まで見届ける。次の日次の掃除の後に同じ集計で確かめる。結果をここに日付つきで書く（件数は書かない）
  - 2026-12-10: 本番の対象の件数を読み取りだけで数え、非公開の issue でオーナーに示して、チャットで承認を得た（件数は非公開側）。昇格の直前に、もう一度数える
  - 2026-12-12: 本番の初回の掃除（01:05 JST）の前と後を、ジョブの id で照らした。消えたのは掃除の時点で規則の対象だったものだけで、数は 1 回の上限どおりだった。未確認の失敗と進行中のジョブは残り、残ったジョブの記録は減らず、ジョブの無い記録は無かった（件数は非公開側）。掃除の前の記録で対象を読む SQL が、本番のコードの条件と同じ文字列であることも手元で確かめた。
  - 2026-12-14　2 晩目と 3 晩目も、開始・完了の印とその前後の記録を確認した。実際の開始時刻から 90 日前を基準に、SQL と手元の計算で対象の ID を照合した。各晩の削除結果は前夜の事後記録からも確認できた。2 晩目は上限まで削除し、3 晩目は新たに期限を過ぎた分を含め、対象が残らなかった。未確認の失敗と同じ予約の通知は保持され、残ったジョブの試行記録は減らず、孤立した記録もなかった。

---

## Phase 9: Polish

- [X] T021 `/speckit-verify-tasks` を、実装の文脈を持たない新しいセッションかサブエージェントで、対象を `specs/015-notification-retention` と明示して流す（非公開の `docs/spec-kit/README.md` の注意）
  - 2026-12-11: `/speckit-verify-tasks` を、実装の文脈を持たないエージェントで T001〜T019 に流した。中身の無い完了は無かった。T004 は試験の一式をその木で流せなかった分、T016〜T018 は非公開側の手順なので、記録の確かめとして扱った。report は `verify-tasks-report.md` の「Run 2026-12-11 (T021)」。T020 は初回の掃除の後に記録した
- [X] T022 （非公開）非公開の `CLAUDE.md` の Active feature と、作業の記録を更新する
  - 2026-12-14　非公開側の作業記録と `CLAUDE.md` に、3 晩の結果と初回分の照合完了を記載した。照合用の一時スケジュールを解除し、日次の保持処理は継続する。

---

## Dependencies & Execution Order

- Phase 2（PR-A）→ Phase 3〜6（PR-B）→ Phase 7（採用と staging）→ Phase 8（PR-C と本番）→ Phase 9
- PR-B の中: T006 → T007 → T008（US1）→ T009 → T010（US2）→ T011・T012 → T013 → T014（US3）。どれも `test/retention-sweep.test.ts` か `src/retention-sweep.ts` を触るので、並べない
- T002 と T003 は別のファイルなので、試験を先に書けば並べてよい（T002 は T003 の前に失敗を見る）

## Parallel Example

```text
PR-A: T002（試験）を書いて失敗を見る → T003（migration）
非公開: T016（採用）と T017（文書）は同じ PR の別のファイル
```

## Implementation Strategy

- MVP は US1（送信済みの 90 日）。ただし US2 の「未確認の失敗を消さない」は、同じ規則の条件の一部なので、PR-B では US1〜US3 をまとめて出す（US1 だけを本番に出すことはしない。PR-C の前に staging で全部を確かめる）
- 本番で消し始めるのは PR-C の昇格の後。それまで本番の通知の記録は変わらない
