# Implementation plan — private Minimo connector

## Scope and research

Keep the ten-minute Worker, D1 transactions, 014 scheduler, mapping hash and recovery API. The existing Minimo client already verifies the account and projects only scheduling fields. A private [Workers VPC service](https://developers.cloudflare.com/workers-vpc/get-started/) provides a fixed HTTP binding. The operator runs the same client on the selected device. No public route, forwarding API or new dependency is required.

## Contract and data model

An account selects either a password or a unique 32-byte connector key. A private fetch binding carries one encrypted request at a time. AES-GCM authenticates the version, direction and store. Each response authenticates the original request nonce. A local monotonic timestamp checkpoint rejects replays, including after restart. The command includes the salon, deadline and operation. Only parsed scheduling fields leave the device. The contract is limited to the six operations described in FR3. The device applies its own mode, staff and fresh-read checks. No database schema changes.

## Constitution check

1. Keep the existing write path and opt in by account. Preview remains read-only. No new user-facing endpoint.
2. Specify goals, checks and tasks before implementation.
3. Shared logic and synthetic tests belong here. Service binding IDs, machine provisioning and rollout are private.
4. Separate keys per store, no reusable login state on the wire, no customer logs or credentials in source.
5. Keep D1 leases, ownership and account hashes from 014 unchanged.
6. Test the transport, scheduler, failed writes, off switch and recovery. Check types and CI.
7. Keep administrator checks. Scope device actions to the configured store and credentials. Do not expose a URL selector.
8. No UI changes.

## Rollout and rollback

Test encrypted round trips against fixtures first. Deploy with synchronization off. Start the device in preview and verify single-store inbound and outbound completion. Enable both ends for that store only and inspect applied days before adding accounts. On failure, use the existing off switch and keep imported bookings and unresolved days. Treat a transport failure during a write as an uncertain result.
