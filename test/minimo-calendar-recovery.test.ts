import { expect, it, onTestFinished } from "vitest";
import { processDueCalendarSyncJobs } from "../src/google/calendar-sync";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";
import { applyInboundDay } from "../src/minimo/inbound";
import { pollMinimoInbound } from "../src/minimo/inbound-poll";
import type { MinimoReservationIndex } from "../src/minimo/reservations";
import type { MinimoReservation } from "../src/minimo/schedule";
import { claimStoreLease } from "../src/minimo/state";
import { createMigratedSqliteD1 } from "./helpers/sqlite-d1";

const booking = { id: "booking", staffId: "stylist", status: "confirmed" as const,
  startAt: "2027-05-02T01:00:00.000Z", endAt: "2027-05-02T02:00:00.000Z" };

async function createBooking(loseResponse: boolean) {
  const d1 = createMigratedSqliteD1();
  const { sqlite } = d1;
  onTestFinished(() => sqlite.close());
  sqlite.exec("UPDATE stores SET google_calendar_id='calendar-a@example.invalid' WHERE id='kyoto'");
  const db = d1 as unknown as D1Database;
  let clock = Date.parse("2027-05-01T00:00:00Z");
  const now = () => clock;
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
      if (loseResponse && writes.length === 1) throw new Error("lost response after creation");
      return Response.json(remote);
    }
    remote = { ...remote, ...payload, etag: '"moved"', updated: "2027-05-01T00:00:01Z" };
    return Response.json(remote);
  };

  const flush = (delayMs = 0) => {
    clock += delayMs;
    return processDueCalendarSyncJobs({ ...sync, fetcher });
  };
  expect(await flush()).toMatchObject(loseResponse ? { failed: 1 } : { succeeded: 1 });
  expect(sqlite.prepare("SELECT status FROM calendar_sync_jobs").get()?.status).toBe(loseResponse ? "retryable" : "succeeded");
  const original = structuredClone(remote);
  const eventId = original?.id;
  expect(remote).toMatchObject({ visibility: "private", start: { dateTime: booking.startAt },
    extendedProperties: { private: { app: "reservation-line-homepage", owner_type: "external_block",
      store_id: "kyoto", external_block_id: blockId } } });
  expect(remote).not.toHaveProperty("attendees");
  expect(eventId).toMatch(/^mn01[0-9a-f]{32}$/);
  const link = loseResponse ? "minimo_calendar_creations" : "external_blocks";
  expect(sqlite.prepare(`SELECT google_event_id FROM ${link}`).get()?.google_event_id).toBe(eventId);
  sqlite.exec(`INSERT INTO calendar_auth_connections (id, store_id, calendar_id, status)
      VALUES ('auth', 'kyoto', 'calendar-a@example.invalid', 'active');
    INSERT INTO google_calendar_channels (id, store_id, calendar_auth_connection_id, calendar_id, channel_id,
      resource_id, channel_token_hash, sync_token, sync_query_version, status)
      VALUES ('channel', 'kyoto', 'auth', 'calendar-a@example.invalid', 'test', 'resource', 'hash', 'before', 1, 'active');`);
  const pull = async (nextSyncToken: string, item = original, reason: "push" | "full_reconcile" = "push") => {
    sqlite.prepare(`INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
      VALUES (?, 'kyoto', 'calendar-a@example.invalid', ?, 'queued', '2027-05-01T00:00:00.000Z', ?)`)
      .run(nextSyncToken, reason, nextSyncToken);
    expect(await processDueGoogleCalendarImportJobs({ ...sync,
      fetcher: async () => Response.json({ items: [item], nextSyncToken })
    })).toMatchObject({ succeeded: 1, failed: 0 });
    expect(sqlite.prepare("SELECT sync_token FROM google_calendar_channels").get()?.sync_token).toBe(nextSyncToken);
  };
  const deleteAtGoogle = async (reason: "push" | "full_reconcile") => {
    remote = undefined;
    const deleted = { id: eventId, status: "cancelled", updated: "2027-05-01T00:00:01Z", etag: '"deleted"' };
    await pull("removed", deleted, reason);
    return () => pull("repeated", deleted);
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
  return { db, account, now, sqlite, writes, blockId, eventId, apply, flush,
    importOriginal: pull, deleteAtGoogle, checkPrivacy, checkRecovery, remote: () => remote };
}

