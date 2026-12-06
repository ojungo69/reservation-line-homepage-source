# verify-tasks report: specs/013-admin-menu-picker

- Date: 2026-12-07
- Scope: branch (HEAD b4c00f8 against origin/main aaf86f0; 19 files changed, 12 under `admin-app/src/`, the rest under `specs/013-admin-menu-picker/`)
- Tasks verified: 26 (T001-T025, T035), all marked `[X]`. T026, T027 and T036 are `[ ]` and out of scope.
- FRESH SESSION ADVISORY: run this in a session separate from the one that implemented the tasks. This run was done by a fresh verifier with no implementation context.

## Execution evidence gathered this run

The whole suites (`npm run admin:test`, `npm run test:unit`, `npm run test:worker`, the CI list in T023) were deliberately not run (verifier instruction). Only the test files the tasks name were run.

| Command | Result |
|---|---|
| `cd admin-app && npx vitest run src/lib/service-pricing.test.ts src/components/ui/select.test.tsx src/components/schedule/service-picker.test.tsx src/components/schedule/reservation-create-panel.test.tsx src/components/schedule/reservation-menu-dialog.test.tsx src/pages/reservations.test.tsx` | 6 files passed, 219 tests passed |
| `cd admin-app && npx vitest run src/pages/schedule.test.tsx` | 1 file, 38 tests passed |
| `npx vitest run test/design-tokens-parity.test.ts` (repo root) | 1 file, 33 tests passed |
| `git diff --check origin/main...HEAD` | clean |

## Scorecard

| Verdict | Count |
|---|---|
| VERIFIED | 21 |
| VERIFIED (by execution) | 1 (T007) |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 0 |
| WEAK | 3 (T002, T023, T035) |
| NOT_FOUND | 0 |
| SKIPPED | 0 |

## Flagged items

### T002: WEAK
Claim: before the change, `npm run admin:test` (123 files, 2,292 tests) and `npm run test:unit` (205 files, 5,402 tests, 1 skipped) were green.
Layers 1-4: not applicable (no files or symbols). Layer 5: a run record about a past state of the tree. It cannot be checked by grep, and the whole suites were not run here. The targeted runs above are green, which is consistent with the claim but is not the claim.
Missing: a re-run of the full suites by whoever owns the T023 gate.

### T023: WEAK
Claim: every `ci.yml` check passed (typecheck, knip, coverage runs, worker tests, GitHub scripts, admin build and coverage, `cf:check`, audits, `admin:test`, `git diff --check`).
Evidence for parts: `git diff --check` clean; `test/design-tokens-parity.test.ts` passes (33 tests); the six task test files pass; `.github/` and the quality files have no diff (see T024). The remaining gates (knip, typecheck, coverage numbers 94.18% and 91.89%, audits, build, `cf:check`) were not run here and cannot be graded by grep.
Missing: re-run of the CI list on the head that will be merged (T036 already requires the head to be the reviewed one).

### T035: WEAK (manual measurement, record only)
Claim: P1-P3 of SC-003 measured on a local build at 343x670 (P1 520.5 and 440.5 px; P2 538 px; P3 8 rows with zero margin), SC-004 with no horizontal overflow, US4 checked as owner.
The task states the throwaway worktree (with its local `src/admin/access.ts` patch) is gone. `git worktree list` confirms no such worktree exists, and the branch has no `src/` change, so the patch was not committed. The measurement cannot be repeated from the branch alone, and none of it was re-measured here.
Code check (does the measured code exist on the branch?): yes. `admin-app/src/components/schedule/service-picker.tsx:94` (`max-h-[60dvh]` when grouped), `:102` (group heading with `wrap-anywhere`), `admin-app/src/pages/reservations.tsx:441-447` (store groups), `admin-app/src/components/ui/select.tsx:108` (`SelectLabel`).
Record issue (low): the record says the implementation measured was `c2cff46`. `c2cff46` is a docs-only commit (`quickstart.md` and `tasks.md`). The code is unchanged between `6ae7cd5` (the implementation) and HEAD (`git diff --name-only 6ae7cd5 HEAD` shows only `specs/` files), so the measured code is on the branch, but the hash in the record names the wrong commit.
Risk: P3 has zero margin, as the record itself says. Any later change to heading or row spacing needs a re-measure (T036 already says so for a rebase that touches the picker).

## Verified items

