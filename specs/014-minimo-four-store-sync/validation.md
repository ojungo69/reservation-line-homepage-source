# Local source-port validation

Date: 2026-11-17 (Asia/Tokyo); rebased 2026-11-30. Current base: `5563c4fd50ddf01c97ea8922587f9de415319b62`. Earlier checkpoints below used `3cd583d8106c1d49a5795dc43f934c9e300526fd` and then `d0fe863572c3a1320f3f863eb1eafb84d2a9d5c6`; the latest-base results are recorded at the end.

Local verification and both independent review axes passed for the initial port. The closure-preserving migration delta uses Minimo 0062 (0062–0064 until P017 folded the last two into it) after application migrations 0059, 0060 and 0061. It is now integrated on the current normal application base, with fresh verification complete and independent review pending. Earlier reviews cover only the earlier packet. All provider calls in local tests are synthetic. No production DB migration, secret synchronization, provider availability write or booking mutation is part of this port.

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

Migration numbers in this section and the next are the then-current ones: Minimo 0061–0063 here are 0062–0064 since the rebase onto `5563c4f`, and one file, 0062, since P017.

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
| CSRF fallback from a `minimo` cookie of the form `base64(JSON).signature` | The anonymous `minimo` cookie is a 1434-character base64url value without a dot or JSON, expiring after one hour | Mismatch, no effect while the page carries the token; the fallback was removed in P017 |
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

## Review fixes against 7729a22

Date: 2026-11-30 (Asia/Tokyo). Branch `minimo-rebase-20261130`, starting at `77b4212`. A four-reviewer review of `7729a22` confirmed four high and several data-safety medium findings (P016). Each fix below has its own commit. Its new test failed against the code before the fix, for the reason shown, and passes after the smallest change. All provider calls in these tests are synthetic; no request went to any Minimo host.

| Fix | Commit | Before the fix |
| --- | --- | --- |
| Plan only the local booking window | `24bef63` | A day 92 days ahead that held an import got a schedule POST closing its open slots |
| Plan close-only on a diverged or blocked day | `bb3e59b` | The planner threw `minimo_remote_changed`, and a blocked day closed 0 new local bookings instead of 1. The old planner test pinned that throw; it now pins the close-only plan |
| A complete inbound pass with one booking error releases outbound | `44b0965` | A persistent slot conflict on one date stopped every POST, including another date's closure. A guard test shows that an unfinished pass carrying an error still holds outbound; it fails when that hold is removed |
| A covering local Minimo-origin reservation is a mirror | `6a0cb11` | The covering case reported 1 conflict and set the inbound error. A partial overlap stays a conflict, and a covering reservation without its own slot locks is imported (that case fails when the lock check is removed) |
| Pending keeps the verified snapshot and ownership | `cf00675` | The pending marker replaced the day's ownership with `{}`, and a blocked day's landed close-only write could not be reconciled |
| Write only when the POST and read-back fit | `fd7662f` | A store with about 20 seconds left still wrote the day |
| Lock the free part of a partly occupied interval | `d5a7d1d` | A first import over one foreign lock created no block and no locks |
| A Minimo-labeled local reservation is busy unless Minimo shows the booking | `3d09e1e` | The labeled reservation left 16:00 open on Minimo; the planner had no overlap rule |
| Accept a staff mapping change that moves no imported or owned pair | `f39f4db` | Adding a stylist failed with `minimo_config_changed`. Moving the pair of an import or of an owned closure still refuses; the owned case fails when that check is removed |
| Reconcile by open slots | `036e9f4` | A reservation-only change returned `minimo_remote_changed` |
| Reconcile reserves only the next outbound attempt | `55fbeaf` | Reconcile moved the shared `next_attempt_at`, so inbound skipped its next run |

The unshipped 0062 migration gains `minimo_sync_state.staff_json` and `minimo_schedule_state.pending_snapshot_json` / `pending_owned_json`. The migration tests now expect those columns, and the positional `INSERT` in one of them names its columns.

| Check | Result |
| --- | --- |
| `npx vitest run test/minimo- test/admin-minimo-sync.test.ts test/admin-external-blocks.test.ts test/admin-sync-recovery-atomic-external-block.test.ts test/sentry-hookup-scheduled.test.ts test/all-day-linked-cancellation.test.ts` | 15 files / 272 tests passed (253 before these fixes) |
| `npm run test:worker` | 7 files / 40 tests passed |
| `npm run typecheck` | Passed |
| `npm run knip` | Passed; existing configuration hints retained |
| `npm run test:unit` | 204 files / 4604 tests passed. A rerun after the record commit had two unrelated tests time out once under load (5 s), in `admin-recurring-preview-endpoint` and `settings-staff-self-deactivation`; both files then passed alone (12 and 18 tests) |
| `git diff --check` | Passed |

Node 24.22.3 with the installed dependencies. This stage includes no push, PR update, CI/Sonar run, remote migration, remote Wrangler command or deployment. The scale findings (catalogue reuse across segments, a day-ordered cursor, IDs added behind the cursor, staff moves of imports) and the low findings remain for the next stage. Independent review of these fixes is pending.

## Remaining review fixes against 7729a22

Date: 2026-11-30 (Asia/Tokyo). Branch `minimo-rebase-20261130`, continuing from `1bebfa1`. These fix the remaining confirmed findings of the same review (P017): the scale findings and the low ones. Each fix has its own commit. Its new or changed test failed against the code before the fix, for the reason shown, and passes after the smallest change. Two changes keep behavior and have no failing test before them; the table says what pins them instead. All provider calls in these tests are synthetic; no request went to any Minimo host.