it("keeps a moved Minimo booking when Google echoes a lost POST before and after PATCH", async () => {
  const { sqlite, blockId, eventId, apply, flush, importOriginal, checkPrivacy, checkRecovery, remote } = await createBooking(true);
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
  const { sqlite, blockId, eventId, apply, flush, importOriginal, checkRecovery } = await createBooking(true);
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

const listed = { ...booking, date: "2027-05-02" };
const cancelledDetail: MinimoReservationIndex = { ...listed, status: "cancelled", startAt: null, date: null };

async function removedAtGoogle(loseResponse: boolean) {
  const f = await createBooking(loseResponse);
  const { db, account, now, sqlite, flush, writes } = f;
  const repeatDeletion = await f.deleteAtGoogle(loseResponse ? "full_reconcile" : "push");
  // Run past the original POST's retry time before Minimo has had a chance to answer.
  await flush(180_000);
  const expectHeld = () => {
    expect(writes.map(write => write.method)).toEqual(["POST"]);
    expect(sqlite.prepare("SELECT status, google_event_id FROM external_blocks").all())
      .toEqual([{ status: "active", google_event_id: null }]);
    expect(sqlite.prepare("SELECT count(*) AS n FROM slot_locks WHERE owner_id=?").get(f.blockId)?.n).toBe(12);
    expect(sqlite.prepare(`SELECT google_event_id, json_extract(google_safe_snapshot_json,'$.pending_minimo_restore') AS held
      FROM google_calendar_events WHERE external_block_id=?`).all(f.blockId)).toEqual([{ google_event_id: f.eventId, held: 1 }]);
    expect(sqlite.prepare("SELECT 1 FROM minimo_calendar_creations").get()).toBeUndefined();
    expect(sqlite.prepare("SELECT 1 FROM calendar_sync_jobs WHERE google_action='upsert' AND status <> 'succeeded'").get())
      .toBeUndefined();
  };
  expectHeld();
  const lease = (await claimStoreLease(db, account.storeId, [account.staff[0].resourceId], now()))!;
  // The catalogue may stay confirmed throughout the cancellation.
  const poll = (detail: MinimoReservationIndex | null, day: MinimoReservation[] = [booking]) => pollMinimoInbound({
    db, account, lease, mode: "apply", now, deadline: now() + 60_000, result: {},
    cursor: null, sweepError: null, pass: null, shouldYield: () => false,
    client: {
      sessionCookie: null, getStaffIds: async () => [booking.staffId], getBookableMenuDurations: async () => [60],
      getReservationPage: async () => ({ page: 1, maxPage: 1, total: 1, reservations: [listed] }),
      getReservation: async id => { expect(id).toBe(booking.id); return detail; },
      getSchedule: async date => ({ date, entries: [{ staffId: booking.staffId, openSlots: [], reservations: day }] }),
      postSchedule: async () => { throw new Error("unexpected schedule change"); }
    }
  });
  return { ...f, repeatDeletion, poll, expectHeld };
}

it.each([false, true])("never recreates a Google deletion while Minimo cancellation is pending (lost POST: %s)", async lost => {
  const { sqlite, poll, flush, expectHeld, writes, checkPrivacy, repeatDeletion } = await removedAtGoogle(lost);
  for (const detail of [null, { ...listed, status: "ignored" as const, startAt: null, date: null },
    { ...listed, id: "another-booking", status: "cancelled" as const, startAt: null, date: null }]) {
    await poll(detail);
    expectHeld();
  }
  await poll(listed, []);
  expectHeld();
  await repeatDeletion();
  await flush();
  expectHeld();
  expect(await poll({ ...listed, status: "cancelled", startAt: null, date: null })).toMatchObject({ cancelled: 1 });
  expect(await flush(180_000)).toMatchObject({ failed: 0 });
  expect(sqlite.prepare("SELECT status FROM external_blocks").all()).toEqual([{ status: "cancelled" }]);
  expect(sqlite.prepare("SELECT 1 FROM slot_locks").get()).toBeUndefined();
  expect(writes.map(write => write.method)).toEqual(["POST"]);
  checkPrivacy();
});

it.each([false, true])("restores only once after Minimo detail and day confirm a deleted event (lost POST: %s)", async lost => {
  const { sqlite, eventId, poll, flush, writes, checkPrivacy, repeatDeletion, remote } = await removedAtGoogle(lost);
  await poll(listed);
  await poll(listed);
  expect(await flush()).toMatchObject({ succeeded: 1, failed: 0 });
  const replacement = remote()?.id;
  expect(replacement).toMatch(/^mn01[0-9a-f]{32}$/);
  expect(replacement).not.toBe(eventId);
  await repeatDeletion();
  await poll(listed);
  expect(await flush(180_000)).toMatchObject({ processed: 0, failed: 0 });
  expect(sqlite.prepare("SELECT status,google_event_id FROM external_blocks").all())
    .toEqual([{ status: "active", google_event_id: replacement }]);
  expect(sqlite.prepare("SELECT count(*) AS n FROM slot_locks").get()?.n).toBe(12);
  expect(writes.map(write => [write.method, write.updates])).toEqual([["POST", "none"], ["POST", "none"]]);
  checkPrivacy();
});

it.each(["queued", "full_reconcile"] as const)("checks for a late cancellation after a restore (%s)", async phase => {
  const f = await removedAtGoogle(false);
  await f.poll(listed);
  if (phase === "full_reconcile") {
    await f.flush();
    // The older Worker restored immediately, leaving a conflict that a full walk later sweeps.
    f.sqlite.prepare(`UPDATE google_calendar_events SET status='conflict',last_seen_at=datetime('now','-7 days'),
      google_safe_snapshot_json='{"status":"cancelled"}' WHERE google_event_id=?`).run(String(f.eventId));
    await f.importOriginal("sweep", f.remote(), "full_reconcile");
    expect(f.sqlite.prepare("SELECT status FROM google_calendar_events WHERE google_event_id=?")
      .get(String(f.eventId))?.status).toBe("deleted");
  }
  expect(await f.poll(cancelledDetail)).toMatchObject({ cancelled: 1 });
  await f.flush();
  expect(f.writes.map(w => w.method)).toEqual(phase === "queued" ? ["POST"] : ["POST", "POST", "DELETE"]);
  expect(f.sqlite.prepare("SELECT 1 FROM slot_locks").get()).toBeUndefined();
});

it.each(["queued", "retryable"])("holds a legacy %s restore until the booking is checked", async status => {
  const f = await removedAtGoogle(false);
  f.sqlite.exec(`UPDATE google_calendar_events SET google_safe_snapshot_json='{"status":"cancelled"}'`);
  f.sqlite.prepare(`INSERT INTO calendar_sync_jobs
    (id,dedupe_key,owner_type,owner_id,google_action,status,available_at)
    VALUES ('legacy','external_block:booking:google:upsert:restore:old:etag:tag','external_block',?,'upsert',?,?)`)
    .run(f.blockId, status, new Date(f.now()).toISOString());
  await f.flush();
  expect(f.writes.map(w => w.method)).toEqual(["POST"]);
  await f.poll(null);
  await f.poll(listed);
  await f.flush(180_000);
  expect(f.writes.map(w => w.method)).toEqual(["POST", "POST"]);
});
