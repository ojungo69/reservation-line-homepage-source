import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import type { AdminUser } from "../src/admin/access";
import { listAdminExternalBlocks } from "../src/admin/operations";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// The JSON functions of specs/034-calendar-memos on D1 itself: an overlapping Google event cannot be made by hand on
// staging. The cases are in calendar-memos.test.ts, on the node:sqlite stand-in.
const CALENDAR_ID = "calendar-memos@example.invalid";
const DAY = "2026-06-01";
const utc = (time: string) => new Date(`${DAY}T${time}:00+09:00`).toISOString();
const devSeed = import.meta.glob<string>("../seeds/dev.sql", { eager: true, query: "?raw", import: "default" });

beforeAll(async () => {
  const run = (sql: string) => env.DB.batch(migrationStatements(sql).map((statement) => env.DB.prepare(statement)));
  for (const name of Object.keys(hotPathMigrations).sort((a, b) => a.localeCompare(b))) await run(hotPathMigrations[name]);
  await run(Object.values(devSeed)[0]);
  await env.DB.batch([
    env.DB.prepare("UPDATE stores SET google_calendar_id = ? WHERE id = 'kyoto'").bind(CALENDAR_ID),
    env.DB.prepare("INSERT INTO customers (id, display_name, block_status) VALUES ('memo-customer', 'Fixture', 'active')"),
    env.DB.prepare(
      `INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes, idempotency_key)
       VALUES ('memo-booking', 'kyoto', 'service_kyoto_default_60', 'memo-customer', 'resource_kyoto_calendar', 'admin', 'confirmed', ?, ?, 60, 'memo-booking')`
    ).bind(utc("12:00"), utc("13:00")),
    env.DB.prepare(
      `INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
       VALUES ('memo-lock', 'kyoto', 'resource_kyoto_calendar', ?, 'reservation', 'memo-booking', 'confirmed')`
    ).bind(utc("12:55"))
  ]);
});

let jobs = 0;
const importEvent = async (over: Record<string, unknown>) => {
  await env.DB.prepare(
    `INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
     VALUES (?, 'kyoto', ?, 'full_reconcile', 'queued', '2026-05-09T00:00:00.000Z', ?)`
  ).bind(`memo-job-${++jobs}`, CALENDAR_ID, `memo-dedupe-${jobs}`).run();
  const item = {
    id: "memo-event", etag: `etag-${jobs}`, status: "confirmed", updated: "2026-05-30T00:00:00.000Z",
    start: { dateTime: utc("12:55") }, end: { dateTime: utc("15:00") }, ...over
  };
  const result = await processDueGoogleCalendarImportJobs({
    db: env.DB,
    env: {
      GOOGLE_SERVICE_ACCOUNT_EMAIL: "calendar-sync@example.iam.gserviceaccount.com",
      GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "unused", LINE_OPERATIONS_USER_IDS: "", GOOGLE_DRIFT_ALERT_LIVE: "false"
    },
    accessTokenProvider: async () => "token",
    fetcher: (async () => Response.json({ items: [item], nextSyncToken: `sync-${jobs}` })) as unknown as typeof fetch,
    now: () => 1_800_000_000_000
  });
  expect(result).toMatchObject({ succeeded: 1, failed: 0 });
};
const memos = async () => {
  const result = await listAdminExternalBlocks({ db: env.DB, admin: { id: "admin-1", role: "owner", store_id: null } as AdminUser, from: DAY, to: DAY, status: "active" });
  if (!result.ok) throw new Error(result.reason);
  return result.memos;
};

it("names, refreshes, lists and drops a memo on D1", async () => {
  await importEvent({ summary: "時間の相談" });
  const [first] = await memos();
  expect(first).toMatchObject({ storeId: "kyoto", title: "時間の相談", startAt: utc("12:55"), endAt: utc("15:00") });

  await importEvent({ summary: "時間の相談（済）", end: { dateTime: utc("14:00") } });
  expect(await memos()).toEqual([{ ...first, title: "時間の相談（済）", endAt: utc("14:00") }]);

  // One row that is not JSON does not fail the read of the others.
  await env.DB.prepare(
    `INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, source_type, status, google_safe_snapshot_json)
     VALUES ('memo-broken', 'kyoto', ?, 'broken', 'unknown', 'conflict', 'invalid-json')`
  ).bind(CALENDAR_ID).run();
  expect(await memos()).toHaveLength(1);

  await importEvent({ status: "cancelled" });
  expect(await memos()).toEqual([]);
});
