# Source-port implementation plan

Current base: public main as of 2026-12-12, merged into the existing #38 draft. See validation.md for the earlier base and its evidence. Scope: integrate and verify the patch on the current application before any private adoption or provider pilot.

## Changes and impact

- Reuse `src/minimo/` configuration, parsers, transport, session encryption, inbound/outbound/state and runner, plus `src/admin/minimo-sync.ts`.
- Connect the existing scheduled handler and authenticated admin routes. Keep current Google import handling and its etag preservation. Protect managed blocks in ordinary cancellation and Google conflict recovery.
- Minimo migration `0069_minimo_four_store_sync.sql` follows application migrations through 0068, preserving the 0063 external-block lookup index and the 0067 lock-owner check during the table replacement.
- Keep public runtime samples disabled. Private deployment workflow changes, migration-guard threshold, runtime secret allowlists and source-lock adoption remain operator-owned follow-up work.
- Port synthetic tests and document the shared contract without private operational evidence. No new dependencies, admin SPA or provider permissions are added.

The source graph index predates this base. An exact impact lookup could resolve conflict recovery but not the current cancellation/scheduled symbols; current definitions and every text-resolved caller were inspected as the fallback. Relevant runtime entrypoints are admin cancellation, conflict resolution and the ten-minute scheduled handler. Shared regression suites remain required.

## Completion and verification

Run generated Worker types and typecheck, focused Minimo/authorization/cancellation/Google/cron tests, populated native-D1/workerd checks, public installation fixtures, Knip and bundle dry-run. Review source and security boundaries and preserve the original implementation except where current integration requires adjustment. Record actual commands, counts and any unavailable checks in validation.md.

Keep the public PR in draft until the remaining review and operator decisions are resolved. Private adoption, secret synchronization, provider preview and deployment use the separate operational workflow. Stopping the runtime preserves the existing imports, locks and ownership.

## Release verification

- Isolate the ten-minute sync from notification jobs in its own scheduled invocation. The operator registers the trigger. A missing mode is already off at both entry points.
- Keep provider restrictions global and the default 20/30 minute intervals. Defer ambiguous slot ownership and releases to explicit operator review. Honor long cooldowns, including a provider's 503 Retry-After. A disagreement between two reported durations stalls only the affected date.
- Keep real configuration and verification counts in private operations. Validate the production schema against 0068, preserve all existing associations in 0069, deploy with sync disabled, and verify one store before extending the rollout.
- Verify manually entered Google copies using their label, same-store resource, covered time and complete lock ownership before skipping a duplicate import.
