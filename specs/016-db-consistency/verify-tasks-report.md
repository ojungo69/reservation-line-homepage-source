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
| T011 | VERIFIED (by execution) | `test/helpers/hot-path-indexes.ts` adds Q10 (notification claim) and Q11 (calendar claim) with `(status=?)` and a `forbids` SCAN check. Q9 is wrapped; its `target_type` was corrected to `'notification_jobs'`, which matches `NOTIFICATION_ACKNOWLEDGEMENT_SQL` in `src/admin/sync-recovery.ts`. The `forbids` support is added in both `hot-path-indexes.test.ts` and the worker test. Passes on node:sqlite and workerd. Later, T051 (`0068`) changed Q10/Q11 to expect the expression index with `<expr><?`, and Q9 to expect any `idx_notification_jobs_status_*` index. |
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

# T032-T042 (US3, lock owners)

- Date: 2026-12-10
- Scope: all (diff `f049975..HEAD`, the two US3 commits `3c1fc55` and `6dbc0d0`, plus working tree), tasks T032 T033 T034 T035 T036 T037 T038 T039 T040 T041 T042
- Tasks verified: 11
- Advisory: run `/speckit-verify-tasks-run` in a separate session from `/speckit-implement`. This run judged the repository only; the `[X]` marks and the evidence notes in tasks.md were not treated as proof.

## Execution evidence gathered this run

- Node 24 (`v24.23.0`).
- `npx vitest run` on 20 files (the new `test/migration-lock-owner-integrity.test.ts`, the 16 fixture files of T035-T039, `test/migrations.test.ts`, `test/migration-behavior.test.ts`, `test/db-consistency-guards.test.ts`): exit 0, 20 files, 924 tests passed.
- `npx vitest run -c vitest.worker.config.ts test/db-integrity-triggers.worker.test.ts test/hot-path-indexes.worker.test.ts` (workerd D1): exit 0, 2 files, 26 tests passed.
- Static: `git diff --name-only f049975 HEAD` has no `src/` entry; the only `migrations/` entry is `0067_lock_owner_integrity.sql`.
- Not run (out of the allowed scope of this run): `npm run cf:types`, `typecheck`, `knip`, the whole `npm test`, `cf:check`; the pre-`0067` red runs recorded in the T042 note (needs removing the migration; no files may be changed).

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED | 10 |
| VERIFIED (by execution) | 0 |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 0 |
| WEAK | 1 |
| NOT_FOUND | 0 |
| SKIPPED | 0 |

## Flagged items

### T042 - WEAK
The task claims a chain: all public tests, US1 convention test, `migrations.test.ts`, `migration-behavior.test.ts`, `hot-path-indexes.worker.test.ts`, then `cf:types && typecheck && knip && npm test && cf:check`.

| Layer | Result | Evidence |
|---|---|---|
| 1 files | positive | the named test files exist |
| 2 diff | not_applicable | no new files named |
| 3 symbols | not_applicable | |
| 4 dead code | not_applicable | |
| 5 semantic | positive (interpretive) | Named subset passed in this run (see above). `test/db-consistency-guards.test.ts:683-686` scans every migration numbered above 64, so it covers `0067`. `src/` unchanged and `migrations/` only `0067` (git diff). The full chain (`cf:types`, `typecheck`, `knip`, whole `npm test`, `cf:check`) and the "211 files, 5670 tests" counts were not re-run here. |

Interpretive: the work looks complete; the only gap is that the full-suite claim cannot be confirmed within this run's limits. Not a code gap.

### T032 - VERIFIED, with a note
The task is a measurement (5 triggers applied to a scratch copy, count failing files). Nothing in the tree records it except the tasks.md note. What the repo does corroborate: the 16 files the task lists are exactly the 16 fixture files changed by T035-T039 (all 16 are in `git diff f049975..HEAD --stat`). The "49 tests, 1 more than design" figure is not reproducible without re-running on a scratch copy. Not flagged as a defect.

## Verified items