| Fix | Commit | Before the fix |
| --- | --- | --- |
| Fold 0063 and 0064 into 0062 | `55ded97` | 0062 alone gave no `sweep_mode` column. The two upgrade tests and the native D1 back-fill step covered a state no database can reach (all three files arrive together) and are removed |
| Cap `inboundIntervalMinutes` at 20 | `47076ed` | 21 minutes was accepted, although outbound runs only within 20 minutes of a complete inbound pass |
| One supported store ID set | `a2c3f42` | No behavior change (the two lists were identical). A drift test checks that recovery accepts every configured store; it failed only because no shared set existed |
| Status lists unresolved days from today | `35160eb` | 400 stale past days pushed the current pending day past the 400-row cap, so it got no reconcile token |
| CSRF token only from the login page | `39a23a5` | A `base64(JSON).signature` cookie supplied the token and the login POST was sent. The session-cookie test now carries the token in the page |
| Cached session cookie checked by `validateCookie` | `9a38d1f` | No behavior change (the rules were identical). The constructor test now checks the `MinimoClientError` `invalid_session` contract; the literal fix without the `try`/`catch` fails it with `Invalid Minimo session` |
| Outbound time only for stores that will run | `be65282` | The only due store, sorted first, got a quarter of the time and ended partial after 3 of 31 days |
| Local errors keep the provider cooldown | `4759003` | A catalogue race or a day missing a mapped stylist moved `next_attempt_at` 30 minutes ahead and counted a failure, so inbound waited |
| Cron fails only for a failed store | `9708a06` | A partial sweep with `minimo_write_review_required` and a paused provider rejected the tick. The old test pinned that rejection and now expects a Sentry event; a failed store still rejects |
| Follow a booking moved to another mapped stylist | `fcb1117`, tests `67459e8` | A same-time move stayed `minimo_reservation_unresolved` on the old resource, a move onto taken time reported no conflict, and a cancellation naming the other stylist released nothing. `67459e8` adds a cancelled import reactivated under the other stylist and a preview move; both fail against the code before `fcb1117`. Unmapped stylists and a same-stylist resource remap still refuse (guards) |
| Read the catalogue once per inbound pass | `00a5183` | The resumed segment read the catalogue again, and a 31-page catalogue timed out as `aborted` behind the provider cooldown. Guards show that a booking added during a pass waits for the next pass and that entries saved over an hour ago restart the pass; the hour guard fails when the bound is removed |
| Work through a pass in day order | `8bdbf81` | 60 bookings on 30 days read 60 day schedules; now at most 31 |

The unshipped 0062 now creates every `minimo_sync_state` column directly, including the new `inbound_pass_json`, and no longer has follow-up migrations. The retained-booking order by block start has no dedicated test.

| Check | Result |
| --- | --- |
| `npx vitest run test/minimo- test/admin-minimo-sync.test.ts test/admin-external-blocks.test.ts test/admin-sync-recovery-atomic-external-block.test.ts test/sentry-hookup-scheduled.test.ts test/all-day-linked-cancellation.test.ts` | 15 files / 290 tests passed (272 before P017; two removed upgrade tests and 20 added) |
| `npm run test:worker` | 7 files / 40 tests passed |
| `npm run typecheck` | Passed |
| `npm run knip` | Passed; existing configuration hints retained |
| `npm run test:unit` | 204 files / 4622 tests passed |
| `git diff --check` | Passed |

These checks ran at `67459e8`; the record commit after it changes only documentation.

A persistent local error now fails the store's run at every inbound interval: a synthetic salon change gave `failed` / `minimo_config_changed` on four 10-minute ticks in a row, where the provider cooldown had given failed, skipped, skipped, failed. Because only a failed store fails the cron tick, such an error keeps the shared monitor red until it is resolved. (P018 reports such review-waiting errors as attention instead; see "Review fixes against 77b4212".)

Node 24.22.3 with the installed dependencies. This stage includes no push, PR update, CI/Sonar run, remote migration, remote Wrangler command or deployment. Independent review of P016 and P017 is pending.

## Review fixes against 77b4212

Date: 2026-11-30 (Asia/Tokyo). Branch `minimo-rebase-20261130`, continuing from `a54cf23`. A four-reviewer review (OCR, code-review, CodeRabbit CLI, ponytail) of `77b4212..a54cf23` confirmed ten findings, left four uncertain and refuted eleven (P018). Each fix has its own commit. Its new or changed test failed against the code before the fix, for the reason shown, and passes after the smallest change. Two changes keep behavior; the table says what pins them instead. All provider calls in these tests are synthetic; no request went to any Minimo host.

