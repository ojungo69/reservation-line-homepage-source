import { expect, it, onTestFinished } from "vitest";
import { processDueCalendarSyncJobs } from "../src/google/calendar-sync";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";
import { applyInboundDay } from "../src/minimo/inbound";
import type { MinimoReservation } from "../src/minimo/schedule";
import { claimStoreLease } from "../src/minimo/state";
import { createMigratedSqliteD1 } from "./helpers/sqlite-d1";

const booking = { id: "booking", staffId: "stylist", status: "confirmed" as const,
  startAt: "2027-05-02T01:00:00.000Z", endAt: "2027-05-02T02:00:00.000Z" };

async function losePostResponse() {
  const d1 = createMigratedSqliteD1();
  const { sqlite } = d1;
  onTestFinished(() => sqlite.close());
  sqlite.exec("UPDATE stores SET google_calendar_id='calendar-a@example.invalid' WHERE id='kyoto'");
  const db = d1 as unknown as D1Database;
  const now = () => Date.parse("2027-05-01T00:00:00Z");
  const staff = { rimaUserId: booking.staffId, resourceId: "resource_kyoto_calendar", maxDurationMinutes: 60 };
  const account = { storeId: "kyoto", salonId: "test", password: "unused", intervalMinutes: 30, staff: [staff] };
  const lease = (await claimStoreLease(db, account.storeId, [staff.resourceId], now()))!;
  const apply = (row: MinimoReservation) => applyInboundDay(db, account, {
    date: "2027-05-02", entries: [{ staffId: row.staffId, openSlots: [], reservations: [row] }]
  }, lease, "apply", now);
  const sync = { db, now, accessTokenProvider: async () => "test", env: {
    GOOGLE_SERVICE_ACCOUNT_EMAIL: "unused", GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "unused",
    GOOGLE_DRIFT_ALERT_LIVE: "false", LINE_OPERATIONS_USER_IDS: ""
  } };

  expect(await apply(booking)).toMatchObject({ imported: 1 });
  const blockId = sqlite.prepare("SELECT id FROM external_blocks").get()!.id;
  const eventsPath = "/calendar/v3/calendars/calendar-a%40example.invalid/events";
  const writes: { method: string; path: string; updates: string | null; match: string | null }[] = [];
  let remote: Record<string, unknown> | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (url.pathname === eventsPath) return Response.json({ items: remote ? [remote] : [] });
      if (!remote || url.pathname !== `${eventsPath}/${remote.id}`) return new Response(null, { status: 404 });
      // Only a fresh event read supplies the revision accepted for the next write.
      return Response.json({ ...remote, etag: '"checked"', attendees: [] });
    }
    writes.push({ method, path: url.pathname, updates: url.searchParams.get("sendUpdates"),
      match: new Headers(init?.headers).get("If-Match") });
    if (method === "DELETE") {
      remote = undefined;
      return new Response(null, { status: 204 });
    }
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (method === "POST") {
      remote = { ...payload, id: payload.id ?? "generated", status: "confirmed", etag: '"original"',
        summary: "ミニモ予約（自動連携）｜架空メニュー｜架空 花子", updated: "2027-05-01T00:00:00Z" };
      throw new Error("lost response after creation");
    }
    remote = { ...remote, ...payload, etag: '"moved"', updated: "2027-05-01T00:00:01Z" };
    return Response.json(remote);
  };

  const flush = (delayMs = 0) => processDueCalendarSyncJobs({ ...sync, fetcher, now: () => now() + delayMs });
  expect(await flush()).toMatchObject({ failed: 1 });
  expect(sqlite.prepare("SELECT status FROM calendar_sync_jobs").get()?.status).toBe("retryable");
  const original = structuredClone(remote);
  const eventId = original?.id;
  expect(remote).toMatchObject({ visibility: "private", start: { dateTime: booking.startAt },
    extendedProperties: { private: { app: "reservation-line-homepage", owner_type: "external_block",
      store_id: "kyoto", external_block_id: blockId } } });
  expect(remote).not.toHaveProperty("attendees");
  expect(eventId).toMatch(/^mn01[0-9a-f]{32}$/);
  expect(sqlite.prepare("SELECT google_event_id FROM minimo_calendar_creations").get()?.google_event_id).toBe(eventId);
  sqlite.exec(`INSERT INTO calendar_auth_connections (id, store_id, calendar_id, status)
      VALUES ('auth', 'kyoto', 'calendar-a@example.invalid', 'active');
    INSERT INTO google_calendar_channels (id, store_id, calendar_auth_connection_id, calendar_id, channel_id,
      resource_id, channel_token_hash, sync_token, sync_query_version, status)
      VALUES ('channel', 'kyoto', 'auth', 'calendar-a@example.invalid', 'test', 'resource', 'hash', 'before', 1, 'active');`);
  const importOriginal = async (nextSyncToken: string) => {
    sqlite.prepare(`INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
      VALUES (?, 'kyoto', 'calendar-a@example.invalid', 'push', 'queued', '2027-05-01T00:00:00.000Z', ?)`)
      .run(nextSyncToken, nextSyncToken);
    expect(await processDueGoogleCalendarImportJobs({ ...sync,
      fetcher: async () => Response.json({ items: [original], nextSyncToken })
    })).toMatchObject({ succeeded: 1, failed: 0 });
    expect(sqlite.prepare("SELECT sync_token FROM google_calendar_channels").get()?.sync_token).toBe(nextSyncToken);
  };
  const checkPrivacy = () => {
    for (const table of ["external_blocks", "google_calendar_events", "google_calendar_event_history",
      "google_calendar_conflicts", "minimo_calendar_creations", "audit_logs"]) {
      expect(JSON.stringify(sqlite.prepare(`SELECT * FROM ${table}`).all()), table).not.toMatch(/架空メニュー|架空 花子/);
    }
  };
  const checkRecovery = (method: "PATCH" | "DELETE") => {
    expect(writes).toEqual([
      { method: "POST", path: eventsPath, updates: "none", match: null },
      { method, path: `${eventsPath}/${eventId}`, updates: "none", match: '"checked"' }
    ]);
    expect(sqlite.prepare("SELECT 1 FROM minimo_calendar_creations").get()).toBeUndefined();
    expect(sqlite.prepare("SELECT 1 FROM notification_jobs").get()).toBeUndefined();
    checkPrivacy();
  };
  return { sqlite, blockId, eventId, apply, flush, importOriginal, checkPrivacy, checkRecovery, remote: () => remote };
}

