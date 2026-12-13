# Minimo names on private Google Calendar events

## User scenarios and acceptance
- US1 (P1). When staff look at an automatically imported appointment in the private work calendar, they can distinguish Minimo from manual busy blocks and see the booked menu and customer's registered name.
- US2 (P1). An operator can keep an overlapping entry as it was. The system must preserve both entries, their times, ownership, locks and every manually supplied title.
- US3 (P1). Without a trusted title or when identifying fields might include contact data, the staff calendar still shows a recognizable Minimo event.

## Clarifications
- The requested display is ミニモ予約（自動連携）｜メニュー名｜氏名. Include the registered family and given names in that order. Limit display to private, system-managed Minimo exports. The operator requested correction of one known event, not a historical bulk edit.
- The device explicitly opts in. Customer profiles and contact details remain outside booking imports.

## Functional requirements
- FR1. Use the source field, not a textual title, to distinguish managed Minimo imports. Other blocks, reservations and deletions retain existing behavior.
- FR2. Match the authenticated store, salon, mapped staff, confirmed reservation ID, start and end before using a menu or name. Remove unsafe content and enforce a 240-character maximum.
- FR3. No automatic public display, customer record, guest invitation, raw profile persistence, customer logs or extra availability write. Keep Google events private and busy. Disable lookup when paused, disabled or in preview.
- FR4. Preserve existing owner markers, Google writes through the existing queue, device challenge handling, leases and idempotency checks. Both manually entered copies and all non-Minimo data are outside this change.

## Success criteria
- SC1. Synthetic matched data produces exactly the requested summary. Wrong time, customer data resembling contact details, missing keys, untrusted inputs and expired data are safe.
- SC2. No customer fields appear in ordinary schedule results. A manual title containing the word Minimo cannot opt in. Real verification reports only matching fields and counts.
- SC3. Verify the one operator-selected event and preserve the separate manual entry. Operator actions and identifiers remain outside this repository.