| Fix | Commit | Before the fix |
| --- | --- | --- |
| A server error takes the store's cooldown | `6bf4739` | A 503 on a read gave `invalid_response`, and on the login page `auth_failed`; both set `paused_reason`, which stops every store until a system_admin resumes. A 503 challenge page without the `cf-mitigated` header stays a challenge hold |
| A Minimo-labeled reservation counts only where a booking covers it | `24a691f` | A local 13:00–15:00 JST reservation labeled `minimo`, with a 13:00–13:30 Minimo booking, left Minimo's 14:00 open (closed 0). Now 14:00 closes and 12:30, which reaches only the covered half hour, stays open |
| Release an earlier conflicted destination | `04514d8` | After two conflicted moves, the first destination's 17 free slots stayed locked: 52 locks instead of 35, and no released history |
| Keep checking an import that holds a future lock | `7213d93` | After a conflicted move to the next day, the block's stored end passed and Minimo cancelled the booking: cancelled 0, and the next day's 17 locks stayed |
| A cancelled or ended import follows an accepted remap | `18b7dc9` | After a stylist with only a cancelled import was moved to a second calendar, the re-confirmed booking was a `mapping_changed` conflict with no lock on that calendar |
| A change seen only before a write does not block the day | `9282fe6` | A cancelled reservation that appeared between the two reads of a day with an owned closure blocked the day, so the next run worked close-only and left its new closure unowned |
| A review-waiting local error is attention | `9f819ab` | `minimo_config_changed`, `minimo_staff_missing`, `minimo_catalogue_too_large` and `minimo_resource_invalid` ended as failed and failed the cron tick. Their four existing tests now expect attention; a deactivated calendar gets its own test |
| Tests for the salon-change and pending-ownership refusals | `b843218` | No behavior change. Each new test fails when its check is removed: the accepted salon change logs in to the other salon (`auth_failed`), and the accepted move reaches the pending day (`minimo_write_review_required`) |
| No outbound attempt time from the first inbound insert | `b0eef58` | A store whose first inbound pass threw had `last_attempt_at` set, although outbound never ran |
| Local-failure columns picked in code | `eb32df5` | No behavior change; the inbound and outbound local-failure tests pin the row values |
| A menu check out of the store's time is partial | `6315cc9` | A store left with 15 seconds for two 9-second menu reads failed with `aborted`, a provider error: one failure counted and the shared cooldown moved 30 minutes |
| Report an outbound sweep that stalls twice in a row | `8dc40ae` | Two runs in a row deferred the same changed day (partial, no date completed) and reported nothing |
| Keep a resumed sweep's error when its menu check runs out of time | `c1e2be4` | Found in self-review of `6315cc9`: a resumed sweep carrying `minimo_write_review_required` whose menu check ran out of time returned partial with no error and wrote `last_error` NULL |
| Leave catalogue rows dated before yesterday out of a pass | `583a372` | A pass read the schedules of 2026-09-27 and 2026-09-28 for visits still listed as confirmed; now only yesterday's, 2026-09-28 |
| A resumed segment without progress keeps the saved time | `5981032` | A segment that stopped before its first entry moved the pass's saved time from 00:00:30 to 00:11:02 |

The unshipped 0062 gains `minimo_sync_state.outbound_stalls`, and the migration test expects it.

Uncertain findings:

- Starvation of a store whose outbound share stays below a write (`sync.ts:223`) held in part. Synthetic multi-tick runs outside the test suite used four stores with 20 mapped stylists each, one request per second and ten-minute ticks. At `a54cf23`, with 26 booked days per store (inbound passes of about 30 seconds), menu checks ran out of the store's time and failed as `aborted` on ticks 5, 9 and 13 of 14 (numbered from 0), each time moving the provider cooldown, which also held inbound. With a 90-day window and 18 booked days, kyoto, sorted first, deferred the same changed day for five runs in a row with no error and wrote it after 70 minutes, once the other stores finished their sweeps. No run starved a store for good: every changed day was written within 70 minutes. After `6315cc9` and `8dc40ae` the same runs had no provider failure, and kyoto stalled for three runs, reported `minimo_outbound_stalled` on the second and third, and wrote the day after 50 minutes. The reviewer's other remedy, reading menus only when a sweep starts, was not adopted: the connection hash does not cover `maxDurationMinutes`, so a resumed sweep would miss a lowered maximum or a new longer menu, which weakens the duration guard for the rest of the sweep. These figures were measured on the slipped cadence: until `97b06b1`, inbound at the default 10 minutes ran only on every other tick, so outbound had whole runs in between (see "Cadence measurement" under the readiness audit).
- Past bookings in the catalogue (`inbound-poll.ts:59`): the logged-in check found the live account closing past visits (43 unfiltered rows in statuses 1, 10 and 12; the filter left 1), but nothing bounded the cost of a forgotten one, so `583a372` leaves rows dated before yesterday out.
- A resumed segment without progress (`inbound-poll.ts:145`): the trigger needs slow logins on every tick, but the code contradicted its own comment, so `5981032` keeps the saved time.
- A cookie change clearing the verified account (`client.ts:213`): not changed. Whether logged-in API responses set changing cookies is unknown, and comparing the whole cookie header may guard a salon switch (one login reaches three salons). The first preview run should count the account GETs per read.

| Check | Result |
| --- | --- |
| `npx vitest run test/minimo- test/admin-minimo-sync.test.ts test/admin-external-blocks.test.ts test/admin-sync-recovery-atomic-external-block.test.ts test/sentry-hookup-scheduled.test.ts test/all-day-linked-cancellation.test.ts` | 15 files / 306 tests passed (290 before P018; 16 added) |
| `npm run test:worker` | 7 files / 40 tests passed |
| `npm run typecheck` | Passed |
| `npm run knip` | Passed; existing configuration hints retained |
| `npm run test:unit` | 204 files / 4638 tests passed (4622 at `67459e8`; 16 added) |
| `git diff --check a54cf23..HEAD` | Passed |

These checks ran at `c1e2be4`; the record commits change only documentation. Node 24.22.3 with the installed dependencies. This stage includes no push, PR update, CI/Sonar run, remote migration, remote Wrangler command or deployment. Independent review of P016–P018 is pending.

## Review fixes against a54cf23

Delta review of `a54cf23..HEAD` (OCR, ponytail) confirmed two findings, fixed test-first (P019).

- A 5xx page over the read limit (1 MiB; 256 KiB on login) or not UTF-8 threw `body_too_large` or `invalid_response`, both holds, before the `server_error` classification. `request()` now maps a failed read of a 5xx body (not an abort or timeout) to `server_error`. An oversized 200 and an outgoing oversized body keep `body_too_large`. A page that cannot be read cannot be searched for challenge markup; only the `cf-mitigated` header still catches such a challenge. Transport test added.
- The stall code replaced a carried `sweep_error` in `last_error`. It now applies only when the run has no error; `outbound_stalls` still counts. Sync test extended. Not changed: a thrown run does not reset `outbound_stalls`, so stall, failure, stall counts as consecutive (the failure is reported separately).
- Refuted and not changed: editing unshipped migration 0062 (no database has applied it), and `reviewCodes` being a subset of `safeCodes`.