| Task | Verdict | Evidence |
|---|---|---|
| T032 | VERIFIED | The 16 listed files all exist and all changed in the US3 diff; measurement itself is history only (note above). |
| T033 | VERIFIED | `test/migration-lock-owner-integrity.test.ts` (182 lines) covers: 5 rejection cases incl. admin_hold and a reservation lock naming a block (:70-80); `classifyReservationWriteError` null (:79); immutability and other columns writable (:90-100); delete refused until both lock tables release, plus slot-lock-only case (:102-123); `external_blocks` delete not guarded (:125-128); rollback via 5 `DROP TRIGGER IF EXISTS` string (:19-20, :130-144); pre-0067 data kept, schema +5, `foreign_key_check` empty, `integrity_check` ok, only new orphan inserts refused (:147-174); existing `slot_unavailable` / `customer_time_conflict` classification (:82-88). Passes now. |
| T034 | VERIFIED | `test/helpers/lock-owner.ts:5` `seedLockOwnerReservation` (and `:26` `seedLockOwnerBlock`), idempotent; imported by the T033 test (`:6`) and the fixture files (grep counts 2-11 per file). |
| T035 | VERIFIED | `admin-available-slots`, `admin-create-reservation`, `admin-reschedule-preview`, `admin-reschedule-commit` all changed in the diff and reference the helper; all pass with the `0067` triggers present. |
| T036 | VERIFIED | `admin-reservation-menu-change-preview` and `-commit` changed, reference the helper, pass. |
| T037 | VERIFIED | `admin-external-blocks`, `admin-customer-delete`, `all-day-linked-cancellation` changed, reference the helper, pass. |
| T038 | VERIFIED | `google-calendar-import`, `google-import-resume-checkpoint`, `public-availability-google-live` use the helper; `google-calendar-sync-owner-serialization` (no helper) releases both lock tables before the reservation delete (+3 lines, comment cites 0067). All pass. |
| T039 | VERIFIED | `reservation-submit`, `app` changed and pass. `test/retention-sweep.test.ts` adds `dropLockOwnerInsertGuards` dropping exactly `trg_slot_locks_owner_insert` and `trg_customer_time_locks_owner_insert`, called in two places (including `other`). Passes. |
| T040 | VERIFIED | `test/db-integrity-triggers.worker.test.ts:101-189`: orphan `slot_locks` / `customer_time_locks` inside `env.DB.batch` fail and leave no reservation (:128-137); owner update refused for both tables (:146-162); delete with locks refused then allowed after release (:164-179); `classifyReservationWriteError` null (:135, :159, :172); conflict classification kept (:181-188). Runs in workerd D1, 26 tests pass. |
| T041 | VERIFIED | `migrations/0067_lock_owner_integrity.sql`: the 5 named triggers (:12, :24, :31, :38, :48); header states no existing-row check, PF1 must be 0, messages avoid the classification words, admin_hold always refused (no owner table branch matches it), reason for no `external_blocks` delete guard (:45-47). No `COMMIT`, `LIKE` or `GLOB`; `BEGIN` only as trigger-body keyword. `src/` untouched. T033 and T040 pass. |

## Unassessable items (SKIPPED)

None.

## Machine-parseable verdicts

| Task | Verdict | Summary |
|---|---|---|
| T032 | ✅ VERIFIED | 16 listed files exist and changed; measurement history-only |
| T033 | ✅ VERIFIED | migration test complete and green |
| T034 | ✅ VERIFIED | helper exists and is used |
| T035 | ✅ VERIFIED | 4 fixture files fixed, pass |
| T036 | ✅ VERIFIED | 2 fixture files fixed, pass |
| T037 | ✅ VERIFIED | 3 fixture files fixed, pass |
| T038 | ✅ VERIFIED | 4 fixture files fixed, pass |
| T039 | ✅ VERIFIED | 2 fixture files and retention-sweep drop of 2 guards, pass |
| T040 | ✅ VERIFIED | workerd D1 lock cases present, pass |
| T041 | ✅ VERIFIED | 5 triggers and header requirements present |
| T042 | ⚠️ WEAK | named subset passed here; full chain (cf:types/typecheck/knip/npm test/cf:check) not re-run |

## Walkthrough Log

Skipped: no one could answer. T042 (WEAK) recorded as a finding only; no disposition taken. No file other than this report was changed, tasks.md untouched, nothing committed.

## Addendum (after this run)

