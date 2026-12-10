# Verify-tasks report: specs/015-notification-retention

- Date: 2026-12-10
- Scope: `all` (base `origin/main` to HEAD plus working tree). T001-T004 are already on `main` (public PR #148, commit ae01f78), so each ID was checked against the whole working tree, not only the branch diff.
- Tasks verified: T001 T002 T003 T004 T006 T007 T008 T009 T010 T011 T012 T013 T014 (13 of the `[X]` tasks; T005, T015 and later are `[ ]` and out of scope)
- Branch: `015-notification-retention-rule` (public PR #151). Verifier had no part in the implementation.
- Fresh session advisory: this run was done by an independent verifier with no implementation context.
- Hooks: `.specify/extensions.yml` registers an optional `verify-tasks` hook only; nothing mandatory to run.

## Execution evidence gathered this run

| Command | Result |
|---|---|
| `npx vitest run test/notification-logs-job-index.test.ts test/migrations.test.ts test/migration-behavior.test.ts test/hot-path-indexes.test.ts test/retention-sweep.test.ts test/sentry-hookup-scheduled.test.ts` | exit 0, 6 files passed, 189 tests passed |
| `npx vitest run --config vitest.worker.config.ts test/notification-retention.worker.test.ts test/hot-path-indexes.worker.test.ts` | exit 0, 2 files passed, 15 tests passed |
| `npm run typecheck` | exit 0 |
| `npm run knip` | exit 0 (configuration hints only) |

Not run: `npm run cf:types`, `npm test` (whole suite), `npm run cf:check` (named in T004). Mutation checks described in the T014 note were not re-run (the working tree must stay unchanged).

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED | 13 |
| VERIFIED (by execution) | 0 (tests were run, but each task is also backed by code evidence) |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 0 |
| WEAK / NOT_FOUND / SKIPPED | 0 |

## Flagged items

None at verdict level. Observations (not verdict-changing) are listed under "Findings".

## Verified items

| Task | Layer 1 files | Layer 2 diff | Layer 3 symbols | Layer 4 wiring | Layer 5 semantic |
|---|---|---|---|---|---|
| T001 | `specs/015-notification-retention/{spec,plan,research,data-model,quickstart}.md`, `checklists/` present | on main/branch | n/a | n/a | Branch base is ae01f78, which descends from 4f630cb (checked with `merge-base --is-ancestor`) |
| T002 | `test/notification-logs-job-index.test.ts` | on main (#148) | 3 tests: index columns plus applying twice (line 33), EXPLAIN QUERY PLAN uses `idx_notification_logs_job` (line 40), migration is only the CREATE INDEX (line 27); uses `node:sqlite` and `hotPathMigrations` | n/a (test) | Passes now |
| T003 | `migrations/0065_notification_logs_job_index.sql` | on main (#148) | `CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(notification_job_id);` with 2 comment lines, none containing `;` | schema object, n/a | The only FK to `notification_jobs` is `notification_logs.notification_job_id ... ON DELETE CASCADE` (`migrations/0001_initial.sql:349`), so the index serves the cascade |
| T004 | the four named migration tests exist | n/a | n/a | n/a | The 3 unit migration tests and the worker hot-path test pass in this run; typecheck and knip pass. `cf:types`, `npm test`, `cf:check` not re-run here |
| T006 | `test/retention-sweep.test.ts` | changed | Test at line 768 `never sweeps notification_jobs unless notification retention is switched on`: no switch passed, both a `dead` and a `succeeded` 400-day-old row survive, and `deleted.notification_jobs` is undefined (strengthened, not weakened). Seeds `seedJob`, `seedLog`, `seedAck` at lines 825-865 | n/a (test) | See finding F1 (helper name) |
| T007 | same plus `test/notification-retention.worker.test.ts` | changed | Line 886 (91 days deleted with logs, 89 days and today kept, count 1), line 906 (default form and ISO form give the same boundary), line 923 (unreadable `updated_at` kept), line 937 (this month's LINE send count unchanged via `countLineSendsSince`), worker test line 19 (count is 3 jobs while 6 logs cascade) | n/a (test) | All pass |
| T008 | `src/retention-sweep.ts` | changed | `NOTIFICATION_RETENTION_DAYS = 90` (line 64), `sweepNotificationJobs` (line 356), `cappedDelete` hoisted to line 70, `RETURNING id` count (lines 391-395), `datetime(updated_at) < datetime(?)`, `status = 'succeeded'` arm, option `notificationRetention?: boolean` (line 412), runs after `buildSweepRules` loop and `sweepOrphanedConfirmedLocks` inside the same try (lines 469-471) | `sweepNotificationJobs` called at line 470; `NOTIFICATION_RETENTION_DAYS` used at line 357 | Real DELETE logic, not a stub |
| T009 | `test/retention-sweep.test.ts` | changed | Line 952 (unacknowledged `dead` with `line-monthly-quota-exhausted`, `failed`, and `queued`/`processing`/`retryable` kept at 200 days, status counts equal before and after), line 971 (ack 10 days kept, ack 100 days deleted with `audit_logs` row kept, two acks newest 10 days kept, unreadable ack time kept, time-only ack time kept, ack older than failure window handled), line 1003 (same-reservation open or unacknowledged failed job keeps the reservation's sent jobs; closed reservation deleted) | n/a (test) | See finding F2 |
| T010 | `src/retention-sweep.ts` | changed | Failure arm (lines 366-374): `status IN ('failed','dead') AND EXISTS(ack) AND NOT EXISTS(ack AND (datetime IS NULL OR NOT GLOB date OR >= cutoff))`; rule-wide `NOT EXISTS (... open_job ...)` (lines 375-390) with its own ack condition; `NOTIFICATION_ACKNOWLEDGEMENT_SQL` imported from `./admin/sync-recovery` and used at lines 368-369 | Import is used; `src/admin/sync-recovery.ts` does not import `retention-sweep` (no cycle) | Matches FR-002, FR-003, FR-005, FR-006 |
| T011 | `test/retention-sweep.test.ts` | changed | Line 1058 (501 jobs gives 500 then 1 next day), line 1072 (`deleted` keys end with `notification_jobs`; other counts equal with and without the rule), line 1039 (injected failure of the notification DELETE, orphaned lock already released) | n/a (test) | All pass |
| T012 | `test/retention-sweep.test.ts` line 1095 | changed | staging true, local true, production false, `{}` false | n/a (test) | Passes |
| T013 | `src/runtime-config.ts`, `src/index.ts`, `test/sentry-hookup-scheduled.test.ts` | changed | `isNotificationRetentionSweepEnabled` at `src/runtime-config.ts:77` (staging or local only, comment says why it is not an env var); `src/index.ts:1158-1161` passes `notificationRetention: isNotificationRetentionSweepEnabled(env)`; scheduled test asserts the argument for staging (true) and production (false) | Imported at `src/index.ts:43` and called at line 1160 | Wired through the real cron entry |
| T014 | `src/retention-sweep.ts` | changed | File header (lines 5-8) mentions the notification rule; the `CALENDAR_SYNC_JOB_RETENTION_DAYS` comment (lines 18-20) now says notification_jobs have their own rule; the rules-array comment (around line 228) now points to `sweepNotificationJobs`; the old "deliberately NOT swept here" wording for notification_jobs is gone (remaining "NOT swept" hits are about `reservation_change_requests`); the doc comment on `sweepNotificationJobs` states the 72-hour reminder offset cap assumption (lines 353-354) | n/a (comments) | Done |

## Findings

All were checked against the code by the verifier.

- F1 (record, cosmetic): T006 names the helper `seedNotificationJob`; the code has `seedJob` (nested in the `notification retention` describe, line 825). The behavior asked for exists. Not a real gap. Optional wording fix in `tasks.md`.
- F2 (test strength, minor): T009's "admin attention counts and per-status counts unchanged before and after" is checked with a hand-written `statusCounts()` query in the test (line 867), grouped by status only, not by calling the real admin queries in `src/admin/sync-status.ts` and not splitting out `line-monthly-quota-exhausted`. Because the same test also asserts that none of those rows are deleted (`deleted.notification_jobs` is 0 and every row still exists), the counts cannot change, so the claim holds in substance. Not a real gap for the `[X]` mark; a stronger check would call the real count functions.
- F3 (scope note): T004 lists `npm run cf:types && npm run typecheck && npm run knip && npm test && npm run cf:check`. This verifier ran typecheck, knip, the named migration tests and the relevant worker tests, but not the whole suite, `cf:types` or `cf:check`. The CI run on the PR is the evidence for those.
- F4 (not re-verified): the T014 note's mutation-check claims (89/91 days, removing the unreadable-time guards, and so on) were not re-run because the working tree must stay unchanged. The tests read as sensitive to those mutations (one hour either side of 90 days at lines 883-884, explicit unreadable-time cases at lines 923, 982 and 985).
- No dead code, stubs, or missing files found. No secret values, production counts or private details appear in this report.

## Machine-parseable verdicts

| T001 | ✅ VERIFIED | spec set and checklists present; branch descends from 4f630cb |
| T002 | ✅ VERIFIED | test/notification-logs-job-index.test.ts:10-45, passes |
| T003 | ✅ VERIFIED | migrations/0065_notification_logs_job_index.sql |
| T004 | ✅ VERIFIED | migration tests, typecheck, knip pass; cf:types/npm test/cf:check not re-run |
| T006 | ✅ VERIFIED | test/retention-sweep.test.ts:768 (helper named seedJob, see F1) |
| T007 | ✅ VERIFIED | test/retention-sweep.test.ts:886-950; test/notification-retention.worker.test.ts:19 |
| T008 | ✅ VERIFIED | src/retention-sweep.ts:64,356-396,469-471 |
| T009 | ✅ VERIFIED | test/retention-sweep.test.ts:952-1037 (see F2) |
| T010 | ✅ VERIFIED | src/retention-sweep.ts:363-390 |
| T011 | ✅ VERIFIED | test/retention-sweep.test.ts:1039-1093 |
| T012 | ✅ VERIFIED | test/retention-sweep.test.ts:1095-1100 |
| T013 | ✅ VERIFIED | src/runtime-config.ts:77; src/index.ts:1158-1161; test/sentry-hookup-scheduled.test.ts |
| T014 | ✅ VERIFIED | src/retention-sweep.ts header, lines 18-20, ~228, 353-354 |

## Walkthrough Log

No flagged items at verdict level, so no walkthrough prompts were needed. Findings F1 to F4 were each checked by the verifier and recorded above; none required demoting a task.
