# Private calendar title plan

## Design and data boundary

Retain 014 for booking and availability and 019 for private device transport. The device keeps a short-lived, bounded in-memory index of sanitized display labels for confirmed appointments it already validated on normal day reads. A dedicated authenticated lookup can only return that label for an exact current match. Do not add a provider request, customer database, new public endpoint, migration or dependency. The existing Google job selects the source and verified placement, requests a title before checking eligibility for the write and otherwise uses a fixed Minimo label. Manual and other block titles remain unchanged. Reuse existing PII safeguards, Google event ownership and worker tests.

## Constitution check
I. Same Google write path and explicit operator scope. II. Spec, plan, checklist and test-first tasks. III. Shared application changes first, operator settings separately. IV. No customer profile persistence, no plaintext in diagnostics. V. No migration. VI. Unit, native Worker and integration checks. VII. No privilege changes or new admin route. VIII. Staff can distinguish automatic imports in an existing private calendar.

## Rollout
Deploy the opt-in device before using the new lookup. Install only the reviewed release and check the source offer and health. For targeted correction, verify a system-owned event with matching identity, times and no guests. Leave original entries untouched. Disable label delivery at the device for rollback.