- `test/lock-owner-writers.worker.test.ts` was added under T040 after this verification ran, so the verdicts above do not cover it. It runs the real lock writers on workerd D1 with 0067: the public booking, its approval, and the Google import of a new block and of an existing block. It also checks that D1 refuses a slot lock whose external block is missing. Its own run passed, 4 tests (each dependent pair is one test).
- The full chain was then re-run on the branch, which addresses the T042 WEAK verdict. `cf:types` (no change), `typecheck`, `knip` and `cf:check` passed. After the review fixes, which added one unit test and merged the dependent worker tests, unit was 211 files and 5676 tests, worker was 9 files and 66 tests, and `knip` passed again.

---

# T050 final check (2026-12-11)

- Date: 2026-12-11
- Scope: `all`, against a tree that is public `main` (`150dd41`) plus the open branches for T051 (migration `0068`), T052 (convention tests) and the task records. The verifier had no implementation context and did not treat the `[X]` marks or the notes in tasks.md as proof.
- Tasks verified: all 48 `[X]` tasks (T001-T020, T022-T047, T051, T052). T021, T048-T050 and T053 are `[ ]` and were not verified (private process steps, expected to stay open).
- Hooks: `.specify/extensions.yml` registers an optional `verify-tasks` hook only; nothing mandatory to run.

## Execution evidence gathered this run

- `npx vitest run` (node pool, whole repo): 211 files, 210 passed, 1 failed to load; 5731 tests, all passed. The one file is `test/design-tokens-parity.test.ts`, which stops at load because `admin-app/node_modules/tailwindcss/theme.css` is not installed in this scratch tree. It is an environment gap, not a spec 016 test.
- `npx vitest run -c vitest.worker.config.ts` on `test/db-integrity-triggers.worker.test.ts`, `test/lock-owner-writers.worker.test.ts`, `test/hot-path-indexes.worker.test.ts` (workerd D1) plus `test/migrations-store-integrity.test.ts`: 3 worker files, 33 tests, exit 0.
- Not run: `cf:types`, `typecheck`, `knip`, `cf:check` (the scratch tree has no generated worker types, so `tsc` fails on missing `cloudflare:workers` and `D1Database`; that is environment, not a finding), and the rest of the worker suite. The earlier addendum records that chain as passed on the branch.

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED (code, tests and wiring found) | 37 |
| WEAK (record only; the evidence lives in the private repo) | 11 |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 0 |
| NOT_FOUND | 0 |

No phantom completion found. The earlier flags are closed: T015's task text now matches the code (`julianday(updated_at) IS NULL OR julianday(updated_at) <= julianday(?)`), and T042's full-suite claim is now backed by an execution (above) plus the earlier addendum.

## What was checked in the tree

