# verify-tasks report: specs/013-admin-menu-picker

- Date: 2026-12-07
- Scope: branch (HEAD 4c4e032 against origin/main 8292793, after the rebase that brought in spec 011 PR-B3; 20 files changed: 12 under `admin-app/src/`, the rest under `specs/013-admin-menu-picker/`)
- Tasks verified: 27 (T001-T026 and T035), all marked `[X]`. T027, T036 and T028-T034 are `[ ]` and out of scope.
- FRESH SESSION ADVISORY: run this in a session separate from the one that implemented the tasks. This run was done by a fresh verifier with no implementation context.
- Converge (run just before this report): no unbuilt work found against FR-001 to FR-015, SC-001 to SC-006, the plan and the contract; `tasks.md` left unchanged.

## Execution evidence gathered this run

The full suites (`npm run admin:test`, `npm run test:unit`, `npm run test:worker`, the CI list in T023) were deliberately not run. Only the test files the tasks name were run, against the current tree.

| Command | Result |
|---|---|
| `cd admin-app && npx vitest run src/lib/service-pricing.test.ts src/components/ui/select.test.tsx src/components/schedule/service-picker.test.tsx src/components/schedule/reservation-create-panel.test.tsx src/components/schedule/reservation-menu-dialog.test.tsx src/pages/reservations.test.tsx src/pages/schedule.test.tsx` | 7 files, 258 tests passed (service-pricing 47, select 2, service-picker 27, create-panel 70, menu-dialog 38, reservations 36, schedule 38) |
| `cd admin-app && npx vitest run src/pages/schedule-v2.test.tsx src/pages/schedule-v2-month.test.tsx src/pages/schedule-v2-search.test.tsx src/pages/schedule-reservation-change.test.tsx` | 4 files, 498 tests passed |
| `npx vitest run test/design-tokens-parity.test.ts` (repo root) | 1 file, 33 tests passed |
| `git diff --check origin/main...HEAD` | clean |

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED | 16 |
| VERIFIED (by execution) | 5 (T007, T012, T016, T019, T022) |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 1 (T003) |
| WEAK | 5 (T002, T023, T025, T026, T035) |
| NOT_FOUND | 0 |
| SKIPPED | 0 |

## Flagged items

### T003 - PARTIAL (record)

The task and its note: `service-pricing.test.ts` gets tests for `menuGroupOf`, `nameWithoutCategory`, `groupMenus` and `groupMenusByStore`. The note says "既存 31 件は成功。追加した 19 件".

| Layer | Result |
|---|---|
| 1 File existence | positive |
| 2 Git diff | positive (file changed) |
| 3 Content | positive (the four `describe` blocks exist, lines 238-287 and after) |
| 4 Dead code | positive (all four functions are used in `service-picker.tsx` and `reservations.tsx`) |
| 5 Semantic | positive for the work; the note's count is wrong |

Gap: the test file passes 47 tests now. 47 minus the 19 added is 28 existing, not 31 (`31 + 19 = 50`). T007's 49 (47 + 2 in `select.test.tsx`) matches the tree. The code is done; only the number "31" in the T003 note is stale. Fix the record (change 31 to 28).

### T002 - WEAK

The task is a record of a full run (`admin:test` 123 files 2,292 tests, `test:unit` 205 files 5,402 tests) on the rebased branch before changes. Past full runs cannot be checked from the tree, and this run did not repeat the full suites. The recorded counts are consistent with later notes (T023, 205 files 5,402 tests). CI runs the same check on the final head.

### T023 - WEAK

The task is a record of the whole CI list run (typecheck, knip, unit, worker, admin build, coverage, audits). It cannot be checked from the tree. Partial evidence this run: `test/design-tokens-parity.test.ts` 33 passed, `git diff --check` clean, and the admin test files named by the feature pass. The note's admin figure "124 ファイル・2,332 件" and T025's post-rebase "2,345 件" differ because the later note counts the extra tests added after rebase; this is not contradicted by anything in the tree. CI runs the full list on the final head.

