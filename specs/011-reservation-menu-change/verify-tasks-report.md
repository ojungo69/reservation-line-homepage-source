# speckit-verify-tasks report: spec 011, all done tasks (T064)

- Verified tree: public main `88800ac`, with the record edits of the follow-up records PR not yet committed.
- Date: 2026-12-07 (JST).
- Scope: `all`. 122 tasks marked `[X]`.
- Method: T064. 13 fresh agents with no implementation context each ran `/speckit-verify-tasks <about 10 task IDs> --scope all` read-only with no test suites run (CI on 88800ac and the local gates ran green). Every PARTIAL, PARTIAL_RECORD or NOT_FOUND was rechecked by another fresh agent that tried to refute it.
- Known limit: notes may cite commits a rebase removed, so "red before" claims were judged from the code and tests as they are now.
- Converge (T063): no actionable gaps (`gapsFound: false`, no appended tasks, `tasks.md` unchanged by converge). It checked FR-001..FR-021, SC-001..SC-006, the plan touch-points and T001..T073 against public main 88800ac. SC-001 (manual 1-minute timing) and the private-side items are covered by the open T055/T061/T062/T065, so they were not counted as gaps. It did not run the optional `after_converge` hook (`speckit.verify-tasks.run`); this report is that run (T064).

## Scorecard

First verdicts of the 13 agents:

| Verdict | Count |
|---|---|
| VERIFIED | 105 |
| PARTIAL | 0 |
| PARTIAL (record) | 5 |
| WEAK | 12 |
| NOT_FOUND | 0 |
| SKIPPED | 0 |

Recheck: 5 flagged, 1 confirmed as a gap (T026, record only), 4 refuted.

No task is phantom. No code or test change is needed. The one confirmed gap is a stale line in `tasks.md`.

## Flagged tasks and rechecks

| Task | First verdict | Recheck | What the recheck found | Done |
|---|---|---|---|---|
| T012 | PARTIAL (record) | refuted | The work exists: `src/runtime-config.ts:56-58`, both `/me` responses (`src/routes/admin-api.ts:295`, `:323`), preview and commit entries (`:3466`, `:3491`), and the switch test pins both return paths. The words "(staging と local だけ)" in the 2026-12-06 note were true then; PR-C (T058) later added production and is recorded there. | No change needed. |
| T025 | PARTIAL (record) | refuted | Every listed claim has a test in `use-reservation-menu-change.test.tsx`. "pending_approval と confirmed だけ true" and "26 件" were true on 2026-12-06 (bf910a1). PR-B2 added `checked_in` as T115, which names this test file and row; the later blocks carry their own task labels. History, not a wrong record. | No change needed. |
| T026 | PARTIAL (record) | gap | Code is correct. `tasks.md` line 120 says checked-in arrives as `confirmed` and the comment should say so. The tree says the opposite: the comment at `use-reservation-menu-change.ts:92` says the admin API exposes check-in separately, and `:93-95` accepts `checked_in` (derived in `src/admin/operations.ts:632-633`). T115 (PR-B2) changed both and T026 has no forward note (T011 and T027 have one). "同じ形" and the rest of the note still match the tree. Record only; the code and tests need nothing. | yes: forward note under T026 in the same records PR (T012 and T025 got the same kind of note) |
| T084 | PARTIAL (record) | refuted | All three items exist with tests (panel effect `:472-482`, test `:1493`; held-Enter test `:1514`; no nested ternary at hook `:301-303`). The note's `onKeyDown={calendarReschedule && ignoreHeldEnter}` was the T084 commit (d45cd60); T086 (e230d8f) made it unconditional and its note at `tasks.md:415` records that. | No change needed. |
| T091 | PARTIAL (record) | refuted | All three parts present. `counts()` was the right name when written (b1e7c13); PR-B3 replaced it with full-row `domainState()` and `tasks.md:500-501` (T123 (2)) records that. The comment at switch test `:110` explains why full rows replaced counts. | No change needed. |