- US1 (T006-T017): the nine `src` comparisons are wrapped: `import-sync.ts` 1, `daily-ops-summary.ts` 2, `line/notifications.ts` 3 (two claim branches and the claim UPDATE), `google/calendar-sync.ts` 2, `admin/recurring-commit.ts` 1. No bare `available_at <= ?`, `updated_at >= ?` or `last_seen_at >= ?` is left in `src`. The new tests for T007-T010 exist (the `2026-09-01 02:00:00` and `2026-05-09 23:40:00` cases are present) and pass. The convention scan in `test/db-consistency-guards.test.ts` runs and passes. The US1 merge commit touches `src` and tests only, no `migrations/`.
- US2 (T022-T027): `migrations/0066_reservation_primary_service_guard.sql` holds the two triggers that raise `reservation_primary_service_mismatch`, added by the US2 merge commit as the only migration. `test/migration-reservation-primary-service.test.ts`, the static test in the guards file, the reordered fixtures (`admin-customer-chart`, `admin-operations`, `admin-reservation-menu-change-preview`, `-recovery`) and the workerd test `db-integrity-triggers.worker.test.ts` exist and pass.
- US3 (T032-T042): `migrations/0067_lock_owner_integrity.sql` holds exactly the five triggers (two insert checks raising `lock_owner_missing`, two immutability checks raising `lock_owner_immutable`, and `trg_reservations_delete_requires_released_locks`). `test/migration-lock-owner-integrity.test.ts`, `test/helpers/lock-owner.ts` (used by 16 test files), and the lock cases in the workerd test exist and pass. `test/retention-sweep.test.ts` drops the two insert triggers in `beforeEach`, as T039 says. `test/google-calendar-sync-owner-serialization.test.ts` has no helper call but was touched by the US3 merge commit and passes with `0067` applied.
- T051: `migrations/0068_claim_queue_dispatch_expression_index.sql` creates `idx_notification_jobs_status_available_dt` and `idx_calendar_sync_jobs_status_available_dt` on `(status, datetime(available_at))`. `test/helpers/hot-path-indexes.ts` expects `<expr><?` for Q10 and Q11, and both the node and the workerd hot-path tests run `ANALYZE` first. Nothing in `src`, `scripts` or `.github` runs `ANALYZE` or `PRAGMA optimize`.
- T052: the guards test resolves quoted column names (`"x"`, backticks, `[x]`, quoted qualifiers, quoted keyword aliases) and has `DEFAULT_ONLY_LEGACY` for `notification_jobs.created_at` and `google_calendar_import_jobs.created_at`, with a scan of `src` and migrations. It passes.
- Public records: T001-T003, T018, T028, T044 point at merge commits that exist (#152, #154, #155, #160) and at report sections for US1 (T006-T017), US2 (T022-T027) and US3 (T032-T042) in this file, as T018, T028 and T044 require.

## Flagged items (WEAK: record only)

These are process steps of the private repo. The public tree holds only the dated note in tasks.md, so no file, test or code can be checked from here. They are not failures; the evidence is in the private repo's PRs and ADR 0005.

| Task | What is missing from the public tree |
|---|---|
| T004 | The private ADR (0005, 0003 edit) cannot be read here. |
| T005 | PF1-PF9 results are kept private on purpose; only the note exists. |
| T019 | The private overlay tests and the importer run are not visible. |
| T020 | The pre-promotion PF5-PF8 read is private. |
| T029 | The byte-identical overlay copy of `0066` and the lock entry are private. |
| T030 | The staging deploy and the trigger read are private. The note substitutes (a) and (b) for the walkthrough steps 1 and 6, which the note says the owner approved. |
| T031 | The production promotion and the post-promotion read are private. |
| T043 | The scratch run of the private suite is private. |
| T045 | The ops-monitor change (`orphaned_block_lock`) lives in the private repo. |
| T046 | The adoption PR and the lock entry for `0067` are private. |
| T047 | The staging deploy, the five-trigger read and the staging walkthrough are private. |

## Notes (not verdict changes)

- T001, T006-T010, T012-T016, T022-T026, T032-T041 carry no dated note; their evidence is the code and tests above, which exist and pass.
- T038: `google-calendar-sync-owner-serialization.test.ts` needed no helper (it creates reservations through real code), so "same fix" is satisfied by passing under `0067`, not by a helper call.

## Machine-parseable verdicts

| Task | Verdict | Summary |
|---|---|---|
| T001-T003 | ✅ VERIFIED | spec files exist; #152 merge commit exists |
| T004, T005 | ⚠️ WEAK | private record only |
| T006-T017 | ✅ VERIFIED (by execution) | 9 wraps present, tests present and passing, no migration in the US1 commit |
| T018 | ✅ VERIFIED | #154 exists; US1 report section present |
| T019, T020 | ⚠️ WEAK | private record only |
| T022-T027 | ✅ VERIFIED (by execution) | `0066`, tests, fixtures present and passing |
| T028 | ✅ VERIFIED | #155 touches `0066` only; US2 report section present |
| T029-T031 | ⚠️ WEAK | private record only |
| T032-T042 | ✅ VERIFIED (by execution) | `0067`, helper, fixtures, workerd tests present and passing |
| T043 | ⚠️ WEAK | private record only |
| T044 | ✅ VERIFIED | #160 touches `0067` only; US3 report section present (PF1 read is private) |
| T045-T047 | ⚠️ WEAK | private record only |
| T051 | ✅ VERIFIED (by execution) | `0068` indexes, Q10/Q11 expectations, `ANALYZE` plan tests pass |
| T052 | ✅ VERIFIED (by execution) | quoted-name and default-only checks present and pass |

## Walkthrough Log

No non-WEAK flagged items, so no prompts. The 11 WEAK items are process steps whose proof is private; none was demoted or edited. tasks.md untouched.
