# Local source-port validation

Date: 2026-11-17 (Asia/Tokyo); rebased 2026-11-30. Current base: `5563c4fd50ddf01c97ea8922587f9de415319b62`. Earlier checkpoints below used `3cd583d8106c1d49a5795dc43f934c9e300526fd` and then `d0fe863572c3a1320f3f863eb1eafb84d2a9d5c6`; the latest-base results are recorded at the end.

Local verification and both independent review axes passed for the initial port. The closure-preserving migration delta uses Minimo 0062–0064 after application migrations 0059, 0060 and 0061. It is now integrated on the current normal application base, with fresh verification complete and independent review pending. Earlier reviews cover only the earlier packet. All provider calls in local tests are synthetic. No production DB migration, secret synchronization, provider availability write or booking mutation is part of this port.

Initial compatibility checks using the existing local dependency installation passed 423 focused tests across 17 files and 5 native D1/workerd tests across 2 files. Generated Worker types resolved the fresh-worktree type declarations, and typecheck passed. These initial checks used an older installed Wrangler than the committed lock; final checks below used clean root and admin `npm ci --ignore-scripts` installations.

| Check | Result |
| --- | --- |
| `npm run cf:types` and `npm run typecheck` | Passed with committed dependency lock; root Wrangler 4.158.0, Vitest 4.1.12 |
| `npm run test:unit` | First run: 187 files passed, 4064 tests passed, one missing-route documentation assertion failed and one CSS fixture suite could not load without admin dependencies |
| `npm run test:unit -- test/admin-authz-matrix-sync.test.ts test/design-tokens-parity.test.ts` | After adding both Minimo routes to the authorization matrix and installing admin dependencies: 2 files / 34 tests passed. Combined with the unchanged passing suites: 189 files / 4097 unique tests passed across the two runs |
| `npm run test:worker` | 7 files / 40 tests passed, including Minimo's native D1 migration/transaction and workerd transport tests |
| `npm run knip` | Passed after installing admin dependencies; existing configuration hints retained |
| `npm run admin:typecheck` and `npm run admin:build` | Passed; existing large-chunk warning retained |
| `npm run cf:check` | Dry-run passed, `MINIMO_SYNC_MODE=off`, no upload |
| `git diff --check` | Passed |

The Worker test plugin's existing nested Wrangler 4.124.0 emits an `observability.redact_query_string` warning. Its installed version matches the committed nested dependency; no configuration or gate was weakened to suppress it. Knip also notes the upstream Worker plugin rename. These are existing dependency maintenance items, not evidence of failed Minimo checks.

All ten `src/minimo/` modules and `src/admin/minimo-sync.ts` were reused without byte changes. Shared integration was adapted separately. Existing migration files through 0058 are unchanged. At the earlier combined checkpoint, new migrations and populated-upgrade fixtures used 0060–0062; the closure follow-up below moved them to 0061–0063, and the rebase onto `5563c4f` moves them to 0062–0064. Private runtime/deployment tooling and operational account evidence were not copied into this source tree.

No commit, push, PR, CI/Sonar run, staging deployment or production activation was performed for this port. Earlier implementation checks or historical live-account evidence do not substitute for a future fixed-SHA review, provider preflight and deployment verification.

Independent Standards/security and Spec reviews found zero required findings across the original 47-file manifest. The later delta only renumbers new migrations to 0060–0062, their temporary table names and fixture/document references; runtime code remains unchanged. Earlier test counts above belong to the reviewed pre-renumbering snapshot.

## Earlier combined migration checkpoint

This earlier packet was the same application base plus the separate prerequisite `0059_google_calendar_sync_query_version.sql` (SHA-256 `a0305eb8340ca0da5f798796a41a5b0c68384cebe4e87ccad1dfb726e65d3d1a`) and Minimo migrations 0060–0062. The prerequisite is normal application work, not Minimo implementation. Only its SQL was copied; the concurrent application's runtime changes were excluded. That checkpoint had 48 files including one prerequisite. The latest closure follow-up has 49 files including two prerequisites.

- Minimo, operator recovery, public installation, source-route, cancellation and authorization fixtures: 17 files / 493 tests passed.
- Settings, common idempotency and existing migration/store-integrity guards: 12 files / 188 tests passed.
- Native Minimo D1/workerd: 2 files / 5 tests passed, including populated pre-0060 migration application followed by 0060–0062.
- An additional local SQLite assertion check applied 0001–0058, inserted synthetic channel/token, Google references, block and locks, then applied 0059–0062. It preserved all original row values (new columns only), the old sync token with null query provenance, indexes and triggers. Foreign-key violations: 0; integrity: `ok`; temporary migration tables: 0.
- All original 58 migration files remain byte-identical to the base. All eleven reused Minimo runtime files remain byte-identical to the reviewed implementation. `git diff --check` passed.

