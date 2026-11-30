# verify-tasks report: 010-same-phone-notice

Date: 2026-11-30. Scope: all (origin/main...HEAD, 581faa6). Completed tasks: 19 (T001-T019). T020 is `[ ]` and out of scope.
Fresh session advisory: run in a separate subagent context from the implementer.

## Execution evidence gathered this run (Node 24, no env values)
- vitest: test/admin-customer-phone-match.test.ts, admin-create-reservation, admin-authz-matrix-sync, sentry-traces-sampler-path-normalize: 4 files, 231 tests, exit 0
- npm run typecheck: exit 0; npm run knip: exit 0; npm run admin:typecheck: exit 0
- admin tests (use-customers, reservation-create-panel, schedule): 3 files, 144 tests, exit 0
- git diff --check origin/main...HEAD: clean. No public/ or src/line/ file in the diff (FR-016).
- Not run: full test:unit, full admin:test, test:worker, admin:build (heavy and load-flaky per task notes).

## Scorecard
| Verdict | Count |
|---|---|
| VERIFIED | 12 |
| VERIFIED (by execution) | 6 |
| WEAK | 1 |
| PARTIAL / NOT_FOUND | 0 |

## Flagged
### T001 WEAK
Claim: baseline full-suite run recorded (2 load-dependent failures, 4426 / 1655 green). It is a record of a past run and no file/symbol exists to check. Current tree passes the subset run above. The cited tests exist (e.g. "runaway CPU" in test/logging.test.ts). Not a phantom, not provable.

## Verdicts
| Task | Verdict | Summary |
|---|---|---|
| T001 | WEAK | past-run record, nothing to grep |
| T002 | VERIFIED | resolveNewCustomerByPhone(db, phone, admin) returns phoneHash; isBookingBlocked shared and called in createAdminReservation after idempotency; display_name read in both lookups; admin-create-reservation tests green |
| T003 | VERIFIED (by execution) | test file exists, 387 lines, scenarios + 400/invalid_json/query/403/429/no-store/no-write/no-log tests; green. "red before code" claim not re-provable |
| T004 | VERIFIED | previewNewCustomerByPhone exported, used by route; order isNonEmptyString, resolve, isAcceptedPhoneForWrite, isBookingBlocked; read-only |
| T005 | VERIFIED | POST /customers/phone-match: auth, staffHasStore 403, parseJsonObjectBody, 200/400, private headers, no log |
| T006 | VERIFIED | path template added before :id routes; sentry test green |
| T007 | VERIFIED | row present in docs/admin-authz-matrix.md; sync test green |
| T008 | VERIFIED (by execution) | 4 files 231 tests green, typecheck and knip exit 0 (matches note) |
| T009 | VERIFIED (by execution) | useCustomerPhoneMatch tests (fixed route, null no call) green |
| T010 | VERIFIED (by execution) | match / no match / existing customer tests present and green |
| T011 | VERIFIED | CustomerPhoneMatchResponse in types/api.ts; hook with key, enabled |
| T012 | VERIFIED | panel passes pendingPayload.customer.phone, confirmationCustomer swaps name, output row; pendingPayload unchanged |
| T013 | VERIFIED | useCustomerPhoneMatch mock in pages/schedule.test.tsx |
| T014 | VERIFIED (by execution) | 144 tests green; full admin suite not re-run |
| T015 | VERIFIED (by execution) | it.each checking/failed + reopen test present, exact texts, green |
| T016 | VERIFIED (by execution) | no-toast and cache-drop tests green; hook has retry:false, gcTime:0 |
| T017 | VERIFIED | isPending used for checking; both lines; hook options present |
| T018 | VERIFIED (by execution) | 144 green on the 3 files; full-suite numbers not re-run |
| T019 | VERIFIED | typecheck, knip, admin:typecheck, git diff --check re-run; FR-016 confirmed; test:worker/admin:build/full test:unit not re-run |

## Walkthrough Log
Only T001 flagged; the subagent workflow did not stop for input. Disposition: recorded, no action proposed beyond "unverifiable record, acceptable".
