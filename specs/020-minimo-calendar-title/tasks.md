# Implementation tasks
- [x] T001 Review 014, 019 and the Google export boundary in plan.md.
- [x] T002 [US1] Add an opt-in device-only label projection and tests to src/minimo and test/minimo-connector.test.ts.
- [x] T003 [US1] Select source and event identity in src/google/calendar-sync.ts and use the projected title for private Google writes.
- [x] T004 [US2] Prove manual events, mismatched identity and intervening changes preserve existing behavior in test/google-calendar-sync.test.ts.
- [x] T005 [US3] Cover privacy, stale and unavailable labels, and document the option in docs/minimo-four-store-sync.md.
- [x] T006 Verify type, lint, unit and Worker results and changed lines.
- [ ] T007 Verify the target and unmodified original on the operator calendar. Evidence remains private.

## Evidence

Minimo, Google import/export and recovery suites passed 530 tests. Native Worker suites passed 75 tests. Typecheck and knip passed. Production confirmation remains an operator task.