These combined checks do not replace a future fixed-SHA full CI run after integrating the normal application's runtime changes. No production migration, secret synchronization or deployment occurred.

## Closure-pairing compatibility follow-up

Migration numbers in this section and the next are the then-current ones: Minimo 0061–0063 here are 0062–0064 since the rebase onto `5563c4f`.

The later application prerequisite `0060_all_day_closure_block_link.sql` has SHA-256 `d4c0c60c5dc30edd3ae4e9d340d16a6ec339416e4ed12d92f89987dd97d2ae96` and is copied unchanged. The Minimo migrations then became 0061–0063. Existing 0001–0058, Google 0059 and closure 0060 bytes are unchanged. Runtime code remains unchanged; 0061 and its tests are a new migration delta requiring independent review.

- RED: the two populated SQLite closure cases, with recursive triggers 0/1, failed on the former parent-table DROP with a foreign-key error.
- GREEN: `npm run test:unit -- test/minimo-migration.test.ts` passed 28 tests. It checks exact closure rows/links/FK/index/trigger definitions, jobs/history/audits unchanged during migration, retained legacy null links, both cancellation directions and SQLite integrity/FK checks.
- `npm run test:unit -- test/minimo- test/admin-minimo-sync.test.ts test/publication-config.test.ts test/admin-settings- test/admin-external-blocks.test.ts test/admin-sync-recovery-atomic-external-block.test.ts` passed 23 files / 316 tests.
- `npm run test:unit -- test/admin-all-day-approval test/google-calendar-import.test.ts` passed 3 files / 141 tests. Typecheck passed.
- `npm run test:worker -- test/minimo-d1.worker.test.ts test/minimo-runtime.worker.test.ts` passed 2 files / 5 tests. The enhanced D1 case injects a duplicate saved-link failure immediately after `DROP TABLE external_blocks` and verifies full schema/data/migration-history rollback in both recursive modes using `applyD1Migrations`' own D1 batch, without a test-added transaction. Successful migration preserves all fixture records, closure FK/index/triggers and an unrelated closure trigger; paired cancellation and original Minimo import/stale-lease behavior still work.
- Actual installed Wrangler 4.158.0 `d1 migrations apply --local` applied 0001–0060, rolled back the same induced mid-0061 failure exactly, then applied 0061–0063 successfully without migration cancellation effects. Both cancellation directions worked afterward. The persisted local D1 SQLite file passed read-only `integrity_check` and `foreign_key_check`; D1 API itself rejects `integrity_check` with SQLITE_AUTH.