it("keeps a moved Minimo booking when Google echoes a lost POST before and after PATCH", async () => {
  const { sqlite, blockId, eventId, apply, flush, importOriginal, checkPrivacy, checkRecovery, remote } = await losePostResponse();
  const moved = { ...booking, startAt: "2027-05-02T03:00:00.000Z", endAt: "2027-05-02T04:00:00.000Z" };
  expect(await apply(moved)).toMatchObject({ updated: 1 });
  const moveJob = sqlite.prepare("SELECT id FROM calendar_sync_jobs WHERE status = 'queued' AND google_action = 'upsert'").get()!.id;
  await importOriginal("early");
  expect(sqlite.prepare(`SELECT count(*) AS total, sum(slot_at >= ? AND slot_at < ? AND owner_id = ?) AS current
    FROM slot_locks`).get(moved.startAt, moved.endAt, blockId)).toEqual({ total: 12, current: 12 });
  expect(sqlite.prepare("SELECT id, source, start_at, end_at FROM external_blocks").all()).toEqual([
    { id: blockId, source: "minimo", start_at: moved.startAt, end_at: moved.endAt }
  ]);
  checkPrivacy();
  expect(sqlite.prepare("SELECT google_event_id FROM google_calendar_event_history").get()?.google_event_id).toBe(eventId);
  expect(sqlite.prepare("SELECT google_event_id FROM minimo_calendar_creations").get()?.google_event_id).toBe(eventId);
  expect(await flush()).toMatchObject({ succeeded: 1 });
  const checkLedger = () => expect(sqlite.prepare(`SELECT google_event_id, external_block_id, google_etag, google_updated_at, status,
      json_extract(google_safe_snapshot_json, '$.start_at') AS start_at,
      json_extract(google_safe_snapshot_json, '$.end_at') AS end_at FROM google_calendar_events`).all()).toEqual([
    { google_event_id: eventId, external_block_id: blockId, google_etag: '"moved"', google_updated_at: "2027-05-01T00:00:01Z",
      status: "active", start_at: moved.startAt, end_at: moved.endAt }
  ]);
  checkLedger();
  await importOriginal("late");
  checkLedger();
  expect(sqlite.prepare("SELECT 1 FROM google_calendar_conflicts").get()).toBeUndefined();
  // The original job's retry window has passed. A successful move must not cause another write.
  expect(sqlite.prepare("SELECT 1 FROM calendar_sync_jobs WHERE status <> 'succeeded'").get()).toBeUndefined();
  expect(await flush(180_000)).toMatchObject({ processed: 0, failed: 0 });
  expect(sqlite.prepare("SELECT calendar_sync_job_id FROM google_calendar_outbound_writes").all()).toEqual([
    { calendar_sync_job_id: moveJob }
  ]);
  expect(remote()).toMatchObject({ id: eventId, start: { dateTime: moved.startAt }, end: { dateTime: moved.endAt } });
  expect(sqlite.prepare("SELECT google_event_id FROM external_blocks").all()).toEqual([{ google_event_id: eventId }]);
  checkLedger();
  checkRecovery("PATCH");
});

it("keeps a cancelled Minimo event deleted when its first Google echo arrives after DELETE", async () => {
  const { sqlite, blockId, eventId, apply, flush, importOriginal, checkRecovery } = await losePostResponse();
  expect(await apply({ ...booking, status: "cancelled", startAt: null, endAt: null })).toMatchObject({ cancelled: 1 });
  expect(sqlite.prepare("SELECT 1 FROM google_calendar_events").get()).toBeUndefined();
  expect(await flush()).toMatchObject({ succeeded: 1, failed: 0 });
  const checkDeleted = () => expect(sqlite.prepare(
    "SELECT google_event_id, external_block_id, status FROM google_calendar_events"
  ).all()).toEqual([{ google_event_id: eventId, external_block_id: blockId, status: "deleted" }]);
  checkRecovery("DELETE");
  checkDeleted();
  await importOriginal("after-delete");
  expect(await flush(180_000)).toMatchObject({ failed: 0 });
  checkDeleted();
  expect(sqlite.prepare("SELECT id, source, status FROM external_blocks").all()).toEqual([
    { id: blockId, source: "minimo", status: "cancelled" }
  ]);
  expect(sqlite.prepare("SELECT 1 FROM slot_locks").get()).toBeUndefined();
  checkRecovery("DELETE");
});