### T025 - WEAK

The task is a record that `review-changes` was run. A review run leaves nothing in the tree. The two fixes the note names are visible in the code: (1) the collision check collapses inner spaces (`shown` in `renderNamedItems`, `service-picker.tsx`), with the test at `service-picker.test.tsx:323` ("前置きを除いた名前が中の空白だけ違うときも、衝突として両方の全名を表示する"); (2) the group heading carries `wrap-anywhere` (`service-picker.tsx`, no test pins the class). The "after the rebase" gate rerun in the second note is a past full run and is unverifiable here.

### T026 - WEAK

The task is a record that converge and verify-tasks were run and that the report is included in the PR. The report file exists in the tree (this file replaces the one from before the rebase). The note describes the earlier run ("26 件 … 23 VERIFIED、3 WEAK") and does not describe this one. The run itself cannot be checked from the tree. After this report is committed, the note can say that a re-run followed the rebase onto 8292793.

### T035 - WEAK

The task is a manual measurement (P1 to P3, SC-004, US4) taken in a browser on a disposable worktree, including a second measurement after the rebase. It cannot be re-measured from the tree. The code that the measurement depends on is present and matches the notes: `max-h-[60dvh]` frame when `grouped`, summary and notices outside the frame, the group heading with `text-muted-foreground`, the dialog change in `reservation-menu-dialog.tsx` (PR-B3 lines kept, `mensMenu: s.mensMenu` added), and the dialog test file passes (38 tests). The P3 margin of 0 recorded there stays an open risk for any later change to heading or row spacing.

## Verified items

