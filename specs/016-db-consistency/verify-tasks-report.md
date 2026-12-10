# Verify Tasks Report: 016-db-consistency (US1: T006-T017)

- Date: 2026-12-10
- Scope: all (`git diff origin/main` plus working tree), tasks T006 T007 T008 T009 T010 T011 T012 T013 T014 T015 T016 T017
- Tasks verified: 12
- Advisory: run `/speckit-verify-tasks-run` in a separate session from `/speckit-implement`. This run judged the repository only; the `[X]` marks and evidence notes in tasks.md were not treated as proof.

## Execution evidence gathered this run

- `npx vitest run test/db-consistency-guards.test.ts test/google-calendar-import.test.ts test/notifications-daily-ops-summary.test.ts test/line-notifications-fifo-eligibility.test.ts test/google-calendar-sync.test.ts test/hot-path-indexes.test.ts test/hot-path-indexes.worker.test.ts test/admin-recurring-commit.test.ts`: exit 0, 7 files, 419 tests passed (the worker test file is not part of the default config; see next line).
- `npx vitest run -c vitest.worker.config.ts test/hot-path-indexes.worker.test.ts` (workerd): exit 0, 16 tests passed. The shared `hotPathPlans` list includes Q9, Q10 and Q11.
- Pre-change check: `origin/main` `src` copied to a scratch directory with the new tests. 7 tests fail there (the guards `src` scan, the 4 behaviour tests for T007/T008/T009/T010, and 2 recurring-commit boundary tests). The guards scan reports exactly 9 locations: recurring-commit.ts:315, calendar-sync.ts:345 and :572, import-sync.ts:332, notifications.ts:575, :641 and :812, daily-ops-summary.ts:104 and :116.
- Post-change: the same scan is clean. `git diff origin/main --name-only` has no `migrations/` entry.
- Not run: `npm run cf:types`, `typecheck`, `knip`, `cf:check` (T018 is out of scope).

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED | 11 |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 1 |
| WEAK / NOT_FOUND / SKIPPED | 0 |

## Flagged items

### T015 - PARTIAL (record)

The code is done and wired; the task text is stale. The task says to wrap the comparison as `julianday(updated_at) < julianday(?)`. The code is:

`AND (status = 'failed' OR (status = 'started' AND (julianday(updated_at) IS NULL OR julianday(updated_at) <= julianday(?))))`

The `<=` and the `IS NULL` branch are intentional, to match the app's own stale check (`Date.parse` NaN counts as stale; elapsed >= lease counts as expired). Two extra tests in `test/admin-recurring-commit.test.ts` cover them ("lease ends exactly at the stale-before instant" and "updated_at cannot be read"). Both fail on `origin/main` src.

| Layer | Result |
|---|---|
| 1 File exists | positive |
| 2 Diff | positive |
| 3 Symbols | positive (`julianday` wrap found) |
| 4 Wiring | not_applicable (SQL string inside a wired function) |
| 5 Semantic | positive for the intent. The wording `<` in the task and in research.md R5 does not match `<=` plus NULL. |

Suggested fix: update the T015 and R5 text to say `<=` and NULL-safe. No code change.

## Verified items

| Task | Verdict | Evidence |
|---|---|---|
| T006 | VERIFIED | Guards test classifies columns from the migrated schema (`schemaColumns`, `timestampColumns`). `isoWithLegacyDefault` holds exactly `rate_limit_events.occurred_at` and `google_calendar_import_jobs.next_run_at`. `calendar_sync_jobs.available_at` stays legacy (a test asserts it). `legacyWithoutDefault` holds the 4 named columns. `DEFAULT` counts as a write. Migrations after 0064 are scanned. A tripwire test covers the two promoted tables. `insertsMissingIsoColumns` tests use `google_calendar_import_jobs` INSERTs. The "all writers, triggers included" comment is present. Fails on exactly 9 `src` locations on old `src`. |
| T007 | VERIFIED (by execution) | Test "does not count an ISO last_seen_at written before sweep_start on the same UTC day" expects `d1SweepCount: 2`; fails on old `src`, passes now. |
| T008 | VERIFIED (by execution) | Test "counts dead jobs whose SQLite-format updated_at falls inside the 24h window" checks both `dead_notification_jobs_24h` and `dead_calendar_sync_jobs_24h` equal 1; fails on old `src`. |
| T009 | VERIFIED (by execution) | Test with `available_at = '2026-09-01 02:00:00'` expects `processed` 0 and no fetch; fails on old `src`. Branch A, branch B and the UPDATE are all wrapped in `src`. |
| T010 | VERIFIED (by execution) | Test "waits for a SQLite-format available_at later on the same UTC day" expects `processed` 0 and status still `queued`; fails on old `src`. The SELECT and UPDATE are both wrapped. |
| T011 | VERIFIED (by execution) | `test/helpers/hot-path-indexes.ts` adds Q10 (notification claim) and Q11 (calendar claim) with `(status=?)` and a `forbids` SCAN check. Q9 is wrapped; its `target_type` was corrected to `'notification_jobs'`, which matches `NOTIFICATION_ACKNOWLEDGEMENT_SQL` in `src/admin/sync-recovery.ts`. The `forbids` support is added in both `hot-path-indexes.test.ts` and the worker test. Passes on node:sqlite and workerd. |
| T012 | VERIFIED | `import-sync.ts:335` has `datetime(last_seen_at) >= datetime(?, 'unixepoch')`. |
| T013 | VERIFIED | `daily-ops-summary.ts` wraps both `updated_at >= ?` comparisons in `datetime(...)`. |
| T014 | VERIFIED | `notifications.ts` wraps all 3 places (BRANCH_A, BRANCH_B, `markJobProcessing` UPDATE) in `datetime(...) <= datetime(?)`. |
| T016 | VERIFIED | `calendar-sync.ts` wraps both the SELECT claim condition and the `markJobProcessing` UPDATE. |
| T017 | VERIFIED (by execution) | T006-T011 tests pass; the `src` scan is 9 before and 0 after; no `migrations/` in the diff; Q10 and Q11 run in the workerd test. |

