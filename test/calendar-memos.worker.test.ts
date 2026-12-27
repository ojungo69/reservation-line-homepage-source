import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import type { AdminUser } from "../src/admin/access";
import { listAdminExternalBlocks } from "../src/admin/operations";
import { memoTimesStatement } from "../src/google/calendar-memos";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// The SQL of specs/034-calendar-memos and specs/035-calendar-moves on D1 itself: an overlapping Google event cannot be
// made by hand on staging. The cases are in calendar-memos.test.ts, on the node:sqlite stand-in.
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
    env.DB.prepare(
      `INSERT INTO calendar_auth_connections (id, store_id, provider, calendar_id, service_account_email, status)
       VALUES ('auth', 'kyoto', 'google', ?, 'calendar-sync@example.iam.gserviceaccount.com', 'active')`
    ).bind(CALENDAR_ID),
    env.DB.prepare(
      `INSERT INTO google_calendar_channels (id, store_id, calendar_auth_connection_id, calendar_id, channel_id, resource_id, channel_token_hash, sync_token, sync_query_version, status)
       VALUES ('channel', 'kyoto', 'auth', ?, 'channel-test', 'resource-test', 'unused', 'sync-0', 1, 'active')`
    ).bind(CALENDAR_ID),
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
// The last plan Google was given, which it also answers with when asked for that plan alone.
let google: Record<string, unknown> = {};
const importEvent = async (over: Record<string, unknown> | null, now = 1_800_000_000_000) => {
  await env.DB.prepare(
    `INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
     VALUES (?, 'kyoto', ?, ?, 'queued', '2026-05-09T00:00:00.000Z', ?)`
  ).bind(`memo-job-${++jobs}`, CALENDAR_ID, over ? "full_reconcile" : "cron_incremental", `memo-dedupe-${jobs}`).run();
  if (over) google = {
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
    fetcher: (async (url: string) => Response.json(url.endsWith(`/events/${String(google.id)}`)
      ? google : { items: over ? [google] : [], nextSyncToken: `sync-${jobs}` })) as unknown as typeof fetch,
    now: () => now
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

it("gives up the time a plan left, reads the memo as busy time, and takes it in once that is free, on D1", async () => {
  const dayBefore = Date.parse("2026-05-31T00:00:00.000Z");
  const plan = (from: string, to: string) => importEvent({ id: "moved-event", summary: "Minimo 相談", start: { dateTime: utc(from) }, end: { dateTime: utc(to) } }, dayBefore);
  const block = () => env.DB.prepare(
    `SELECT start_at, end_at, (SELECT COUNT(*) FROM slot_locks WHERE owner_id = external_blocks.id) AS locks
     FROM external_blocks WHERE google_event_id = 'moved-event' AND status = 'active'`
  ).first();
  await plan("14:00", "16:00");
  await plan("11:00", "15:00");
  expect(await block()).toEqual({ start_at: utc("14:00"), end_at: utc("15:00"), locks: 12 });
  expect((await memoTimesStatement(env.DB, { from: utc("00:00"), to: utc("23:55"), storeId: "kyoto" }).all()).results).toEqual([
    { resourceId: "resource_kyoto_calendar", startAt: utc("11:00"), endAt: utc("15:00"), minimoOrigin: 1 }
  ]);
  await env.DB.prepare("DELETE FROM slot_locks WHERE id = 'memo-lock'").run();
  await importEvent(null, dayBefore);
  expect(await block()).toEqual({ start_at: utc("11:00"), end_at: utc("15:00"), locks: 48 });
  expect(await memos()).toEqual([]);
});

it("lets two stores hold one event of Google, each only once, and no Minimo booking the event that they hold, on D1", async () => {
  const hold = (id: string, store: string, source = "google_calendar") => env.DB.prepare(
    `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status, google_event_id, minimo_reservation_id, minimo_staff_id)
     SELECT ?1, ?2, id, ?3, ?4, ?5, 'cancelled', 'shared-event', CASE ?3 WHEN 'minimo' THEN ?1 END, CASE ?3 WHEN 'minimo' THEN 'staff' END
     FROM store_resources WHERE store_id = ?2 LIMIT 1`
  ).bind(id, store, source, utc("20:00"), utc("21:00")).run();
  await hold("shared-kyoto", "kyoto");
  await hold("shared-osaka", "osaka");
  await expect(hold("shared-again", "osaka")).rejects.toThrow("UNIQUE constraint failed");
  await expect(hold("shared-minimo", "nagoya", "minimo")).rejects.toThrow("minimo_event_id_taken");
});