| Task | Verdict | Evidence |
|---|---|---|
| T001 | VERIFIED | `origin/main` is `aaf86f0`, the base the record names; `gh pr view 127` returns MERGED (#128 not re-queried). `ServicePicker` is used only by the create panel, the dialog and `service-picker.test.tsx`; `SelectGroup` exists in `select.tsx`. |
| T003 | VERIFIED | `admin-app/src/lib/service-pricing.test.ts` has `describe` blocks for `menuGroupOf`, `nameWithoutCategory`, `groupMenus`, `groupMenusByStore` (`it.each` cases for the listed rules); passes. |
| T004 | VERIFIED | `admin-app/src/components/ui/select.test.tsx`: real Radix; group named by label, 3 options only, `SelectItem` classes asserted, ArrowDown and typeahead `z` skip the label (`data-highlighted`), second test for a matching initial; jsdom stubs are local to the file (`vitest.setup.ts` untouched). Passes. |
| T005 | VERIFIED | `admin-app/src/lib/service-pricing.ts:83-118`: four exports, `"メンズ"`/`"その他"` only, sync comment with `public/app.js`. Used by the picker and `reservations.tsx` (not dead). |
| T006 | VERIFIED | `admin-app/src/components/ui/select.tsx:108-118` and export at `:147`; consumed at `admin-app/src/pages/reservations.tsx`. |
| T007 | VERIFIED (by execution) | The two component test files pass (49 tests in the targeted run). The full `admin:test` was not run. |
| T008 | VERIFIED | `admin-app/src/components/schedule/service-picker.test.tsx`: ungrouped flat cases, 3 headings, mensMenu grouping, `queryAllByRole("heading")` length 0 (`:291`), `text-muted-foreground`/`text-xs` (`:289`), 1-group flat, name collisions. Passes. |
| T009 | VERIFIED | `admin-app/src/components/schedule/reservation-create-panel.test.tsx`: group "メンズ", `serviceIds: ["service-2","service-1"]` (selection order), store switch shows "ネイル" and drops "メンズ". Passes. |
| T010 | VERIFIED | `admin-app/src/components/schedule/service-picker.tsx:32,43-84,93-108`: `grouped`, `mensMenu`, 1 group stays flat, `role="group"` + `aria-labelledby` + `<p>`, "その他" full names, sr-only prefix, collision fallback. |
| T011 | VERIFIED | `admin-app/src/components/schedule/reservation-create-panel.tsx:827`, a single added line (diff is +1). |
| T012 | VERIFIED | Targeted files and `schedule.test.tsx` pass. Other `schedule*.test.tsx` files were not run. |
| T013 | VERIFIED | `service-picker.test.tsx` "使われていない項目だけの種類も登場順に出し、注意つきで外せる". Passes. |
| T014 | VERIFIED | `admin-app/src/components/schedule/reservation-menu-dialog.test.tsx`: inactive item inside the "ネイル" group, checked, notice shown, cannot be re-selected, preview and commit post `["svc-cut","svc-color"]`. Passes. |
| T015 | VERIFIED | `admin-app/src/components/schedule/reservation-menu-dialog.tsx:80,128`: `mensMenu: s.mensMenu` and `grouped`; dialog `max-h` untouched. |
| T016 | VERIFIED | Dialog test file passes; existing expectations unchanged in the diff (only additions). |
| T017 | VERIFIED | `service-picker.test.tsx:365-366` (`max-h-48` vs `max-h-[60dvh]`), notices outside the frame (`:355-359`). Passes. |
| T018 | VERIFIED | `service-picker.tsx:93-96`, `overflow-y-auto` kept; design-tokens test passes. |
| T019 | VERIFIED | Three component test files pass. |
| T020 | VERIFIED | `admin-app/src/pages/reservations.test.tsx`: 2-store grouping in first-appearance order with a differently ordered `stores`, same-name menus filter by their own IDs, 1-store flat, selected inactive menu in its store group, unknown store gives a flat list; mock extended with `SelectGroup`/`SelectLabel`. Passes. |
| T021 | VERIFIED | `admin-app/src/pages/reservations.tsx:182-183,441-447`: `groupMenusByStore`, groups only when 2 or more stores, else flat; `ALL_SENTINEL` item and `value`s unchanged. |
| T022 | VERIFIED | Full `reservations.test.tsx` passes. |
| T024 | VERIFIED | `git diff --name-status origin/main...HEAD` outside `specs/` lists only 12 files under `admin-app/src/` (6 source, 6 test). No `src/`, `migrations/`, `public/`, `test/`, `menu.tsx`, `components/menu/`, `vitest.setup.ts`, `vitest.config.ts`, `knip.jsonc`, `tsconfig*`, `.gitignore`, `.github/`, `.npmrc` or `scripts/public-source.mjs` in the diff. `git diff --check` clean. |
| T025 | VERIFIED (fixes only) | Both recorded fixes are in the tree: whitespace-normalised collision check (`service-picker.tsx:68-70`, test at `service-picker.test.tsx` "中の空白だけ違うとき"), `wrap-anywhere` on the heading (`:102`). Whether the three reviewers ran cannot be checked from the tree. |

## Unassessable items (SKIPPED)

None.

## Notes (not verdicts)

- `admin-app/src/pages/reservations.tsx` dropped the old inline comment about "spec 012 FR-009" server order when the filter was refactored. Behaviour is unchanged (tests pass). Cosmetic.
- This report file is new and untracked; T026 asks for it to be committed with the PR.
