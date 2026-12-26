import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AdminUser } from "../src/admin/access";
import { listAdminExternalBlocks } from "../src/admin/operations";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const CALENDAR_ID = "calendar-a@example.invalid";
const NOW = 1_800_000_000_000;
const DAY = "2026-06-01";
const BLOCK_TIME = "slot_locks,external_blocks";
const at = (time: string) => ({ dateTime: `${DAY}T${time}:00+09:00` });
const utc = (time: string) => new Date(`${DAY}T${time}:00+09:00`).toISOString();

describe("calendar memos (specs/034-calendar-memos)", () => {
  let d1: SqliteD1Database;
  let jobs = 0;

  beforeEach(() => {
    d1 = createMigratedSqliteD1();
    d1.sqlite.prepare("UPDATE stores SET google_calendar_id = CASE id WHEN 'kyoto' THEN ? END").run(CALENDAR_ID);
    // A booking from 12:00 to 13:00.
    seedLockOwnerReservation(d1.sqlite, { id: "booking-1", customerId: "customer-1", startAt: utc("12:00"), endAt: utc("13:00") });
    for (let minute = 0; minute < 60; minute += 5) hold(`12:${String(minute).padStart(2, "0")}`);
  });
  afterEach(() => d1.sqlite.close());

  const hold = (time: string) => d1.sqlite.prepare(
    `INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
     VALUES (?, 'kyoto', 'resource_kyoto_calendar', ?, 'reservation', 'booking-1', 'confirmed')`
  ).run(`lock-${time}`, utc(time));
  const event = (over: Record<string, unknown> = {}) => ({
    id: "event-1", etag: "etag-1", status: "confirmed", summary: "時間の相談 山田様 075-123-4567",
    updated: "2026-05-30T00:00:00.000Z", start: at("12:55"), end: at("15:00"), ...over
  });
  const importEvents = async (items: unknown[], { store = "kyoto", db = d1 as unknown as D1Database } = {}) => {
    d1.sqlite.prepare(
      `INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
       VALUES (?, ?, ?, 'full_reconcile', 'queued', '2026-05-09T00:00:00.000Z', ?)`
    ).run(`job-${++jobs}`, store, CALENDAR_ID, `dedupe-${jobs}`);
    const result = await processDueGoogleCalendarImportJobs({
      db,
      env: {
        GOOGLE_SERVICE_ACCOUNT_EMAIL: "calendar-sync@example.iam.gserviceaccount.com",
        GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "unused", LINE_OPERATIONS_USER_IDS: "", GOOGLE_DRIFT_ALERT_LIVE: "false"
      },
      accessTokenProvider: async () => "token",
      fetcher: (async () => Response.json({ items, nextSyncToken: `sync-${jobs}` })) as unknown as typeof fetch,
      now: () => NOW
    });
    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
  };
  // Something else happens once, right before the first batch that has this statement.
  const justBefore = (fragment: string, act: () => void) => {
    let done = false;
    return {
      prepare: d1.prepare.bind(d1),
      batch: async (statements: D1PreparedStatement[]) => {
        if (!done && statements.some((statement) => (statement as unknown as { sql: string }).sql.includes(fragment))) {
          done = true;
          act();
        }
        return d1.batch(statements);
      }
    } as unknown as D1Database;
  };
  const admin = (role: AdminUser["role"], storeId: string | null = null) => ({ id: "admin-1", role, store_id: storeId }) as AdminUser;
  const list = async (who = admin("owner"), day = DAY) => {
    const result = await listAdminExternalBlocks({ db: d1 as unknown as D1Database, admin: who, from: day, to: day, status: "active" });
    if (!result.ok) throw new Error(result.reason);
    return result;
  };
  const rows = (table: string) => d1.sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
  const conflicts = () => d1.sqlite.prepare(
    "SELECT id, created_at, resolution_status FROM google_calendar_conflicts WHERE conflict_type = 'external_block_slot_conflict' ORDER BY created_at, id"
  ).all() as { id: string; created_at: string; resolution_status: string }[];

  it("lists an event that overlaps a booking by five minutes, and holds no time for it", async () => {
    const before = BLOCK_TIME.split(",").map(rows);
    await importEvents([event()]);
    expect(await list()).toMatchObject({
      externalBlocks: [], truncated: false,
      memos: [{ storeId: "kyoto", title: "時間の相談 山田様 075-123-4567", startAt: utc("12:55"), endAt: utc("15:00") }]
    });
    expect(BLOCK_TIME.split(",").map(rows)).toEqual(before);
    // The title stays out of the event ledger and its history.
    for (const table of ["google_calendar_events", "google_calendar_event_history"]) {
      expect(JSON.stringify(rows(table))).not.toContain("山田");
    }
  });

  it("follows a new title and a new time without another row", async () => {
    await importEvents([event()]);
    d1.sqlite.prepare("UPDATE google_calendar_conflicts SET created_at = '2026-05-30 00:00:00'").run();
    const [first] = (await list()).memos;
    await importEvents([event({ etag: "etag-2", summary: "時間の相談（済）" })]);
    expect((await list()).memos).toEqual([{ ...first, title: "時間の相談（済）" }]);
    await importEvents([event({ etag: "etag-3", summary: "休憩", start: at("12:30"), end: at("13:30") })]);
    expect((await list()).memos).toEqual([{ ...first, title: "休憩", startAt: utc("12:30"), endAt: utc("13:30") }]);
    // The burst alert reads created_at, so a refresh must not make an old row look new.
    expect(conflicts()).toEqual([{ id: first.id, created_at: "2026-05-30 00:00:00", resolution_status: "ignored" }]);
  });

  const wholeDay = { start: at("00:00"), end: { dateTime: "2026-06-02T00:00:00+09:00" } };
  it.each([
    ["deleted", {}, { status: "cancelled" }],
    ["marked free", {}, { transparency: "transparent" }],
    ["made an all-day event over the same hours", wholeDay, { start: { date: DAY }, end: { date: "2026-06-02" } }],
    ["moved off the 5-minute steps", {}, { start: at("12:57") }],
    ["moved to free time and taken in", {}, { start: at("16:00"), end: at("17:00") }]
  ])("lists no memo once the event is %s", async (_name, first, then) => {
    await importEvents([event(first)]);
    expect((await list()).memos).toHaveLength(1);
    await importEvents([event({ ...first, etag: "etag-2", ...then })]);
    expect((await list()).memos).toEqual([]);
  });

  it("lists a plan that was taken in and then moved onto a booking at its new time", async () => {
    await importEvents([event({ start: at("16:00"), end: at("17:00") })]);
    expect((await list()).memos).toEqual([]);
    await importEvents([event({ etag: "etag-2", start: at("12:30"), end: at("13:30") })]);
    expect(await list()).toMatchObject({
      memos: [{ title: "時間の相談 山田様 075-123-4567", startAt: utc("12:30"), endAt: utc("13:30") }],
      // Unchanged by this feature: the plan it was taken in as stays where it was.
      externalBlocks: [{ startAt: utc("16:00"), endAt: utc("17:00") }]
    });
    // Settling the warning by hand does not take the event out of Google.
    d1.sqlite.prepare("UPDATE google_calendar_conflicts SET resolution_status = 'manual_resolved'").run();
    expect((await list()).memos).toHaveLength(1);
  });

  it("lists an event whose time was taken between the check and the write", async () => {
    const db = justBefore("INSERT INTO external_blocks", () => hold("16:00"));
    await importEvents([event({ start: at("16:00"), end: at("17:00") })], { db });
    expect(await list()).toMatchObject({ externalBlocks: [], memos: [{ startAt: utc("16:00") }] });
  });

  it("lists no memo for a desk block that is read back before its event id is saved, but one for a copy of it", async () => {
    d1.sqlite.prepare(
      `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
       VALUES ('desk-block', 'kyoto', 'resource_kyoto_calendar', 'admin_block', ?, ?, 'active')`
    ).run(utc("13:00"), utc("14:00"));
    const marked = { extendedProperties: { private: { owner_type: "external_block", external_block_id: "desk-block" } } };
    await importEvents([event(marked)]);
    expect(conflicts()).toHaveLength(1);
    expect((await list()).memos).toEqual([]);
    // Saved between the import's look and its write.
    const saved = justBefore("INTO google_calendar_conflicts", () =>
      d1.sqlite.prepare("UPDATE external_blocks SET google_event_id = 'event-1' WHERE id = 'desk-block'").run());
    await importEvents([event(marked)], { db: saved });
    expect((await list()).memos).toEqual([]);
    for (const original of ["google_event_id = 'the-original'", "status = 'cancelled', google_event_id = NULL"]) {
      d1.sqlite.exec("UPDATE google_calendar_events SET status = 'deleted'");
      d1.sqlite.exec(`UPDATE external_blocks SET ${original} WHERE id = 'desk-block'`);
      await importEvents([event({ ...marked, etag: "etag-2" })]);
      expect((await list()).memos).toHaveLength(1);
    }
  });

  it("shows each store's own to its staff, and nothing to staff without a store", async () => {
    await importEvents([event()]);
    expect((await list(admin("staff", "kyoto"))).memos).toHaveLength(1);
    expect((await list(admin("staff", "osaka"))).memos).toEqual([]);
    expect((await list(admin("staff"))).memos).toEqual([]);
  });

  it("goes by the store that has the calendar now", async () => {
    await importEvents([event()]);
    d1.sqlite.exec(`UPDATE stores SET google_calendar_id = 'calendar-b@example.invalid' WHERE id = 'kyoto';
      UPDATE stores SET google_calendar_id = '${CALENDAR_ID}' WHERE id = 'osaka'`);
    expect((await list()).memos).toEqual([]);
    d1.sqlite.prepare(
      `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
       SELECT 'osaka-block', 'osaka', id, 'admin_block', ?, ?, 'active' FROM store_resources WHERE store_id = 'osaka' LIMIT 1`
    ).run(utc("12:00"), utc("13:00"));
    d1.sqlite.prepare(
      `INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
       SELECT 'osaka-lock', 'osaka', resource_id, ?, 'external_block', id, 'confirmed' FROM external_blocks WHERE id = 'osaka-block'`
    ).run(utc("12:55"));
    const kept = rows("google_calendar_conflicts");
    await importEvents([event({ summary: "新しい店舗" })], { store: "osaka" });
    // The old store's row stays as it was.
    expect(rows("google_calendar_conflicts")).toEqual(expect.arrayContaining(kept));
    expect((await list()).memos).toMatchObject([{ storeId: "osaka", title: "新しい店舗" }]);
    // The nightly walk of that store ends it too.
    d1.sqlite.prepare("UPDATE google_calendar_events SET last_seen_at = '2026-01-01 00:00:00'").run();
    await importEvents([], { store: "osaka" });
    expect((await list()).memos).toEqual([]);
  });

  it("warns again, and leaves the settled row as it was, when staff settle the warning during an import", async () => {
    await importEvents([event({ start: at("16:00"), end: at("17:00") })]);
    await importEvents([event({ etag: "etag-2", start: at("12:30"), end: at("13:30") })]);
    const settled = rows("google_calendar_conflicts");
    const db = justBefore("INTO google_calendar_conflicts", () =>
      d1.sqlite.prepare("UPDATE google_calendar_conflicts SET resolution_status = 'manual_resolved'").run());
    await importEvents([event({ etag: "etag-3", start: at("12:15"), end: at("13:15") })], { db });
    const after = rows("google_calendar_conflicts") as { resolution_status: string; google_safe_snapshot_json: string }[];
    expect(after.filter((row) => row.resolution_status === "manual_resolved")).toEqual(
      settled.map((row) => ({ ...(row as object), resolution_status: "manual_resolved" }))
    );
    expect(after.filter((row) => row.resolution_status === "open")).toHaveLength(1);
    expect((await list()).memos).toMatchObject([{ startAt: utc("12:15") }]);
  });

  it("lists an event across midnight on both days, and one without a title", async () => {
    await importEvents([event({ summary: " ", start: at("12:00"), end: { dateTime: "2026-06-02T01:00:00+09:00" } })]);
    for (const day of [DAY, "2026-06-02"]) expect((await list(admin("owner"), day)).memos).toMatchObject([{ title: "（タイトルなし）" }]);
    expect((await list(admin("owner"), "2026-06-03")).memos).toEqual([]);
  });

  it("lists no memo for an event the nightly walk no longer sees", async () => {
    await importEvents([event()]);
    d1.sqlite.prepare("UPDATE google_calendar_events SET last_seen_at = '2026-01-01 00:00:00'").run();
    await importEvents([]);
    expect((await list()).memos).toEqual([]);
  });

  it("refreshes only the newest of the rows that piled up for one event", async () => {
    await importEvents([event()]);
    d1.sqlite.exec(`INSERT INTO google_calendar_conflicts (id, store_id, calendar_id, google_event_id, conflict_type, google_safe_snapshot_json, resolution_status, created_at)
      SELECT 'older', store_id, calendar_id, google_event_id, conflict_type, google_safe_snapshot_json, resolution_status, '2026-01-01 00:00:00' FROM google_calendar_conflicts`);
    const older = () => d1.sqlite.prepare("SELECT * FROM google_calendar_conflicts WHERE id = 'older'").get();
    const before = older();
    await importEvents([event({ etag: "etag-2", summary: "休憩" })]);
    expect(older()).toEqual(before);
    expect((await list()).memos).toMatchObject([{ title: "休憩" }]);
  });

  it("reads on past a ledger row that is not JSON", async () => {
    await importEvents([event()]);
    d1.sqlite.prepare(
      `INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, source_type, status, google_safe_snapshot_json)
       VALUES ('broken', 'osaka', 'calendar-b@example.invalid', 'broken', 'unknown', 'conflict', 'invalid-json')`
    ).run();
    expect((await list()).memos).toHaveLength(1);
  });

  it("comes back with the next import when its old conflict row was swept", async () => {
    await importEvents([event()]);
    d1.sqlite.prepare("DELETE FROM google_calendar_conflicts").run();
    expect((await list()).memos).toEqual([]);
    await importEvents([event()]);
    expect((await list()).memos).toHaveLength(1);
  });
});
