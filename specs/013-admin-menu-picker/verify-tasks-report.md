# verify-tasks report: specs/013-admin-menu-picker

- Date: 2026-12-07
- Scope: branch (HEAD db08e57 against origin/main 88800ac, which is also the merge-base; 20 files changed: 12 under `admin-app/src/`, the rest under `specs/013-admin-menu-picker/`). Working tree clean at the start (no uncommitted or untracked files).
- Tasks verified: 27 (T001-T026 and T035), all marked `[X]`. T027, T036 and T028-T034 are `[ ]` and out of scope.
- FRESH SESSION ADVISORY: run this in a session separate from the one that implemented the tasks. This run was done by a fresh verifier with no implementation context.
- Converge (run just before this report): no unbuilt work found against FR-001 to FR-015, SC-001 to SC-006, the plan and the contract; `tasks.md` left unchanged. One observation, not a gap: the collision handling that review rounds added to `renderNamedItems` (a group falls back to full names when a restored full name equals another item's shortened name; a men's item keeps `メンズ｜` in its read name unless that equals another's) is recorded only in the T036 notes, while FR-005 and the contract section 2 describe the simple same-group rule. It follows the Edge Cases sentence "今は区別できる項目が、新しい表示で同じ名前にならないようにする", so it is not unrequested, but the contract text is behind the code.

## Execution evidence gathered this run

The full suites (`npm run admin:test`, `npm run test:unit`, `npm run test:worker`, the CI list in T023) were deliberately not run (slow, and T023 also needs `cf:types`, audits and a build). Only the test files the tasks name were run, against the current tree, Node v24.23.0.

| Command | Result |
|---|---|
| `cd admin-app && npx vitest run src/lib/service-pricing.test.ts src/components/ui/select.test.tsx src/components/schedule/service-picker.test.tsx src/components/schedule/reservation-create-panel.test.tsx src/components/schedule/reservation-menu-dialog.test.tsx src/pages/reservations.test.tsx src/pages/schedule.test.tsx` | 7 files, 264 tests passed |
| same, first 6 files with `--reporter=verbose` | 6 files, 226 tests passed (service-pricing 47, select 2, service-picker 32, create-panel 70, menu-dialog 39, reservations 36, counted by verbose lines) |
| `cd admin-app && npx vitest run src/pages/schedule-v2.test.tsx src/pages/schedule-v2-month.test.tsx src/pages/schedule-v2-search.test.tsx src/pages/schedule-reservation-change.test.tsx` | 4 files, 498 tests passed |
| `npx vitest run test/design-tokens-parity.test.ts` (repo root) | 1 file, 33 tests passed |
| `git diff --check origin/main...HEAD` | clean |
| `git diff --name-only origin/main` minus `admin-app/src/` and `specs/013-admin-menu-picker/` | empty (no `src/`, `migrations/`, `public/`, `test/`, menu-list page, `vitest.setup.ts`, config or workflow file) |

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED | 17 |
| VERIFIED (by execution) | 5 (T007, T012, T016, T019, T022) |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 0 |
| WEAK | 5 (T002, T023, T025, T026, T035) |
| NOT_FOUND | 0 |
| SKIPPED | 0 |

Changes since the previous report: T003 is now VERIFIED (its note was corrected to 28 existing tests, and the file now holds 47 tests, 28 + 19).

## Flagged items

All five are WEAK for the same reason: the evidence is a dated record of a manual run (gate runs, measurements, reviews). Nothing in the tree can confirm it. Each was judged on what the tree does show.

### T002 - WEAK

Claim: before the change, `admin:test` 123 files / 2,292 tests and `test:unit` 205 files / 5,402 tests passed. That is a past full-suite run on the base. Today's run of the task's affected files is green, but it says nothing about the baseline. Only CI on the final head can confirm it.

### T023 - WEAK

Claim: every CI step in the list passed (typecheck, knip, unit with coverage, worker, GitHub scripts, admin typecheck/build/coverage, cf:check, both audits, coverage numbers 94.18% / 91.89%). None of this was rerun here. In the tree: `git diff --check` is clean, `test/design-tokens-parity.test.ts` passes (33 tests), and no build output is tracked (`git ls-files | grep dist/` is empty). The coverage and audit numbers are a dated record.

### T025 - WEAK

Claim: `review-changes` (OCR, Codex, ponytail) was run and two low findings were fixed. A review run leaves nothing in the tree. The two fixes are visible: the collision check collapses inner whitespace (`shown` in `renderNamedItems`, `service-picker.tsx`), and a test for the whitespace-only difference exists (`前置きを除いた名前が中の空白だけ違うときも、衝突として両方の全名を表示する`). That the review itself ran is only a record.

### T026 - WEAK

Claim: a fresh converge and verify-tasks were run and this report is committed. The report file exists and is the one this run replaces. The earlier runs' results (their scorecards, and "no gap" from converge) are a record. This run's converge result is given in the header.

### T035 - WEAK

Claim: a local build was measured at 343x670 on two stores: P1 520.5px / 440.5px, P2 538px, P3 8 rows (margin 0), no horizontal overflow, US4 checks. This was done by hand in a throwaway worktree with a patched `access.ts`; the patch and the numbers do not exist in the tree. What the tree does show is consistent with the record: the frame is `max-h-[60dvh]`, the four notices sit after the frame, the menu dialog's `max-h-[calc(100dvh-2rem)]` is unchanged, and the item `<span>` has `min-w-0 wrap-anywhere`. The measurements themselves cannot be reproduced without a browser and a seeded D1, which were not available here. The P3 margin of 0 rows is as recorded and remains a risk if layout classes change again.

## Verified items

| Task | Verdict | Evidence |
|---|---|---|
| T001 | VERIFIED | HEAD is on origin/main `88800ac` (merge-base equals origin/main). `service-picker.tsx` exists; `ServicePicker` is used only by the create panel and the menu dialog (plus its test); `reservations.tsx` filters with `service.active \|\| service.id === serviceId`; `categoryOfName`, `bodyOfName`, `displayServiceName` and `SelectGroup` exist. Note: the dated note names `aaf86f0` as the base; later rebases (recorded in T035) moved it to `88800ac`, so the note is a dated record, not a false claim. |
| T003 | VERIFIED | 19 new tests in `service-pricing.test.ts` for the four functions (describe blocks `menuGroupOf`, `nameWithoutCategory`, `groupMenus`, `groupMenusByStore`); file runs 47 tests, all pass. Note "既存 28 件" matches 47 - 19. |
| T004 | VERIFIED | `select.test.tsx` has 2 tests with real Radix (arrow-key and typeahead skip the label; group name). Pass. Polyfills are local to the file; `vitest.setup.ts` is not in the diff. |
| T005 | VERIFIED | The four exports are defined in `service-pricing.ts` and used (`groupMenus`, `nameWithoutCategory` in `service-picker.tsx`; `groupMenusByStore` in `reservations.tsx`; `menuGroupOf` in `groupMenus`). The one-line comment naming `serviceCategory` in `public/app.js` is present. Only `"メンズ"` and `"その他"` are fixed strings. |
| T006 | VERIFIED | `SelectLabel` defined and exported in `select.tsx` (additive); used by `reservations.tsx`. |
| T007 | VERIFIED (by execution) | The two Phase 2 test files and the existing `service-pricing.test.ts` pass in this run (49 tests in the two new-test files together, 47 + 2). |
| T008 | VERIFIED | `service-picker.test.tsx` has the listed cases (no `grouped` stays flat; three groups with `role="group"`; men's group; no heading role; `text-muted-foreground` and `text-xs` on the heading; one group stays flat; empty-after-strip keeps the full name). Pass. |
| T009 | VERIFIED | `reservation-create-panel.test.tsx` has the men's-mark/ID-order test and the store-switch test. Pass. |
| T010 | VERIFIED | `service-picker.tsx` has the optional `grouped`, `mensMenu` on `ServiceChoice`, groups only when `groups.length > 1`, `role="group"` with `aria-labelledby`, heading `<p id>` (not a heading element), the "その他" group at full names, the sr-only prefix, the same-group collision rule. `grouped` absent gives the old flat output. |
| T011 | VERIFIED | The create-panel diff is the single line `grouped` on `<ServicePicker>`. |
| T012 | VERIFIED (by execution) | Create panel, service picker and `schedule.test.tsx` pass in this run; the four `schedule-v2*` and `schedule-reservation-change` files pass (498 tests). The counts in the dated note (398, 24) are as of its date; later review-round tests and rebases changed the totals. |
| T013 | VERIFIED | Test `使われていない項目だけの種類も登場順に出し、注意つきで外せる` exists and passes; `inactive` notice stays inside the label in the group. |
| T014 | VERIFIED | `reservation-menu-dialog.test.tsx` has `種類の中で使われていない項目を外し、確認と確定で同じ ID を送る`. Pass. |
| T015 | VERIFIED | The dialog diff is `mensMenu: s.mensMenu` in the choice builder plus `grouped`; the dialog's `max-h-[calc(100dvh-2rem)]` is untouched. |
| T016 | VERIFIED (by execution) | Dialog tests (39) and the T013 test pass in this run. The note's "37" is as of its date. |
| T017 | VERIFIED | The table-driven test at `service-picker.test.tsx` lines 428-447 checks `max-h-48` without `grouped` and `max-h-[60dvh]` with it, plus `overflow-y-auto`; notice tests keep `id`, `role` and `aria-describedby` order. Pass. |
| T018 | VERIFIED | `cn(grouped ? "max-h-[60dvh]" : "max-h-48", "space-y-0.5 overflow-y-auto rounded-md border p-2")`; the four `<p>` notices are after the frame; no sticky, no raw colors (`design-tokens-parity` passes). |
| T019 | VERIFIED (by execution) | Picker, create panel and dialog tests pass (32 + 70 + 39). The note's "133" is as of its date. |
| T020 | VERIFIED | `reservations.test.tsx` has the 2-store, 1-store, selected-inactive and unknown-store tests, and the `<select>` mock defines `SelectGroup` (as `optgroup`) and `SelectLabel`. Pass. |
| T021 | VERIFIED | `reservations.tsx`: `groupMenusByStore(serviceOptions, settings.stores)`, groups only when `length > 1`, otherwise the flat `renderServiceOption` list; wording, value, "全メニュー" item and the services-length condition are unchanged. |
| T022 | VERIFIED (by execution) | All 36 tests in `reservations.test.tsx` pass, matching the note. |
| T024 | VERIFIED | `git diff --name-only origin/main` has only 12 `admin-app/src/` files and `specs/013-admin-menu-picker/` files; none is `src/`, `migrations/`, `public/`, `test/`, `pages/menu.tsx`, `components/menu/`, `vitest.setup.ts`, a config or a workflow. `git diff --check` is clean. |

## Unassessable items (SKIPPED)

None.

## Machine-parseable verdicts

| Task | Verdict | Summary |
|---|---|---|
| T001 | ✅ VERIFIED | base is origin/main 88800ac; premises hold |
| T002 | ⚠️ WEAK | record of a past full-suite run |
| T003 | ✅ VERIFIED | 19 added tests, 47 pass, note matches |
| T004 | ✅ VERIFIED | 2 real-Radix tests pass |
| T005 | ✅ VERIFIED | four functions defined and used |
| T006 | ✅ VERIFIED | SelectLabel exported and used |
| T007 | ✅ VERIFIED (by execution) | affected files pass |
| T008 | ✅ VERIFIED | picker tests present and pass |
| T009 | ✅ VERIFIED | create-panel tests present and pass |
| T010 | ✅ VERIFIED | grouped rendering implemented |
| T011 | ✅ VERIFIED | one-line change |
| T012 | ✅ VERIFIED (by execution) | schedule and create-panel tests pass |
| T013 | ✅ VERIFIED | inactive-in-group test passes |
| T014 | ✅ VERIFIED | dialog test passes |
| T015 | ✅ VERIFIED | grouped and mensMenu passed |
| T016 | ✅ VERIFIED (by execution) | dialog tests pass |
| T017 | ✅ VERIFIED | height and notice-position tests pass |
| T018 | ✅ VERIFIED | max-h-[60dvh] only when grouped |
| T019 | ✅ VERIFIED (by execution) | three files pass |
| T020 | ✅ VERIFIED | store-group tests present and pass |
| T021 | ✅ VERIFIED | groupMenusByStore wired in |
| T022 | ✅ VERIFIED (by execution) | 36 tests pass |
| T023 | ⚠️ WEAK | record of past CI-equivalent run; tree checks partial |
| T024 | ✅ VERIFIED | diff stays in scope, diff --check clean |
| T025 | ⚠️ WEAK | record of a review run; two fixes visible |
| T026 | ⚠️ WEAK | record of earlier runs |
| T035 | ⚠️ WEAK | hand measurement, not reproducible here |
