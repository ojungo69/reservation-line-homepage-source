# Feature specification — Minimo on a private operator device

**Branch** `019-minimo-connector` · 2026-12-13 · Companion to 014

## User scenarios and acceptance

### US1 — Check one store safely (P1)
An operator can select one managed device for a salon. In preview, the existing scheduler reads the signed-in salon, staff, menus, confirmed bookings and daily availability on that device. A mismatch, challenge or unexpected reply stops progress before any other salon runs. No imported block, lock, provider slot or Google job changes.

### US2 — Reuse the existing scheduler (P1)
Once preview succeeds the operator can enable availability updates for a single store on both sides. The existing duplicate detection, hold, lease, pre-write checks and post-write reconciliation from 014 apply. Additional stores are enabled only after the pilot is checked.

### US3 — Stop and recover (P1)
Disabling synchronization prevents device calls. A missing device must not switch the account to a different login path. Pending changes still require administrator review. Recovery reads use the configured device.

## Clarifications

- The operator selected a local machine, a one-store pilot and then four-store bidirectional operation. The scheduler and database stay with the existing service.
- Credentials and sessions for device accounts stay on the device. No generic HTTP, database or shell access is exposed. Authentication challenges continue to require operator review.

## Requirements

- FR1. Existing direct accounts continue working. Device accounts require distinct keys and a private service binding. Reject ambiguous credentials or silent fallback.
- FR2. Authenticate, encrypt and bind each request and reply to one account and request. Refuse unauthenticated, stale, replayed, oversized or unknown operations. Persist replay protection across device restarts. Never log credentials or customer records.
- FR3. Only list staff, menu durations, reservation pages, a reservation detail and daily availability. Only update a daily availability snapshot in apply mode on both sides. Restrict updates to mapped staff and preserve unmapped availability.
- FR4. Keep the global pause and retry delay, staff guards, authenticated recovery, day read-back and uncertain-write handling. The device has no reservation database privileges.
- FR5. Run the same state machine for preview, apply and off. Protect operations against hangs and device outages. Preserve all manually managed slots and duplicate protection in 014.

## Success criteria

- SC1. In a synthetic four-store run preview performs zero mutations. Apply changes an eligible day and verifies it. A replay, unavailable binding or invalid signature causes zero additional provider requests.
- SC2. A provider challenge causes no second login. Server-side and device-side preview each block schedule writes. Recovery continues to require the administrator.
- SC3. The operator can verify one physical device and the pilot independently of enabling other accounts. The public tree contains no deployment identifiers or live account data.

## Edge cases and assumptions

Clock skew, a lost response after a write, wrong account, changed staff, duplicate delivery and a disconnected device must fail safely. The operator provides a private service and a clock-synchronized device. A device outage can delay updates and requires manual monitoring.