Suggested fix for T026 (record only): keep lines 120 and 121 as written and insert after line 121 a sub-note, in the style of T011 (`tasks.md:75`): PR-B2 (T115) made the admin API's `checked_in` pass (`src/admin/operations.ts`, `src/admin/reservations.ts`) and fixed the comment; the text of this task stays as the PR-B rule.

## WEAK tasks

WEAK means the only evidence is a dated manual record that cannot be re-checked from the tree. No contradiction was found for any of them.

- T001: baseline run on 7f63b7f; the commit and scripts exist, but the test and typecheck runs are not re-runnable from the tree.
- T005: dated notes of two manual verify-tasks runs; the "drop the typeof condition and it fails" check is manual and the cited SHAs are squashed away. The BLOB `request_hash` check itself is in the migration.
- T006: PR-A merge (8660f71) is on main with the listed files; CI, Sonar, CodeRabbit and review steps are manual records.
- T007: the adoption of 0062 lives in the private repo (11c5939, #823); THRESHOLD, guard-test and SPEC.md edits cannot be read from the public tree.
- T008: private-repo CI, Sonar and review record; only the private commit 11c5939 corroborates it.
- T009: promotion run record (run 47641297597); no deploy evidence in the tree, 0062 itself is present.
- T029: the keyboard tests exist (`reservation-menu-dialog.test.tsx:415-480`); the reduced-motion, contrast and dark-mode checks are manual records deferred to T055.
- T050: dated manual run (counts, typecheck, knip, build) and the scene-to-test map; spot-checked tests exist, runs not repeated by instruction.
- T054: SPEC.md 13.2, CLAUDE.md Active feature and private adoption PR #827 live in the private repo; nothing in the public tree backs the record.
- T055: manual staging walk, local-build checks and measurements; no file, test or screenshot in the tree. The record is honest about what was not checked by hand.
- T056: promotion run record in the private repo; no code or test evidence.
- T059: record of a manual verify-tasks run (T057/T058 VERIFIED, 28 switch tests); no report artifact. The agent's own read confirms T057 and T058.

## Per-task results

| Task | Verdict | Evidence |
|---|---|---|
| T001 | WEAK | Dated baseline run on 7f63b7f; commit and scripts exist, runs not re-runnable. |
| T002 | VERIFIED | All 9 spec docs landed in 8660f71 and are still tracked; note's 0a9c2a6 is squashed away. |
| T003 | VERIFIED | `test/migration-reservation-menu-change-operations.test.ts` has 15 tests matching the 0062 constraints. |
| T004 | VERIFIED | `migrations/0062_...sql` has every column, CHECK, UNIQUE, index and trigger; no kind column. |
| T005 | WEAK | Dated notes of two manual runs; BLOB hash CHECK and test at line 79 visible, SHAs squashed. |
| T006 | WEAK | 8660f71 contains exactly the listed files; CI and review steps are manual. |
| T007 | WEAK | Private-repo changes; only the private commit 11c5939 corroborates. |
| T008 | WEAK | Private-repo CI and review record; only commit 11c5939 matches. |
| T009 | WEAK | Promotion run record; 0062 present and adopted, no deploy evidence in tree. |
| T010 | VERIFIED | `errorText` at `src/logging.ts:558`, used in menu-change; f2a5bad is an ancestor of b1e7c13. |
| T011 | VERIFIED | Switch test (285 lines) covers off/on paths; production now expects true per the PR-C note. |
| T012 | PARTIAL (record), refuted | `isReservationMenuChangeEnabled` wired in `/me`, preview and commit; stale wording is dated history. |
| T013 | VERIFIED | Request test: 24 tests, no DB, covers shapes, limits and mode. |
| T014 | VERIFIED | Parsers at `reservation-menu-change.ts:49-80`, called from `admin-api.ts`. |
| T015 | VERIFIED | Five reschedule parts exported and used; `buildLockRewriteStatements` requires `applied`. |
| T016 | VERIFIED | Sentry path-normalize test and both templates in `sentry-path-templates.ts:63-64`. |
| T017 | VERIFIED | Preview test: 38 tests covering minutes, lock plan, status, fingerprint, scoping, 429. |
| T018 | VERIFIED | Commit test: 23 tests covering row writes, job key, audit, operation row, no PII, 12-menu batch size. |
| T019 | VERIFIED | `previewAdminReservationMenuChange` at `:270`, called from `admin-api.ts:3461`. |
| T020 | VERIFIED | `commitAdminReservationMenuChange` at `:639` with one batch and queue kick only when not replayed. |
| T021 | VERIFIED | Preview and commit routes, authz matrix rows 74-75, 429 test, matrix-sync test. |
| T022 | VERIFIED | `menuChange` flag in auth context and provider; `it.each` over six inputs. |
| T023 | VERIFIED | Service-picker tests (14) with `idPrefix`, ids and inactive mark. |
| T024 | VERIFIED | `ServicePicker` exported and used by the create panel. |
| T025 | PARTIAL (record), refuted | Tests cover every claim; "only pending and confirmed" and "26 tests" are dated, superseded by T115. |
| T026 | PARTIAL (record), gap | Code correct; `tasks.md:120` still says checked-in arrives as `confirmed`; no forward note to T115. |
| T027 | VERIFIED | Dialog tests cover modal, menu list, totals, confirmation table, Google row, Escape and Cancel. |
| T028 | VERIFIED | Dialog built on `PendingDialog`; dead `returnFocusRef` is gone from `pending-dialog.tsx`. |
| T029 | WEAK | Keyboard tests exist; display-setting checks are manual (see T055). |
| T030 | VERIFIED | Optional `menuChange` prop on the detail panel; entry and dialog tests at `:1019-1145`. |
| T031 | VERIFIED | Four pages and customer panel use `usePageReservationMenuChange` with tests. |
| T032 | VERIFIED | Audit label in `audit-format.ts:40`, tested at `:142-145`. |
| T033 | VERIFIED | Preview refusal tests (23) for slots, conflicts, hours, closures, statuses, menus. |
| T034 | VERIFIED | Commit refusal tests for version, stale preview, between-checks rollback, closures. |
| T035 | VERIFIED | Hours and conflict checks only when `lockPlan === 'rewrite'`, in preview and the UPDATE. |
| T036 | VERIFIED | Catalog guard statement in the batch, mapped to `service_not_available`. |
| T037 | VERIFIED | Dialog tests for each refusal reason with `role=alert` and nothing else written. |
| T038 | VERIFIED | Recovery test covers replay, idempotency conflicts, in-progress, check, write failure. |
| T039 | VERIFIED | Recovery tests for actor or store lost before and between claim and batch. |
| T040 | VERIFIED | Switch test covers rows replayed or refused with the switch off. |
| T041 | VERIFIED | `resolveOperation`, `checkOperation`, `finishUnappliedCommit` and related paths present with tests. |
| T042 | VERIFIED | Route parses `?mode=check` and passes `check` to the commit function. |
| T043 | VERIFIED | Hook tests for unknown outcome: key kept, check, 24h drop, scope drop. |
| T044 | VERIFIED | Panel exclusion tests (`:1149-1353`) for blocked actions during menu change. |
| T045 | VERIFIED | Hook `check()`, 24h window and panel guards present; cited line numbers have drifted. |
| T046 | VERIFIED | Reminder dispatch and notification tests incl. EXPLAIN QUERY PLAN and SQL/JS parity. |
| T047 | VERIFIED | Five tests on what Google, detail, karte and my-reservations show after a change. |
| T048 | VERIFIED | `raisedOnlyByMenuChangesSql` in dispatcher and `line/notifications.ts`, SQL and JS twin. |
| T049 | VERIFIED | Authz matrix updated (`/me`, rows 74-75, write-time recheck); production wording is PR-C. |
| T050 | WEAK | Dated manual run; spot-checked named tests exist; counts not re-run. |
| T051 | VERIFIED | Converge decisions in contracts and research D15/D16; T066-T073 exist as noted. |
| T052 | VERIFIED | PB report tracked (127 lines) with the listed tasks; T028 fix is in the tree. |
| T053 | VERIFIED | Merge commits b1e7c13, aaf86f0, 8292793 on public main with the named files. |
| T054 | WEAK | Private-repo work; nothing in the public tree backs the record. |
| T055 | WEAK | Manual staging walk and measurements; no artifact in the tree. |
| T056 | WEAK | Private promotion run record; no code evidence. |
| T057 | VERIFIED | Switch test expects production true with a new `in production` describe; commit 88800ac. |
| T058 | VERIFIED | `runtime-config.ts:54-58` includes production, wired in `/me`, preview and commit; docs updated. |
| T059 | WEAK | Record of a manual run; own read confirms T057 and T058. |
| T060 | VERIFIED | Commit 88800ac (#134) touches exactly the named files plus doc follow-ups. |
| T066 | VERIFIED | Panel passes current version to preview; version_conflict test checks `expectedVersion` 2. |
| T067 | VERIFIED | `operation_not_applied` message, `ENDS_DIALOG` and key drop, with hook and panel tests. |
| T068 | VERIFIED | Five messages in `MENU_MESSAGES`, asserted in the dialog test. |
| T069 | VERIFIED | Recovery test `:486-527` for a block arriving after the claim. |
| T070 | VERIFIED | Recovery tests `:872-960` for owner, staff and check-insert paths. |
| T071 | VERIFIED | Replay test for a missed lookup and 409 `no_change` with nothing written. |
| T072 | VERIFIED | Panel tests for kept-open and closing refusals. |
| T073 | VERIFIED | Fake-timer test at 24h minus 1 ms and exactly 24h. |
| T074 | VERIFIED | `refuse()` re-reads the row first; replay test `:620-643`. |
| T075 | VERIFIED | `readMenuChangeSuccess` reads everything in one batch; test `:714-731`. |
| T076 | VERIFIED | Uses `MAX_SERVICE_SELECTIONS`; no literal 12 left. |
| T077 | VERIFIED | Notice carries `reservationId`; panel tests at `:1230` and `:1249`. |
| T078 | VERIFIED | Dialog filters chosen ids against the current list; test present. |
| T079 | VERIFIED | Dialog keyed by id and version; two tests for rebuilt choice and kept refusal. |
| T080 | VERIFIED | `className` prop on `PendingDialog`; scroll test present. |
| T081 | VERIFIED | Unused menus cannot be re-added; picker and dialog both refuse. |
| T082 | VERIFIED | Opener focus restored through the panel effect; tests at `:1696-1714`. |
| T083 | VERIFIED | Late check cannot drop a newer save (`holds()` identity); test present. |
| T084 | PARTIAL (record), refuted | All three items present; button handler wording superseded by T086, recorded at `tasks.md:415`. |
| T085 | VERIFIED | `useLayoutEffect` cancels on switch-off; three tests. |
| T086 | VERIFIED | `menuChangeUnavailable` logic and entry button; `it.each` tests at `:1721`. |
| T087 | VERIFIED | Feedback gated by `mine`; tests for pending and failed reads. |
| T088 | VERIFIED | `dismiss()` clears only idle notices; hook and panel tests. |
| T089 | VERIFIED | Other-booking hint text and `reservationId` exposure with tests. |
| T090 | VERIFIED | Dialog shows load error or loading text and disables 確認 until loaded. |
| T091 | PARTIAL (record), refuted | All three parts present; `counts()` replaced by `domainState()` and recorded in T123. |
| T092 | VERIFIED | Refetch alert for `menuChange`-only case; tests `:1766`, `:1781`. |
| T093 | VERIFIED | Always-rendered hint with `role=status`; test at `:1835`. |
| T094 | VERIFIED | `refuse()` settles via the row before `preview_stale`; recovery tests `:671`, `:696`. |
| T095 | VERIFIED | Replay read includes actor authorization and returns `forbidden`; tests `:822-845`. |
| T096 | VERIFIED | One-batch `validateMenuChange` with `version_conflict`; test at preview `:341`. |
| T097 | VERIFIED | `expectClaimUntouched` used in five refusal cases. |
| T098 | VERIFIED | `system_admin` fingerprint asserted before comparison. |
| T099 | VERIFIED | schedule-v2 `menuBusy` blocks palette and direct editing; `it.each` test. |
| T100 | VERIFIED | `heldKeys` OR-ed into commit-session hold; tests incl. unmount. |
| T101 | VERIFIED | Persistent `role=status` announcement region; tests at `:1568-1596`. |
| T102 | VERIFIED | Test awaits the confirm button before pressing. |
| T103 | VERIFIED | Contract lists stopping failures consistent with `stopsEntry` and hook tests. |
| T104 | VERIFIED | Quickstart step 3b updated and cites the my-reservations test. |
| T105 | VERIFIED | Two new recovery tests for the unchanged-version resend. |
| T106 | VERIFIED | `focusSheetOpen` separate from `sheetOpen`; test at `:808`. |
| T107 | VERIFIED | `menuHeld` includes busy and notice for the open detail; `it.each` test. |
| T108 | VERIFIED | `menuHeld` includes previewing and confirming; test at `:793`. |
| T109 | VERIFIED | Single `refuse()` for every validate failure; `it.each` over four reasons. |
| T110 | VERIFIED | Held-id reasons in approvals card, reservations, schedule pages; tests present. |
| T111 | VERIFIED | `MenuChangeFeedback` shown when the read fails; tests `:1420`, `:1436`. |
| T112 | VERIFIED | `findByRole` waits in three tests; the repeat-run claim is manual. |
| T113 | VERIFIED | Contract and spec wording updated (`:114`, `:121`, `:123`, `:146`; FR-006). |
| T114 | VERIFIED | Provider wraps `AppRoutes` and is used by four pages; tests wrapped. |
| T115 | VERIFIED | `canChangeReservationMenu` accepts `checked_in`; tests at hook `:106` and panel `:1052`. |
| T116 | VERIFIED | Reject dialog blocked and explained when held; tests `:139-152`. |
| T117 | VERIFIED | Staging case sends a valid body (409 `no_change`); commit test counts all 19 lock rows. |
| T118 | VERIFIED | Authz matrix, contract, plan, research, spec, quickstart and ADR 0001 addendum agree. |
| T119 | VERIFIED | Module-scope held id read before each bulk send; tests `:174-227`. |
| T120 | VERIFIED | Dialog refetches when an attached menu is missing and disables 確認; test `:277-292`. |
| T121 | VERIFIED | `rebookBlocked` disables 次回予約; tests in panel and schedule-v2. |
| T122 | VERIFIED | `closeUnsentMenu` cancels and closes the dialog; four tests. |
| T123 | VERIFIED | Lock-expiry counts and `domainState()` snapshots; 20 s timeouts in the schedule test. |
| T124 | VERIFIED | Contract, ADR, plan and research carry the sleep caveat and outside-entry rules. |
| T125 | VERIFIED | Five review points present; item (3) has code but no dedicated test. |
| T126 | VERIFIED | Card-local hold copy removed; bulk send reads the app-wide key; tests at `:174`, `:190`. |
| T127 | VERIFIED | `whitespace-nowrap` on headers and row headers; test at dialog `:374`. |