[Wrangler's official migration contract](https://developers.cloudflare.com/d1/wrangler-commands/#d1-migrations-apply) documents per-migration rollback on failure. Installed Wrangler builds one full migration command including its history row: local execution uses one `db.batch`, and remote execution sends one query body. The local CLI/native proofs support this implementation; no remote production failure was induced. Run the migration atomically through the supported migration command, not by executing its statements individually.

## Previous normal-application base

The feature tree then started at `d0fe863572c3a1320f3f863eb1eafb84d2a9d5c6`. The earlier feature's tracked patch was applied with Git's three-way merge from `3cd583d`, and new feature files were copied only where absent. Application migrations 0059/0060 are already tracked in this base and were not copied over or modified. The merge had no conflicts. All eleven Minimo runtime files and Minimo migrations 0061–0063 match the prepared feature. Current Google import changes remain intact except for the additional `minimo` source type; current claim fences, default fetcher, consent, hours and all-day implementations are retained.

Full current-base unit verification initially passed 197 files / 4238 tests, with one historical-upgrade fixture failing because it applied all migrations except its target 0060, including future 0061. Its selection now uses `name < migration`, so it constructs the intended pre-0060 schema. The corrected file passed all 11 tests. Combined without double-counting the ten tests that had already passed: 198 files / 4239 unique tests passed across the two runs.

The full Worker suite passed 7 files / 40 tests, including the enhanced native Minimo migration rollback/cancellation test. Worker type generation, backend/admin typecheck, Knip, admin build, Worker dry-run and `git diff --check` passed. Root/admin dependency manifests and locks match the previously clean-installed dependency tree used for verification. Existing Worker plugin/dependency and bundle-size warnings remain unchanged.

Commands:

```sh
npm run cf:types
npm run typecheck
npm run knip
npm run test:unit
npm run test:unit -- test/all-day-linked-cancellation.test.ts
npm run test:worker
npm run admin:typecheck
npm run admin:build
npm run cf:check
git diff --check
```

The feature delta now changes 48 files, including the one additional historical-fixture correction. The review manifest also records the two unchanged prerequisite migrations as context, for 50 entries total; they are not feature changes. Current-base integration and the closure migration still require independent review. No commit, push, PR, CI/Sonar or deployment is claimed for this feature.

## Rebase onto `5563c4f`

Date: 2026-11-30 (Asia/Tokyo). The ten feature commits were rebased from `ba46bea8` onto `5563c4fd50ddf01c97ea8922587f9de415319b62`. The merge commit `5baaa7f` carried no conflict resolution and was dropped. The only textual conflict was `.env.example`; it keeps both the base's `ADMIN_CALENDAR_V2_ENABLED` sample and the disabled `MINIMO_*` samples. `docs/admin-authz-matrix.md`, `src/admin/admin-error-codes.ts`, `src/bindings.ts` and `src/routes/admin-api.ts` merged automatically and keep both sides' changes unchanged. Before renumbering, every other feature file matched the pre-rebase head `ad3a3f4` and every other base file matched `5563c4f`.

The base adds application migration `0061_reservation_change_operations.sql`. The Minimo migrations move to `0062_minimo_four_store_sync.sql`, `0063_minimo_recovery_state.sql` and `0064_minimo_phase_state.sql`, and their temporary tables to `_0062_*`; their SQL is otherwise unchanged. The populated-upgrade fixtures now start from the 0061 schema (`<= 61` in the SQLite suite, `< "0062"` in the native D1 test).

0061 creates only `reservation_change_operations`, whose one foreign key references `reservations`, plus one index and two triggers on that table. None of them mentions `external_blocks`. A local SQLite probe applied 0001–0061 and then 0062: every existing schema object kept its exact SQL, except the rebuilt `external_blocks` table, which gains the Minimo columns and source. Foreign-key violations: 0; integrity: `ok`. The base's reservation move/resize overlap check reads every active external block without a source filter, so imported Minimo blocks still count as busy.

| Check | Result |
| --- | --- |
| `npm ci --ignore-scripts` at the root and with `--prefix admin-app` | Passed; Node 24.22.3, npm 12.2.2 |
| `npm run cf:types`, `npm run typecheck` and `npm run knip` | Passed; existing Knip configuration hints retained |
| `npm run test:unit -- --coverage` | 204 files / 4582 tests passed, none skipped |
| `npm run test:worker` | 7 files / 40 tests passed |
| `node --test .github/scripts/*.test.mjs` | 78 tests passed |
| `npm run admin:typecheck`, `npm run admin:test` and `npm run coverage:admin` | Passed; 110 files / 1656 tests |
| `npm run admin:build` | Passed; existing large-chunk warning retained |
| `npm run cf:check` | Dry-run passed, `MINIMO_SYNC_MODE=off`, no upload |
| `npm run audit:root` and `npm run audit:admin` | No unlisted high/critical advisories |
| `git diff --check` | Passed |

The feature delta against `5563c4f` still changes 48 files. This rebase includes no push, PR update, CI/Sonar run, remote migration or deployment. Independent review (P012) remains pending.

## Provider contract from public files

Date: 2026-11-30 (Asia/Tokyo). Six unauthenticated GET requests, at least 1.5 seconds apart, fetched only the salon tool's public login page (twice), its `login.js`, two stylesheets and the salon-tool terms page. No cookie was kept or sent, no redirect was followed, and no login, form submission, `/api/` request, reCAPTCHA interaction or browser session took place. The served `login.js` was rebuilt on 2026-11-30, after this client was written. The schedule, reservation-list and reservation-detail code is in a logged-in bundle that the login page does not reference, so those contracts remain unverified.

| Client expectation | Public files | Result |
| --- | --- | --- |
| GET then urlencoded POST `/salontool/login` with `salon_id`, `password`, hidden `csrf_token` | One form with exactly those fields; a new 40-hex token per anonymous session; submit adds nothing | Match |
| No CAPTCHA to solve; stop with `challenge` otherwise | Only the empty, hidden badge placeholder the client strips; no reCAPTCHA script | Match (server-side enforcement after failures is not visible) |
| API headers `Accept: application/json`, `X-From`, no CSRF header | Both app request layers send `Accept` and `X-From` (the current page URL); no CSRF or `X-Requested-With` header | Match |
| `GET /api/v1/salontool/accounts` and `current_account.salon_id` | Same path; the app keeps `current_account` and `other_accounts` and can switch salons | Match |
| `GET /api/v1/salontool/staffs` and `staffs[].staff_id` | Same path and key | Match |
| A 401 on a read means an expired session | The app sends the browser to the login page on any API 401 | Match |
| CSRF fallback from a `minimo` cookie of the form `base64(JSON).signature` | The anonymous `minimo` cookie is a 1434-character base64url value without a dot or JSON, expiring after one hour | Mismatch, no effect while the page carries the token |
| Login answers 302/303 to `/salontool/home` and sets `minimo_salontool` | Not visible without logging in | Unknown |
| `staff_id`, the schedule's `rima_user_id` and the configured id are one value | The public script never mentions `rima_user_id`; staff link to a separate embedded account record | Unknown, and every inbound pass fails if they differ |
| Schedule GET/POST shape, reservation list paging and `exclude_statuses`, detail shape, status numbers, `new_menu_entity.time_required` | Not in the public script | Unknown |
| Schedule POST answers 204 | The app's other writes all read a JSON body from a 200 | Unknown; the client now also accepts 200 with no body or JSON (P014) |

The salon-tool terms (revised 2022-10-03) do not name automated access or the internal API. They forbid burdening the servers or disrupting the tool, bar letting a third party manage the tool without a separate agreement, and let the operator restrict or suspend an account at its discretion without explanation. They state no request quota or approval process for a custom client. P015 lists the read-only checks that remain before any preview on real accounts.

## Provider contract from a logged-in session

Date: 2026-11-30 (Asia/Tokyo), with the operator's permission from the provider. The operator was already logged in to the salon tool in their own browser; no credential was entered or handled. About ten read-only GET requests, at least 1.2 seconds apart, ran inside that page with its own headers. Responses were reduced in the page to key names, value types, date patterns and status counts before leaving it; no customer value, name, id or date left the page. No POST was sent.

| Client expectation | Logged-in responses | Result |
| --- | --- | --- |
| `GET /accounts`: `current_account.salon_id` | 200; `current_account` {`name`, `salon_id`}, plus `other_accounts` (this login reaches three salons) | Match |
| `GET /staffs`: `staffs[].staff_id` | 200; a 64-character string id; `embed=true` adds `_embed` keyed by `staff_id` | Match |
| The schedule's `staff.rima_user_id` equals the staff id | `entries[].staff.rima_user_id` is the same 64-character value as `staffs[].staff_id` (1 of 1) | Match |
| Schedule `GET /schedule?date=`: `entries[]` {`staff`, `schedule`, `reservation`}, open slots as JST `YYYY-MM-DD HH:MM[:SS]` | 200; `entries[]` with exactly those keys; slots `YYYY-MM-DD HH:MM:SS` | Match |
| A day's reservation: `reservation_id`, `status`, `visit_datetime`, `new_menu_entity.time_required` equal to the top-level `time_required` | All present; `reservation_id` is a number (the client accepts non-negative integers); both durations 45 for the confirmed booking checked | Match |
| Reservation list paging: `_page` {`current_page`, `max_page`, `entities`, `entities_by_page`}, `count=100`, `exclude_statuses=0,3,10,11,12` honoured | 200; those keys (plus `type`); `entities_by_page` 100; the filter returns 1 row against 43 unfiltered (statuses 1, 10 and 12) | Match |
| List rows `reservation_id`, `staff_id`, `status`, `visit_datetime` | Present with those types; `staff_id` matches the staff list | Match |
| Detail `GET /reservations/{id}?embed=true`: `reservation` {`reservation_id`, `staff_id`, `status`, `visit_datetime`} | 200; those keys | Match |
| Status numbers: 1 and 2 confirmed, 10 treated, 11 and 12 cancelled | 1, 10 and 12 seen; the confirmed booking is 1 in both the list and the day's schedule | Match for 1, 10, 12; 0, 2, 3 and 11 not seen |
| Menus `GET /staffs/{id}/recruitment/menus`: `is_open`, `is_enable`, `time_required` | 200; all three present; durations 15, 30 and 45 | Match |
| Login answers 302/303 to `/salontool/home` and sets `minimo_salontool` | The session cookies are HttpOnly, so the page cannot read their names | Unknown; the first preview run fails closed if either differs |
| Schedule POST status | Not sent | Unknown; 204 or 200 accepted (P014), the read-back decides |