## Readiness audit fixes against 13a53f6

Date: 2026-12-04 (Asia/Tokyo). Branch `minimo-rebase-20261130`, continuing from `3552b54` (`13a53f6` plus a merge of public main `b5ec140`, which changes no Minimo file). A read-only readiness audit of `13a53f6` (six dimensions, each finding checked by a second agent, plus a panel of OCR, Codex, code-review, CodeRabbit and ponytail findings) confirmed the findings below (P020). Each fix has its own commit. Its new or changed test failed against the code before the fix, for the reason shown, and passes after the smallest change. The test-only commits name a deliberately broken implementation (not committed) that passed the old test and fails the new one. All provider calls in these tests are synthetic; no request went to any Minimo host. A review of the branch at `b3adda9` (OCR, Codex, code-review, CodeRabbit and ponytail findings, each checked against the code) confirmed four more and left one uncertain, which is adopted (the due allowance measured from the run's start, as the sync guide already said); all five are fixed the same way in the rows from `4b5a608` to `c9fb396`. A review of `b3adda9..1ee901e` (Codex and ponytail findings; OCR had reached its quota) found three more, all low, in the rows from `4524f56` to `1ca909a`; `cafcc0f` is a refactor that changes no behavior. A synthetic cadence measurement of `c25ff49` then found that, with inbound on every tick, four busy stores' outbound had no time to write; `8cb4b05` makes the default inbound interval 20 minutes (see "Cadence measurement").

| Fix | Commit | Before the fix |
| --- | --- | --- |
| A block's interval locks count only on its own resource | `f87dae8` | After a conflicted move to another stylist and back, 9 partial locks on each resource added up to the interval's 18, so the move back reported conflicts 0 and the first stylist stayed short |
| Release a booking moved to an unmapped stylist, then cancelled | `8e89f87` | The cancelled detail hit the unmapped-move guard: `minimo_reservation_unresolved` on every pass, block and locks kept until the end time. A confirmed detail on an unmapped stylist is still held |
| Save the inbound cursor once per entry | `f394e90` | A five-entry pass wrote the cursor 12 times (two fenced batches per entry); now 7 |
| Staff-pair order independent of input order | `0465ad5` | The composed and decomposed forms of `é`, which `localeCompare` ties, gave a different connection hash in each input order |
| Discovery fixtures without hidden conflicts | `5eccaf0` | Two bookings on each day shared a stylist and time, so imports conflicted behind a row count of 60 (the last run ended in attention, not complete), and the added booking conflicted with an existing one (conflicts 1). Also covers a listed status-12 row with a cancelled detail |
| A body cut off mid-read is a network error | `19cf753` | A 200 whose body dropped mid-read gave `invalid_response`, a hold on every store. A fully read body that is not UTF-8 stays `invalid_response`. A cut-off POST answer still stops the client, so the day stays pending and the POST is not resent. A cut-off 5xx body is now `network_error` instead of `server_error` (the same cooldown) |
| `account_unavailable` only from the account check | `77b1f71` | A 404 on the login page or the login POST was reported as `account_unavailable` instead of `auth_failed` (both holds; only the reason was wrong) |
| One abort race per body | `402e354` | One promise joined 1001 races for a 1000-chunk body (a reaction kept per chunk); now 1 |
| Whole configuration error message | `9dcca47` | `toThrow(string)` matched a substring, so a message with appended input passed the no-disclosure tests |
| The transport test client records the account check | `2cfa6e1` | A client that sent six account GETs where no request is allowed passed `calls === 0` |
| A request cut off by the store's own time is partial | `fc12266` | A day read or a re-read before a write slower than the store's remaining time failed with `aborted`: a provider failure, the shared cooldown moved 30 minutes and the failure count rose. A POST cut off this way keeps its pending marker and is not resent; a full ten-second `timeout` stays a provider failure |
| Keep a fresh login's session after a non-restriction error | `85c0684` | Inbound stopping on `minimo_staff_missing` logged in again on every attempt (one credential POST per run). A restriction still discards the session |
| Record a first-run local failure before the state row exists | `c22228e` | A deactivated calendar on a store's first run wrote no row, so the operator status listed no store |
| Phases keep their interval under the ten-minute cron | `97b06b1` | With two seconds per request and a tick five seconds late, inbound ran on 2 of 4 ticks (interval 10 behaved as 20, outbound 30 as 40). The provider cooldown stays exact |
| Search a 401 or 429 page for a challenge | `5a5c15a` | A challenge page served as a 401 logged in again before stopping (`auth_failed`), and one served as a 429 took a plain cooldown instead of the hold. An unreadable 429 page keeps its rate-limit cooldown, and an unreadable 401 page the single re-login |
| Four sync and lease tests fail on the bugs they name | `37fae45` | The Retry-After test passed while ignoring Retry-After; 15 `every()` checks passed with no stores; the fence test passed with the check outside the batch; the uncertain-booking test passed with the locks deleted |
| An expired session's 401 login page is a plain 401 | `be8a814` | Found in review of `5a5c15a`: a 401 answered with the login form matched its empty reCAPTCHA badge placeholder and held every store instead of the single re-login |
| A 429 page's empty reCAPTCHA badge is ignored as on a 401 | `4b5a608` | A 429 (Retry-After 7200) answered with the login form, whose only match was the empty badge placeholder, was a `challenge` hold on every store instead of `rate_limited` with its cooldown. A badge with an iframe in it stays a challenge that keeps the 429's cooldown |
| Renew the store lease before each bookable-menu read | `94853e6` | With three stylists, a fresh login and the one re-login for the third, each request taking nine seconds, the third's 429 page stalled until the lease claimed at the start expired; the fenced failure write was rejected, so `rate_limited_until` stayed empty and `next_attempt_at` unchanged |
| An aborted outbound run counts toward the stall | `d85d0d8` | An outbound run that a cut-off request (`aborted`) ended without completing a date left `outbound_stalls` at 0, so repeated runs never reported `minimo_outbound_stalled`, and one that completed a date did not reset the count. The stall code now wins over `aborted`; other thrown failures still neither counted nor reset the stalls (an outbound local error resets them from `1ca909a`) |
| Honor the retry time of a row a first-run local failure created | `51dcada` | That row's NULL `sweep_mode` read as a mode change, so a tick one minute after a deactivated calendar's first-run failure, the calendar active again, ran the store (13 requests) before its recorded `next_inbound_at`. NULL appears only on such rows |
| Measure the due allowance from the run's start (uncertain in review, adopted) | `c9fb396` | A store checked 20 seconds into a run ran an inbound phase due 190 seconds after the run's start (4 requests), because the 180-second allowance was measured from its own check |
| An interval counts from the start of its run | `4524f56` | A run that started 15 seconds after its tick and swept 78 days at two seconds a request ended 168 seconds later; its next outbound time, counted from that end, fell 3 seconds past the next on-time run's window, so that tick skipped outbound (2 menu reads where 3 were due). The same held when a local error ended the sweep. A five-minute retry still counts from when its run stopped: it stays inside the next tick's window unless one run starts more than five minutes later in its tick than the next |
| One stall rule for both callers | `cafcc0f` | Refactor, no change in behavior: `finishStore` and the aborted-run path wrote the rule with different conditions. The existing stall tests pin the shared helper; three broken variants of it each fail one or two of them |
| An outbound local error resets the stall count | `1ca909a` | After a cut-off run with no date (count 1), an outbound local error (`minimo_staff_missing`) kept the count at 1, so the next such run would have reported `minimo_outbound_stalled` although the stalls were not in a row. A provider failure still leaves the count |
| Default inbound interval 20 minutes | `8cb4b05` | On the default intervals, four stores of 20 stylists with 26 booked days ran inbound on every tick (116 of each run's 180 seconds) and wrote none of their changed days within eight ticks: the new cadence test found no verified row and the slot still open for all four. At 20 all four are written and none reports `minimo_outbound_stalled`. The allowed range stays 10 to 20; the shared test fixture keeps the 10 its tests' timings assume |

Not changed, because the remedy changes documented behavior or needs the operator (P021):

- A day or booking that fails every time wedges the sweep cursor (`sync.ts:273`) or the inbound cursor (`inbound-poll.ts:154`), so later days are not processed. A per-day hold needs the client's stop latch on `duration_mismatch` to change.
- Retry-After has no ceiling, a 5xx Retry-After is ignored, and a store skipped for a long cooldown or as `inbound_not_ready` raises no event.
- A catalogue over 2000 rows, or one unparsable row, is `invalid_response`, a hold on every store, and recurs after resume. Any unlisted 4xx (408 and 425 included) is also a hold.
- Outbound divergence (spec item 6): any slot edit on a day with owned closures blocks the day until reconcile.
- A store removed from the configuration still blocks the others with its hold or cooldown; Minimo blocks have no release path while synchronization is off or held; admin cancellation refuses Google and system blocks as well (pinned by tests).
- `outbound.ts` sorts staff IDs with `localeCompare` alone; observed IDs are ASCII, so no tie occurs.
- An inbound segment that a cut-off request ends (`aborted`) records `inbound_error`, so outbound waits until the pass finishes (usually one tick); a segment that stops at its own five-second check holds it only through the 20-minute freshness rule, which at the default inbound interval of 20 applies on the tick the pass was due (see "Cadence measurement"). Holding availability writes is the conservative direction, and whether a time cut-off should hold them is the owner's decision (uncertain in the review of `b3adda9`).
- Whether to keep an inbound interval of 10 available for small stores, or to budget inbound time per run instead of by interval, is the operator's decision (see "Cadence measurement").

Unknown until a supervised preview (P015), which only reads: the login redirect and session cookie, the expired-session 401 body, the staff ID equality, reservation-ID reuse, the status meanings, and whether a booking that starts before midnight is listed on the next day (`schedule.ts:80`).

Unknown until a supervised apply run, which a preview never reaches (it ends before `postSchedule`): the POST status, and whether `POST /schedule` replaces a day's slots.

Unknown until the remote migration is observed: whether the remote D1 applies 0062 and its history row atomically. A preview does not show it; the preview is run after the migration, with synchronization off.

### Cadence measurement

`97b06b1` and `4524f56` keep each phase on its interval under the ten-minute cron, so inbound at the default 10 minutes ran on every tick instead of every other one. A synthetic replay outside the suite (the test fixture's database and clock, a fake Minimo; no request left the machine) measured what that leaves outbound. Four stores, each with 20 mapped stylists, every request taking one second, ten-minute ticks for 140 minutes from a settled start (every store's inbound pass and outbound sweep complete), then one local block per store that outbound must close with one POST, verified by read-back. A: a 30-day window and 26 booked days (an inbound pass of 29 requests); B: a 90-day window and 18 booked days (21 requests). Each cell gives, over the four stores, the minutes from the change to the writes, the stalled runs (partial without a date) out of all outbound runs, and the `minimo_outbound_stalled` reports:

| Scenario (changed day) | `3552b54`, default 10 | `c25ff49`, default 10 | Inbound 20 (`8cb4b05` default) |
| --- | --- | --- | --- |
| A, tomorrow | 51–70 min; 5/26; 0 | none written; 47/48; 43 | 31–50 min; 2/28; 0 |
| A, day 30 | 72–91 min; 12/31; 0 | none written; 38/48; 34 | 52–71 min; 11/33; 0 |
| B, tomorrow | 51–90 min; 7/32; 2 | none written; 46/48; 42 | 31–70 min; 5/37; 2 |
| B, day 90 | 92–132 min; 6/35; 0 | none written; 27/48; 24 | 72–112 min; 5/39; 0 |

Inbound ran on 7 of the 14 ticks at `3552b54` (10 behaving as 20), on all 14 at `c25ff49`, and on 7 at 20; `c25ff49` configured with 20 gave the A rows of the last column exactly. At `c25ff49` the passes took 116 (A) or 84 (B) of each run's 180 seconds, and outbound started for the four stores in the same order every tick, in A at 116, 122, 132 and 146 seconds: shares of 16, 19, 24 and 34 seconds, where a changed day at the sweep's cursor needs 48 (the account check, 20 menu reads, the day's read and re-read, then 25 for the POST and read-back). Kyoto and osaka completed no date. Over twelve hours at `c25ff49` one store wrote once in A, after a session expiry left three inbound passes partial and so shortened the next tick's inbound, and none in B; at `8cb4b05` all changes were written at the times above. At 20 those partial passes held two stores' outbound for that tick, because outbound needs a complete pass from the last 20 minutes. No run had a provider failure, and runs without request time wrote every change on the first tick outbound was due. The setup run ended 2 to 4 seconds after its tick, which put `3552b54`'s first outbound a tick later (30 behaving as 40); after a setup run taking no time it wrote 10 minutes earlier (41–60, 62–81, 41–80 and 82–122 minutes), so half of the gain over that column is this slip, and the other columns did not move. Derived from the code, not measured: after a local inbound error (a catalogue race, for instance) inbound retries after its interval, so at 20 the store's outbound waits about 20 minutes instead of 10. The 77b4212 figures above were measured on the slipped cadence.

| Check | Result |
| --- | --- |
| `npx vitest run test/minimo- test/admin-minimo-sync.test.ts test/admin-external-blocks.test.ts test/admin-sync-recovery-atomic-external-block.test.ts test/sentry-hookup-scheduled.test.ts test/all-day-linked-cancellation.test.ts` | 16 files / 336 tests passed (307 before P020; 29 added) |
| `npm run test:worker` | 7 files / 40 tests passed |
| `npm run typecheck` | Passed |
| `npx knip` | Passed; existing configuration hints retained |
| `npm run test:unit` | 207 files / 4720 tests passed (4691 before P020; 29 added) |
| `git diff --check 3552b54..HEAD` | Passed |

These checks ran at `8cb4b05` (at `1ca909a`: 15 files / 335 tests and 206 files / 4719 tests); the record commits after it change only documentation. Node 24.22.3 with the installed dependencies. This stage includes no remote migration, remote Wrangler command or deployment.

## Test strength check

Date: 2026-12-04 (Asia/Tokyo). Base `5bf9828` (P022). For each of the 21 fix commits of P020, one agent in its own worktree undid the fix's `src/` change and ran the Minimo node tests, tried one realistic near-miss of the fix, and read the fix's tests in depth. A second agent then built each claimed weakness as a wrong version of the code and ran every Minimo node test against it. All provider calls were synthetic.

| Check | Result |
|---|---|
| Undoing each fix | 21 of 21 failed at least one test, the fix's own test every time |
| Near-miss that passed every test | 15 of 21 commits |
| Claimed weaknesses run as wrong versions | 66 claims: 46 confirmed (every Minimo node test passed on the wrong version), 17 refuted, 3 uncertain |
| Pinned afterwards | 41 of the 46, in test-only commits (the last two: the outbound phase's due allowance and the inbound local-error retry counted from the run's start); each new assertion fails on its wrong version and passes on the code |
| Left as they are | 5: three wrong versions behave exactly like the code; one is the unreachable `inboundIntervalMinutes ?? MINIMO_DEFAULT_INBOUND_MINUTES` fallback (`parseMinimoConfig` always sets the field); one (a `network_error` takes the store's cooldown, not a provider pause) belongs in the state or sync tests |

## Platform limits

Date: 2026-12-04. Sources read that day: Workers limits (https://developers.cloudflare.com/workers/platform/limits/, modified 2026-11-25), D1 limits (https://developers.cloudflare.com/d1/platform/limits/, modified 2026-11-30), the `wrangler d1` commands page, and the installed wrangler 4.166.0.

| Limit | Finding |
|---|---|
| Wall time of a Cron Trigger invocation (15 minutes) | The run stops at 180 s (`RUN_MS`) and the task budget is 270 s. No risk. |
| CPU time (30 s by default; `wrangler.jsonc` sets no `limits.cpu_ms`) | Shared by every task of the `*/10` invocation. The sync mostly awaits I/O. Its CPU time was not measured. |
| Subrequests (10,000) and open connections (6) | Every Minimo request waits for the shared 1-second pacer, so one run makes at most about 181 fetches. The six connections are shared with the other tasks. |
| D1 queries per Worker invocation: 1000 on Workers Paid (a `batch()` counts as one) | Can be exceeded (P023). Counted with a wrapped D1 binding in synthetic runs of four stores with 20 stylists each, at one request per second as the pacer allows: the cadence fixture (30-day window, 26 booked days) peaks at 803 calls in one run; a heavy set (90-day window, 300 bookings per store) peaks at 2631 on its first imports (3 of 40 runs over 1000) and runs at 800-1047 afterwards. Inbound makes about 75-80 % of the calls: a cursor save and an existing-block read per booking, about 6 calls per imported booking. An unchanged outbound day costs about 8 calls (four availability reads), a day that writes about 20. The other tasks of the same invocation add to the count. When the limit is reached, D1 throws, and so does every later D1 call of the invocation. In `runStore` the `internal_error` result exists only in memory: the save of it (`recordMinimoLocalFailure`) is rejected too and its inner `catch` swallows that, then the lease release in `finally` throws, so the exception reaches the cron instead of a per-store result. The store lease (90 s) and the runner lease (210 s) expire on their own. Operators see the cron's exception (Sentry, the cron monitor), not an `internal_error` row in `minimo_sync_state`. |
| Remote `d1 migrations apply` | wrangler 4.166.0 sends the migration file and its `d1_migrations` INSERT as one `/query` request, and the documentation says a failing migration is rolled back. Not rehearsed on a remote database. |

## CodeRabbit review fixes against 57dfa9e

CodeRabbit's full review of 2026-12-04 left 25 threads. Each was checked against the code by its own agent (opus for the ones CodeRabbit marked major), and 19 held. Thread 6 is task P023 and stays open; the other 18 were fixed test first: each new or stronger test failed before its fix (or on the wrong version, for a test-only item) and passes after it.

| Thread | Defect | Test that failed before | Fix |
|---|---|---|---|
| thread 1 | authz matrix overstated manual-resolve rollback on any source change | none (doc only) | reworded row to match the `source != 'minimo'` guard |
| thread 2 | preview unknowns list included items a preview never reaches | none (doc only) | split into preview / apply / remote migration |
| thread 3 | recovery finally: a throwing store-lease release turned a committed resume into a 500 and left the runner lease held | keeps a committed resume and frees the runner lease when the store lease release fails (test/admin-minimo-sync.test.ts) | per-lease release with catch + safeCaptureException (src/admin/minimo-sync.ts) |
| thread 5 | Minimo sync ran on every cron in the shared branch, e.g. 3 19 * * * | runs Minimo sync only on the */10 cron (test/sentry-hookup-scheduled.test.ts) | cron gate on the minimo_sync task (src/index.ts) |
| thread 9 | An inbound pass skipped any booking whose observed time had ended, even when an active import was still retained, so a booking Minimo moved to an already-ended time kept its block on the stale time and the future locks there until that time passed. Limit: if another owner holds the ended time itself, the block keeps its stored interval and reports `minimo_inbound_conflict` on each pass | `frees an import's future locks when Minimo moves it to a time that has already ended` (both variants): after the 15:00 JST pass, 17 (conflicted first) or 18 future locks remained where 0 were expected | The early return applies only when no active block is in view (`inbound-poll.ts`); an ended booking is still not newly imported |
| thread 10 | A slot conflict committed the block and its partial locks in one fenced batch and the conflict's audit row in a second one, so a failure between them left the locks with no audit row | `commits a conflict's block and partial locks only together with its audit row` (a trigger aborts the conflict audit insert): the call rejected, but 1 Minimo block and its partial locks stayed | The idempotent audit insert (`syncConflictAudit`, shared with `recordSyncConflict`) joins the locks' batch in `conflictImport` |
| thread 11 | `applyReservation` returned before the cancellation branch when the booking's stylist had no mapping, so after an accepted removal of that stylist (stored end passed), a Minimo cancellation (detail 11/12) left the block active with its future locks from a conflicted move, and nothing could clear them | `releases an import's locks when Minimo cancels it after its stylist has left the mapping`: the run after the cancellation reported cancelled 0, with the block still active | A cancellation releases the stored block whatever the mapping; imports and moves still require one (`inbound.ts`) |
| thread 14 | slot read at JST 0100-01-01 could not be written back (Date.UTC maps year 99 to 1999) | transport: writes back every slot it reads, even one whose UTC year is below 100 | validate canonical UTC slot directly in formatMinimoDateTimeJst |
| thread 15 | marker write used up the store's time, POST never started, day stayed pending until reconcile | minimo-sync: undoes the pending marker when recording it uses up the store's time, so the next run writes the day | re-check WRITE_MS after markPending; undo the marker and end partial |
| thread 16 | an aborted request overwrote a carried sweep error in result and last_error | minimo-sync: keeps the error a sweep carries when a later request is cut off by the store's time | keep carried error on abort; pass aborted flag to recordMinimoLocalFailure |
| thread 17 | read-back failure test passed even without persisting rate_limited_until | persists a rate_limited response during read-back and stops later runs (strengthened) | test-only; asserts persisted state before the next run |
| thread 18 | fixture treated any unknown path as the schedule | transport: Minimo test fixture answers only the real schedule path | 404 for other paths |
| thread 19 | shared client let getSchedule's stored error hide a missing postSchedule identity check | identity: refuses ... before posting a schedule (fails with verifyAccount removed) | split into per-operation fresh-client cases |
| thread 21 | duplicate-id test rejected earlier on total mismatch, never reaching the duplicate check | reservations: rejects identity, paging and datetime mismatches (fails without duplicate check) | entities: 2 plus distinct-id control |
| thread 22 | 100 ms deadline also covered the account check, a flake source | runtime worker: aborts a stalled read-back body (fails with a 150 ms /accounts delay before the fix) | verify account first |
| thread 23 | lease expiry with no successor was untested | state: rejects a side effect from an owner whose lease expired, even with no successor | new case |
| thread 24 | held status 3/10 occupancy was not actually pinned (13:00 closed by the admin_block anyway) | minimo-sync: keeps syncing when a day reservation with status 3/10 has a readable time | cancel the block, assert held reservation alone keeps 13:00 closed |
| thread 25 | POST-401 test could not see /accounts or login requests | transport: never logs in again or resends a schedule POST after a 401 (fails when POST may reauthenticate) | assert the full sent sequence |
| review of e20c8f3 | The thread 9 fix still checked the ended time for conflicts. When another owner held a lock inside it, the move reached `conflictImport`: `INSERT OR IGNORE` locks were written on free past slots, the block kept its old interval and that interval's locks, and the pass reported `minimo_inbound_conflict`. After an unconflicted move that old interval lies ahead, so its future locks stayed and every pass repeated this. This lifts the limit recorded for thread 9 | `frees an import's future locks when Minimo moves it to a time that has already ended` (both variants, now with a foreign lock at 13:30 JST inside the ended time): the 15:00 JST pass reported conflicts 1, updated 0 and outcome `attention` | An ended destination skips the conflict query and takes no locks: one fenced batch (`writeImport` with no slots) releases the active block's locks, moves it to the ended interval and queues the Google upsert, and the next pass changes nothing (`inbound.ts`). An ended booking is still not newly imported, and a cancelled tombstone still returns early |
| review of 729433f | `formatMinimoDateTimeJst` called `toISOString()` on a `Date.parse` result before validating, so a malformed slot threw `RangeError: Invalid time value` instead of "Invalid Minimo schedule" | transport: rejects a malformed slot with the schedule error, not a RangeError from date arithmetic (`garbage`, and `2026-13-01T00:00:00.000Z`, which has the canonical shape but parses to NaN): got "Invalid time value" | check the canonical shape, then a finite time, before any `toISOString` (`schedule.ts`) |
| review of e4794a6 | The other reject branches of `formatMinimoDateTimeJst` were untested: a day that rolls over (30 February parses as 2 March), a time off the 5-minute grid, and a slot on another JST date | none (test only): transport "rejects a slot that rolls over, is off the 5-minute grid or falls on another JST date" passes on the code and fails when any one of the three checks is removed | test only |
| review of e4794a6 | `docs/minimo-four-store-sync.md` did not say that a Minimo cancellation of an active import under a same-stylist remap waits for the remap review (`mapping_changed`); only the "Not changed" note below did | none (doc only) | stated in the guide's import section; whether a cancellation should pass the gate stays with the owner |

Not changed:

- Thread 6 (D1 queries per Worker invocation): task P023, still open; the guide keeps preview and apply off until it is done.
- Thread 7 (a 5xx `Retry-After` is ignored): listed under "Not changed" above and left to the owner (P021).
- Thread 4 was wrong: a failed read before any write becomes the generic 500, like the function's other pre-write reads; `write_failed` would misreport it.
- Thread 8 was wrong: the uniform "Invalid Minimo configuration" message is pinned by tests and cannot echo the secrets the configuration holds.
- Thread 12 was wrong: staff IDs sort with `localeCompare` alone, as recorded under P021 (observed IDs are ASCII, so no tie occurs).
- Thread 13 was wrong: unmapped staff are written back unchanged, so an unknown status on them does not need to hold the day.
- Thread 20 was wrong: the unordered `LIMIT 1` returns the seed resource first (rowid order on the store index), so the tests compare two different resources.
- A Minimo cancellation of an import whose stylist is mapped to another resource than the block's waits for the remap review (mapping_changed) instead of releasing the block; that order is the remap review gate, and whether a cancellation should pass it is left to the owner.

## December 12 current-main follow-up

Migration 0069 is applied after 0068. Populated SQLite and native D1 checks exercise closure and Google references, the hot-path index and the lock-owner guard. A separate checkout of the previous application ran its original production code against the candidate schema (230 SQLite/Worker-logic and 20 workerd cases); its historical 0059→0060 test fixture was limited to migrations below 0060 to keep later migrations out of the earlier schema.

The four-store synthetic run imports 1,200 bookings across successive ticks with fewer than 600 Minimo D1 requests per tick. Native workerd verifies that the meter counts a D1 batch as a single request and passes its original bound statements to D1. The ordinary-cadence fixture verifies all four changed days are written in eight ticks. The shared cron's other tasks, live provider compatibility and staging preview remain to be verified before activation.

## Release review against the December 12 application

- Reviewed the replacement of the block table and the five closure triggers alongside the lock-owner guard. SQLite and workerd both exercise a populated upgrade, failure rollback, preservation of links, and two-way cancellation. The historical fixture stops at the migration it actually tests.
- The dedicated trigger stops Minimo competing with reminder and LINE jobs for the same invocation's D1 calls. The original ten-minute maintenance trigger and the daily jobs skip this sync. The operator adds the separate trigger in the deployment configuration.
- The new regressions failed on the old scheduler, transient-response handling and identifier order. The two covered Google-copy cases also failed by treating a complete manual copy as a conflict. Partial coverage, an unrelated event and removal of the copy are covered separately.
- Type checking, Knip, 606 targeted unit tests, 26 native Worker tests and a Wrangler dry-run build passed. Private setup and live rollout evidence stay in the operator's records.

## Review of e337ba7

Five new assertions reproduced two availability problems. A Minimo-labelled Google copy now follows the same per-slot remote coverage test as a locally entered Minimo booking. The import path still requires complete lock coverage. Pending approvals with no expiry or a future expiry stay busy. Expiry comparison uses the approval guard's Julian date conversion so SQLite timestamps and UTC ISO timestamps agree. The Minimo trigger and shared duration mismatch test are separate from cron dispatch and recovery decisions.

## Final availability review

The pre-POST check now includes edits during marker persistence. If the lease was lost, the pending day still requires an explicit operator read. A schedule matching an uncertain plan cannot grant new reopening rights. A new connection must complete its own inbound pass. Regression tests cover these cases, an interrupted pass after a conflict, byte-bounded cursors, read failures carrying a provider cooldown, and isolated lease release failures. The high-volume test checks the inbound query budget directly, with independent time for SQLite fixtures on a loaded runner.
