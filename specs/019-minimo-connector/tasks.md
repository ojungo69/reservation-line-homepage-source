# Private connector tasks

## Scope
- [x] T001 Review the 014 boundaries and document the private-service contract in plan.md.

## One-store preview
- [x] T002 [US1] Add mutually exclusive credentials to src/minimo/config.ts and the optional binding to src/bindings.ts.
- [x] T003 [US1] Implement authenticated messages and typed operations in src/minimo/connector.ts. Test invalid, replayed, wrong-store and expired messages in test/minimo-connector.test.ts.

## Synchronization
- [x] T004 [US2] Connect src/minimo/sync.ts and src/minimo/inbound-poll.ts to the provider interface. Test preview, four-store apply, staff guards and read-back.
- [x] T005 [US3] Use the selected provider in src/admin/minimo-sync.ts. Check pause, recovery and disabled behavior.

## Release
- [x] T006 Document activation in docs/minimo-four-store-sync.md, run regression checks and review the diff.
- [ ] T007 Record physical-device pilot and staged rollout evidence in the private operator handoff. No customer details or infrastructure identifiers belong here.

## Evidence

Local Minimo and recovery suites passed (310 tests). Native Worker suite passed (75 tests). The connector had 96.66% line and 88.34% branch coverage. Typecheck and knip passed. The device pilot remains an operator task.