## Unassessable items (SKIPPED)

None.

## Per-task verdict lines

| T006 | ✅ VERIFIED | schema-derived classification, DEFAULT-as-write, tripwire, 9 failures on old src |
| T007 | ✅ VERIFIED (by execution) | drift test, fails before and passes after |
| T008 | ✅ VERIFIED (by execution) | daily-ops test covers both job tables |
| T009 | ✅ VERIFIED (by execution) | FIFO future-available_at test |
| T010 | ✅ VERIFIED (by execution) | calendar-sync waits for later available_at |
| T011 | ✅ VERIFIED (by execution) | Q9 fixed, Q10 and Q11 added, node and workerd green |
| T012 | ✅ VERIFIED | datetime wrap in import-sync.ts |
| T013 | ✅ VERIFIED | two datetime wraps in daily-ops-summary.ts |
| T014 | ✅ VERIFIED | three datetime wraps in notifications.ts |
| T015 | 🔍 PARTIAL (record) | code uses `<=` plus NULL-safe, the task text says `<` |
| T016 | ✅ VERIFIED | two datetime wraps in calendar-sync.ts |
| T017 | ✅ VERIFIED (by execution) | scan 0 after, no migrations, workerd Q10 and Q11 green |

---

# T022-T027 (US2, menu guard)

Date: 2026-12-10. Scope: all (`git diff origin/main` plus the named files). Tasks: 6. Fresh session advisory: run `/speckit-verify-tasks-run` in a separate session from the implementer.

## Execution evidence gathered this run

All runs were done in a detached copy of HEAD (`git worktree add --detach`, since removed), not in the reviewed worktree.

- With `0066`: 9 unit test files (migration-reservation-primary-service, db-consistency-guards, migrations, migration-behavior, hot-path-indexes, admin-customer-chart, admin-operations, the two menu-change files) = 432 tests passed. `npx vitest run --config vitest.worker.config.ts` = 8 files, 56 tests passed.
- `npm run cf:types`, `npm run typecheck`, `npm run knip`, `npm run cf:check` (dry-run) all exit 0. `npm test:unit` = 210 files; the only failure was `design-tokens-parity`, which passed (33 tests) once the `admin-app/node_modules` symlink existed in the copy (a copy artifact). Unit total then 5658 tests, matching the tasks.md note.
- Without `0066` (file removed in the copy only): `test/migration-reservation-primary-service.test.ts` 3 failed / 4 passed (the 3 named in the T027 note; the rollback-SQL test passes). `test/db-integrity-triggers.worker.test.ts` 2 failed / 2 passed (batch, update).
- With `0066` but the four T024 fixture files reset to `origin/main`: 4 files, 11 tests failed.
- T023: adding `src/zz-unpaired.ts` with `UPDATE reservations SET service_id = ?` made the static test fail (`expected ['src/zz-unpaired.ts'] to deeply equal []`); removed afterwards.
- `git diff origin/main --stat`: only `migrations/0066_...sql`, `specs/016-db-consistency/tasks.md` and 7 test files. No `src/`, no other migration.

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED | 3 |
| VERIFIED (by execution) | 3 |
| PARTIAL / NOT_FOUND / WEAK | 0 |

No flagged items.

## Verdict lines

| Task | Verdict | Summary |
|---|---|---|
| T022 | ✅ VERIFIED (by execution) | 7 tests cover mismatch insert, 3 update shapes, batch rollback, legacy rows, order-of-writes, repair, rollback SQL; 3 fail without 0066 |
| T023 | ✅ VERIFIED (by execution) | static test at db-consistency-guards.test.ts walks `src`; fails on an injected unpaired writer; today's 3 writers pair |
| T024 | ✅ VERIFIED (by execution) | all 4 files reordered (diff checked, expectations unchanged); old fixtures + 0066 give exactly 4 files / 11 tests failing |
| T025 | ✅ VERIFIED (by execution) | worker test uses env.DB.batch, checks message, `classifyReservationWriteError` null, no reservation left; 2 of 4 fail without 0066 |
| T026 | ✅ VERIFIED | two AFTER triggers, `IF NOT EXISTS`, message matches, 4 required comments present, no BEGIN/COMMIT, no pattern over 50 bytes, no src change |
| T027 | ✅ VERIFIED (by execution) | the listed tests and cf:types, typecheck, knip, npm test, cf:check all pass in this run |

## Notes

- Layer 4: the triggers are schema objects fired by writes; the callers are the 3 src writers (public-submit, reservation-create, reservation-menu-change), all of which also write the list.
- T022 text says "fails 3 without 0066": confirmed exactly. T025 text says 2 of 3 in the note; the file has 4 tests, 2 fail, consistent.
- Not independently re-run: the CI-only checks outside the T027 command list. The T029 (private adoption) task is `[ ]` and out of scope.