| Task | Verdict | Evidence |
|---|---|---|
| T001 | VERIFIED | `service-picker.tsx` exists; `ServicePicker` is used only in `reservation-create-panel.tsx`, `reservation-menu-dialog.tsx` and tests (`git grep`); `Service` in `types/api.ts` has `mensMenu`; `SelectGroup` exists in `select.tsx`. The note names base `aaf86f0`; the branch is now on `8292793` (later notes cover that rebase). |
| T004 | VERIFIED | `select.test.tsx` exists, 2 tests pass; `SelectLabel` exported in `select.tsx`. The red reason cannot be re-checked. |
| T005 | VERIFIED | The four functions exist in `service-pricing.ts` and are wired from `service-picker.tsx` and `reservations.tsx`; the sync comment with `public/app.js` is present. |
| T006 | VERIFIED | `SelectLabel` defined and exported in `select.tsx`; used in `reservations.tsx`. |
| T007 (by execution) | VERIFIED (by execution) | `service-pricing.test.ts` 47 and `select.test.tsx` 2 pass this run (49, as noted). |
| T008 | VERIFIED | New grouped, collision, mens and single-group tests exist in `service-picker.test.tsx` (27 tests now, 14 at base) and pass. |
| T009 | VERIFIED | 2 new tests in `reservation-create-panel.test.tsx` (45 to 47); pass. |
| T010 | VERIFIED | `grouped`, `mensMenu` and the group rendering exist in `service-picker.tsx`; ungrouped output is the flat list with full names; the sr-only prefix and collision fallback are present. |
| T011 | VERIFIED | One-line `grouped` in `reservation-create-panel.tsx` (diff is 1 line). |
| T012 (by execution) | VERIFIED (by execution) | create-panel, service-picker and `schedule*.test.tsx` (6 files named by the glob that touch the panel) pass this run. |
| T013 | VERIFIED | Inactive-in-group test exists in `service-picker.test.tsx` (inactive items at lines 178 and 336); passes. |
| T014 | VERIFIED | 1 new test in `reservation-menu-dialog.test.tsx` (32 to 33); passes. |
| T015 | VERIFIED | `grouped` and `mensMenu: s.mensMenu` in `reservation-menu-dialog.tsx` (PR-B3 lines kept). |
| T016 (by execution) | VERIFIED (by execution) | `reservation-menu-dialog.test.tsx` 38 pass (the note's 37 predates the PR-B3 test brought in by the rebase). |
| T017 | VERIFIED | Frame-height and notice-position tests exist and pass. |
| T018 | VERIFIED | `grouped ? "max-h-[60dvh]" : "max-h-48"` with `overflow-y-auto`; the four `<p>` notices are unchanged and outside the frame. |
| T019 (by execution) | VERIFIED (by execution) | The three named files pass (27 + 70 + 38 = 135; the note's 133 predates the T025 additions). |
| T020 | VERIFIED | New store-group tests exist in `reservations.test.tsx` (28 to 32) with the `optgroup` mock at line 137; pass. |
| T021 | VERIFIED | `groupMenusByStore` and `SelectGroup`/`SelectLabel` in `reservations.tsx`, flat fallback for 1 store or `null`. |
| T022 (by execution) | VERIFIED (by execution) | `reservations.test.tsx` 36 pass, matching the note. |
| T024 | VERIFIED | `git diff --name-only origin/main` has no `src/`, `migrations/`, `public/`, `test/`, menu-list screen, or quality-config files (`vitest.config.ts`, `tsconfig*`, `knip`, `.github`, `.npmrc`, `.gitignore`); all 12 non-spec files sit in the admin components, lib and `reservations` page; `git diff --check` clean. |

## Unassessable items (SKIPPED)

None.

## Machine-parseable verdicts

| Task | Verdict | Summary |
|---|---|---|
| T001 | ✅ VERIFIED | base facts hold; `ServicePicker` used only by the panel and the dialog |
| T002 | ⚠️ WEAK | record of a past full run; not checkable from the tree |
| T003 | 🔍 PARTIAL (record) | code and tests present and passing; note says 31 existing tests, the tree has 28 |
| T004 | ✅ VERIFIED | `select.test.tsx` and `SelectLabel` present, 2 tests pass |
| T005 | ✅ VERIFIED | four functions present and wired |
| T006 | ✅ VERIFIED | `SelectLabel` exported and used |
| T007 | ✅ VERIFIED (by execution) | 47 + 2 tests pass |
| T008 | ✅ VERIFIED | new picker tests present and pass |
| T009 | ✅ VERIFIED | 2 new panel tests present and pass |
| T010 | ✅ VERIFIED | grouped rendering present, ungrouped output unchanged |
| T011 | ✅ VERIFIED | one-line `grouped` in the panel |
| T012 | ✅ VERIFIED (by execution) | named files pass this run |
| T013 | ✅ VERIFIED | inactive-in-group test present and passes |
| T014 | ✅ VERIFIED | dialog test present and passes |
| T015 | ✅ VERIFIED | `grouped` and `mensMenu` in the dialog, PR-B3 lines kept |
| T016 | ✅ VERIFIED (by execution) | dialog file 38 pass |
| T017 | ✅ VERIFIED | height and notice tests present and pass |
| T018 | ✅ VERIFIED | `max-h-[60dvh]` when grouped, notices outside the frame |
| T019 | ✅ VERIFIED (by execution) | three files pass |
| T020 | ✅ VERIFIED | store-group tests present and pass |
| T021 | ✅ VERIFIED | `groupMenusByStore` wiring with flat fallback |
| T022 | ✅ VERIFIED (by execution) | `reservations.test.tsx` 36 pass |
| T023 | ⚠️ WEAK | record of a past CI-list run; partial evidence only |
| T024 | ✅ VERIFIED | scope clean, no quality-config files touched |
| T025 | ⚠️ WEAK | review run is a record; both named fixes are present in code |
| T026 | ⚠️ WEAK | record of an earlier converge and verify run; the note describes the earlier run |
| T035 | ⚠️ WEAK | manual measurement; supporting code present and the dialog test passes |
