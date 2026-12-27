import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminUser } from "../src/admin/access";
import { listAdminExternalBlocks } from "../src/admin/operations";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const CALENDAR_ID = "calendar-a@example.invalid";
const OSAKA_CALENDAR_ID = "calendar-b@example.invalid";
const NOW = 1_800_000_000_000;
const DAY = "2026-06-01";
const BLOCK_TIME = "slot_locks,external_blocks";
const at = (time: string) => ({ dateTime: `${DAY}T${time}:00+09:00` });
const utc = (time: string) => new Date(`${DAY}T${time}:00+09:00`).toISOString();

describe("calendar memos (specs/034-calendar-memos, specs/035-calendar-moves)", () => {
  let d1: SqliteD1Database;
  let jobs = 0;
  // What Google has now, by event id, and the plans the import asked it for one by one.
  let google: Record<string, unknown> = {};
  let asked: string[] = [];

  beforeEach(() => {
    d1 = createMigratedSqliteD1();
    d1.sqlite.prepare("UPDATE stores SET google_calendar_id = CASE id WHEN 'kyoto' THEN ? END").run(CALENDAR_ID);
    // A booking from 12:00 to 13:00.
    seedLockOwnerReservation(d1.sqlite, { id: "booking-1", customerId: "customer-1", startAt: utc("12:00"), endAt: utc("13:00") });
    for (let minute = 0; minute < 60; minute += 5) hold(`12:${String(minute).padStart(2, "0")}`);
    google = {};
    asked = [];
    d1.sqlite.exec(`
      INSERT INTO calendar_auth_connections (id, store_id, provider, calendar_id, service_account_email, status)
      VALUES ('auth', 'kyoto', 'google', '${CALENDAR_ID}', 'calendar-sync@example.iam.gserviceaccount.com', 'active');
      INSERT INTO google_calendar_channels (id, store_id, calendar_auth_connection_id, calendar_id, channel_id, resource_id, channel_token_hash,
        sync_token, sync_query_version, status)
      VALUES ('channel', 'kyoto', 'auth', '${CALENDAR_ID}', 'channel-test', 'resource-test', 'unused', 'sync-0', 1, 'active')`);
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
  const importEvents = async (items: { id: string }[], {
    store = "kyoto", calendar = CALENDAR_ID, reason = "full_reconcile", now = NOW, db = d1 as unknown as D1Database, succeeded = 1
  } = {}) => {
    for (const item of items) google[item.id] = item;
    d1.sqlite.prepare(
      `INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
       VALUES (?, ?, ?, ?, 'queued', '2026-05-09T00:00:00.000Z', ?)`
    ).run(`job-${++jobs}`, store, calendar, reason, `dedupe-${jobs}`);
    const result = await processDueGoogleCalendarImportJobs({
      db,
      env: {
        GOOGLE_SERVICE_ACCOUNT_EMAIL: "calendar-sync@example.iam.gserviceaccount.com",
        GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "unused", LINE_OPERATIONS_USER_IDS: "", GOOGLE_DRIFT_ALERT_LIVE: "false"
      },
      accessTokenProvider: async () => "token",
      fetcher: (async (url: string, init?: RequestInit) => {
        const id = /\/events\/([^/?]+)$/.exec(url)?.[1];
        if (!id) return Response.json({ items, nextSyncToken: `sync-${jobs}` });
        // A request for one plan must not hold the import up.
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        asked.push(id);
        const answer = google[id];
        if (answer instanceof Error) throw answer;
        return typeof answer === "number" ? new Response(null, { status: answer }) : Response.json(answer);
      }) as unknown as typeof fetch,
      now: () => now
    });
    expect(result).toMatchObject({ succeeded, failed: 1 - succeeded });
  };
  // The import that runs every ten minutes, on the day before the events; Google sends only what changed.
  const ordinary = { reason: "cron_incremental", now: Date.parse("2026-05-31T00:00:00.000Z") };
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
  const steps = (from: string, to: string) => Array.from(
    { length: (Date.parse(utc(to)) - Date.parse(utc(from))) / 300_000 }, (_, index) => new Date(Date.parse(utc(from)) + index * 300_000).toISOString()
  );
  const held = (store = "kyoto") => (d1.sqlite.prepare(
    "SELECT slot_at FROM slot_locks WHERE owner_type = 'external_block' AND store_id = ? ORDER BY slot_at"
  ).all(store) as { slot_at: string }[]).map((row) => row.slot_at);
  const cancelBooking = () => d1.sqlite.prepare("DELETE FROM slot_locks WHERE owner_id = 'booking-1'").run();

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
    // Settling the row by hand does not take the event out of Google.
    d1.sqlite.exec("UPDATE google_calendar_conflicts SET resolution_status = 'manual_resolved'");
    expect((await list()).memos).toHaveLength(1);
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

  it.each<[string, [string, string], [string, string], [string, string] | null]>([
    ["moved away", ["16:00", "17:00"], ["12:30", "13:30"], null],
    ["made longer", ["14:00", "16:00"], ["11:00", "18:00"], ["14:00", "16:00"]],
    ["moved a little", ["13:30", "14:30"], ["12:45", "14:00"], ["13:30", "14:00"]]
  ])("holds only the part of its old time that a plan still covers once it is %s onto a booking", async (_name, old, moved, kept) => {
    await importEvents([event({ start: at(old[0]), end: at(old[1]) })]);
    const [{ id }] = (await list()).externalBlocks;
    // The change itself, and then a nightly read of the plan as it is.
    for (let read = 0; read < 2; read += 1) {
      await importEvents([event({ etag: "etag-2", start: at(moved[0]), end: at(moved[1]) })]);
      const now = await list();
      expect(now.memos).toMatchObject([{ title: "時間の相談 山田様 075-123-4567", startAt: utc(moved[0]), endAt: utc(moved[1]) }]);
      expect(now.externalBlocks.map((block) => [block.startAt, block.endAt])).toEqual(kept ? [kept.map(utc)] : []);
      expect(held()).toEqual(kept ? steps(...kept) : []);
      expect(conflicts()).toMatchObject([{ resolution_status: "ignored" }]);
    }
    await importEvents([event({ etag: "etag-3", start: at(old[0]), end: at(old[1]) })]);
    expect(await list()).toMatchObject({ memos: [], externalBlocks: [{ id, startAt: utc(old[0]), endAt: utc(old[1]) }] });
    expect(held()).toEqual(steps(...old));
  });

  it("lists an event whose time was taken between the check and the write", async () => {
    const db = justBefore("INSERT INTO external_blocks", () => hold("16:00"));
    await importEvents([event({ start: at("16:00"), end: at("17:00") })], { db });
    expect(await list()).toMatchObject({ externalBlocks: [], memos: [{ startAt: utc("16:00") }] });
  });

  it("frees the old time too when the new one is taken between the check and the write", async () => {
    await importEvents([event({ start: at("14:00"), end: at("15:00") })]);
    const db = justBefore("UPDATE external_blocks", () => hold("16:30"));
    await importEvents([event({ etag: "etag-2", start: at("16:00"), end: at("17:00") })], { db });
    expect(await list()).toMatchObject({ externalBlocks: [], memos: [{ startAt: utc("16:00") }] });
    expect(held()).toEqual([]);
  });

  // An older version left the plan at its old time, with an open warning.
  const leftOpen = async () => {
    await importEvents([event({ start: at("16:00"), end: at("17:00") })]);
    d1.sqlite.exec(`INSERT INTO google_calendar_conflicts
        (id, store_id, calendar_id, google_event_id, external_block_id, conflict_type, google_safe_snapshot_json, resolution_status)
      SELECT type, store_id, '${CALENDAR_ID}', google_event_id, external_blocks.id, type, '{}', 'open'
      FROM external_blocks, (SELECT 'external_block_slot_conflict' AS type UNION ALL SELECT 'external_block_event_deleted')`);
  };

  it("clears an older version's warning with the migration, and the time it left held at the next read", async () => {
    await leftOpen();
    d1.sqlite.exec(readFileSync("migrations/0073_external_block_event_per_store.sql", "utf8"));
    expect(d1.sqlite.prepare("SELECT id, resolution_status, resolved_by FROM google_calendar_conflicts ORDER BY id").all()).toEqual([
      { id: "external_block_event_deleted", resolution_status: "open", resolved_by: null },
      { id: "external_block_slot_conflict", resolution_status: "ignored", resolved_by: "system:auto_external_block_overlap" }
    ]);
    await importEvents([event({ etag: "etag-2", start: at("12:30"), end: at("13:30") })]);
    expect(await list()).toMatchObject({ externalBlocks: [], memos: [{ id: "external_block_slot_conflict", startAt: utc("12:30") }] });
    expect(held()).toEqual([]);
  });

  it("takes a memo in at the next ordinary import once its time is free, asking Google for that plan alone", async () => {
    await importEvents([event()], ordinary);
    const kept = ["google_calendar_events", "google_calendar_event_history", "google_calendar_conflicts"].map(rows);
    await importEvents([], ordinary);
    expect(["google_calendar_events", "google_calendar_event_history", "google_calendar_conflicts"].map(rows)).toEqual(kept);
    cancelBooking();
    // The nightly walk reads every plan, so it asks for none.
    await importEvents([], { now: ordinary.now });
    expect(asked).toEqual([]);
    await importEvents([], ordinary);
    expect(asked).toEqual(["event-1"]);
    expect(await list()).toMatchObject({
      memos: [], externalBlocks: [{ titleSnapshot: "時間の相談 山田様 075-123-4567", startAt: utc("12:55"), endAt: utc("15:00") }]
    });
    expect(held()).toEqual(steps("12:55", "15:00"));
    expect(JSON.stringify(rows("google_calendar_events"))).not.toMatch(/山田|overlap_conflict_id/);
    // It is an imported plan like any other from here on.
    await importEvents([], ordinary);
    expect(asked).toHaveLength(1);
    await importEvents([event({ etag: "etag-2", status: "cancelled" })], ordinary);
    expect(await list()).toMatchObject({ memos: [], externalBlocks: [] });
  });

  it.each<[string, unknown]>([
    ["was made into a series, which Google does not report", event({ etag: "etag-2", recurrence: ["RRULE:FREQ=WEEKLY"] })],
    ["is gone from Google", event({ status: "cancelled" })],
    ["is not in this calendar any more", 404],
    ["was deleted long ago", 410]
  ])("drops a memo whose plan %s, and the part of its old time that it held", async (_name, now) => {
    await importEvents([event({ start: at("14:00"), end: at("16:00") })], ordinary);
    await importEvents([event({ etag: "etag-2", start: at("12:30"), end: at("15:00") }), event({ id: "event-2", start: at("12:00"), end: at("12:05") })], ordinary);
    expect(held()).toEqual(steps("14:00", "15:00"));
    cancelBooking();
    google["event-1"] = now;
    await importEvents([], ordinary);
    expect(await list()).toMatchObject({ memos: [], externalBlocks: [{ startAt: utc("12:00") }] });
    expect(held()).toEqual(steps("12:00", "12:05"));
    // Nothing is left for staff to settle, and Google is not asked for it again.
    expect(conflicts().map((row) => row.resolution_status)).toEqual(["ignored", "ignored"]);
    expect(rows("google_calendar_conflicts")).toHaveLength(2);
    await importEvents([], ordinary);
    expect(asked).toEqual(["event-2", "event-1"]);
  });

  it("takes a memo in by the very import that clears the plan in its way", async () => {
    await importEvents([event({ id: "first", start: at("16:00"), end: at("17:00") }), event({ id: "second", start: at("16:30"), end: at("17:30") })], ordinary);
    expect((await list()).memos).toMatchObject([{ startAt: utc("16:30") }]);
    await importEvents([event({ id: "first", etag: "etag-2", status: "cancelled" })], ordinary);
    expect(await list()).toMatchObject({ memos: [], externalBlocks: [{ startAt: utc("16:30"), endAt: utc("17:30") }] });
  });

  it("gives a plan that was made longer its whole time once that is free", async () => {
    await importEvents([event({ start: at("14:00"), end: at("16:00") })], ordinary);
    await importEvents([event({ etag: "etag-2", start: at("11:00"), end: at("18:00") })], ordinary);
    expect(held()).toEqual(steps("14:00", "16:00"));
    cancelBooking();
    await importEvents([], ordinary);
    expect(await list()).toMatchObject({ memos: [], externalBlocks: [{ startAt: utc("11:00"), endAt: utc("18:00") }] });
    expect(held()).toEqual(steps("11:00", "18:00"));
  });

  it("leaves a memo as it is once it has ended", async () => {
    await importEvents([event()], ordinary);
    cancelBooking();
    await importEvents([], { reason: "cron_incremental" });
    expect((await list()).memos).toHaveLength(1);
    expect(held()).toEqual([]);
  });

  // It took what was free of its time, and waits for the rest.
  const waitingMinimo = (from: string, to: string, resourceId = "resource_kyoto_calendar") => d1.sqlite.prepare(
    `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status, minimo_reservation_id, minimo_staff_id)
     VALUES ('minimo-block', 'kyoto', ?, 'minimo', ?, ?, 'active', 'minimo-1', 'staff-1')`
  ).run(resourceId, utc(from), utc(to));

  it("lets a Minimo booking that still waits for part of its time go first", async () => {
    await importEvents([event()], ordinary);
    waitingMinimo("12:30", "13:30");
    cancelBooking();
    await importEvents([], ordinary);
    expect((await list()).memos).toHaveLength(1);
    expect(asked).toEqual([]);
    d1.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE id = 'minimo-block'");
    await importEvents([], ordinary);
    expect((await list()).memos).toEqual([]);
  });

  it("lets it go first when the plan has moved there since, and when Google sends the plan itself", async () => {
    await importEvents([event()], ordinary);
    cancelBooking();
    waitingMinimo("16:00", "17:00");
    google["event-1"] = event({ etag: "etag-2", start: at("16:30"), end: at("17:30") });
    await importEvents([], ordinary);
    expect((await list()).memos).toMatchObject([{ startAt: utc("16:30") }]);
    await importEvents([event({ id: "event-2", start: at("15:30"), end: at("16:05") })], ordinary);
    expect((await list()).memos).toHaveLength(2);
    expect(held()).toEqual([]);
  });

  it("keeps a plan that a Minimo booking came over later a plan when only its title changes", async () => {
    await importEvents([event({ start: at("14:00"), end: at("15:00") })], ordinary);
    waitingMinimo("14:30", "16:00");
    await importEvents([event({ etag: "etag-2", summary: "研修", start: at("14:00"), end: at("15:00") })], ordinary);
    const now = await list();
    expect(now.memos).toEqual([]);
    expect(now.externalBlocks.find((block) => block.id !== "minimo-block")).toMatchObject({ titleSnapshot: "研修", startAt: utc("14:00"), endAt: utc("15:00") });
    expect(held()).toEqual(steps("14:00", "15:00"));
    // What it held before the booking came is all that it may keep of the booking's time.
    await importEvents([event({ etag: "etag-3", start: at("14:00"), end: at("15:30") })], ordinary);
    expect((await list()).memos).toMatchObject([{ startAt: utc("14:00"), endAt: utc("15:30") }]);
    expect(held()).toEqual(steps("14:00", "15:00"));
  });

  it("takes in a plan that was made longer although a Minimo booking came over the part it still holds", async () => {
    await importEvents([event({ start: at("14:00"), end: at("16:00") })], ordinary);
    waitingMinimo("14:30", "15:00");
    await importEvents([event({ etag: "etag-2", start: at("12:30"), end: at("16:00") })], ordinary);
    expect((await list()).memos).toHaveLength(1);
    cancelBooking();
    await importEvents([], ordinary);
    expect((await list()).memos).toEqual([]);
    expect(held()).toEqual(steps("12:30", "16:00"));
  });

  it("holds nothing against a Minimo booking of another calendar of the store, and sees one that began twelve hours before", async () => {
    await importEvents([event({ start: at("14:00"), end: at("15:00") })], ordinary);
    // Plans go to the store's first calendar, and this one is now before the other.
    d1.sqlite.exec("INSERT INTO store_resources (id, store_id, name, resource_type) VALUES ('resource_a', 'kyoto', 'Fixture', 'staff_calendar')");
    waitingMinimo("02:05", "14:05", "resource_a");
    await importEvents([event({ etag: "etag-2", summary: "研修", start: at("14:00"), end: at("15:00") })], ordinary);
    expect((await list()).memos).toMatchObject([{ title: "研修", startAt: utc("14:00") }]);
  });

  it("takes in ten memos at a time, the earliest first, and one of two at the same time", async () => {
    const short = (index: number) => event({
      id: `event-${index}`, start: at(`12:${String(index * 5).padStart(2, "0")}`), end: at(index === 11 ? "13:00" : `12:${String(index * 5 + 5).padStart(2, "0")}`)
    });
    await importEvents([...Array.from({ length: 11 }, (_, index) => short(index)), event({ id: "twin", start: at("12:00"), end: at("12:05") })], ordinary);
    cancelBooking();
    await importEvents([], ordinary);
    expect(held()).toEqual(steps("12:00", "12:45"));
    await importEvents([], ordinary);
    expect(held()).toEqual(steps("12:00", "12:55"));
    expect((await list()).memos).toMatchObject([{ startAt: utc("12:00") }]);
  });

  it("finishes the import, and tries again next time, when taking a memo in fails", async () => {
    await importEvents([event()], ordinary);
    cancelBooking();
    google["event-1"] = 503;
    await importEvents([], ordinary);
    google["event-1"] = event();
    await importEvents([], { ...ordinary, db: justBefore("INSERT INTO external_blocks", () => { throw new Error("D1_ERROR: boom"); }) });
    expect((await list()).memos).toHaveLength(1);
    expect(held()).toEqual([]);
    await importEvents([], ordinary);
    expect((await list()).memos).toEqual([]);
  });

  it("goes on with the next memo when one cannot be taken in, but not when Google does not answer", async () => {
    await importEvents([event({ start: at("12:00"), end: at("12:30") }), event({ id: "event-2", start: at("12:30"), end: at("13:30") })], ordinary);
    cancelBooking();
    const limit = vi.spyOn(AbortSignal, "timeout");
    for (const answer of [503, new DOMException("synthetic", "TimeoutError")]) {
      google["event-1"] = answer;
      await importEvents([], ordinary);
    }
    expect(limit).toHaveBeenLastCalledWith(5_000);
    limit.mockRestore();
    expect(asked).toEqual(["event-1", "event-1"]);
    expect(held()).toEqual([]);
    google["event-1"] = event({ start: at("12:00"), end: at("12:30") });
    await importEvents([], { ...ordinary, db: justBefore("INSERT INTO external_blocks", () => { throw new Error("D1_ERROR: boom"); }) });
    expect(held()).toEqual(steps("12:30", "13:30"));
    await importEvents([], ordinary);
    expect(held()).toEqual(steps("12:00", "13:30"));
  });

  it("knows a copy of a Minimo booking's own event for one, without the customer's name", async () => {
    await importEvents([event({ summary: "ミニモ予約（自動連携）｜カット｜山田様" })]);
    expect((await list()).memos).toMatchObject([{ title: "ミニモ予約（自動連携）" }]);
  });

  it("takes no memo in once another run has the import", async () => {
    await importEvents([event()], ordinary);
    cancelBooking();
    const db = justBefore("INSERT INTO external_blocks", () =>
      d1.sqlite.exec("UPDATE google_calendar_import_jobs SET attempt_count = attempt_count + 1 WHERE status = 'processing'"));
    await importEvents([], { ...ordinary, db, succeeded: 0 });
    expect(held()).toEqual([]);
  });

  it("gives what stays of a renamed plan its new title, and keeps a block and its locks on one resource", async () => {
    await importEvents([event({ summary: "ミニモ", start: at("14:00"), end: at("16:00") })]);
    await importEvents([event({ etag: "etag-2", summary: "研修", start: at("11:00"), end: at("18:00") })]);
    expect((await list()).externalBlocks).toMatchObject([{ titleSnapshot: "研修", startAt: utc("14:00") }]);
    d1.sqlite.exec("INSERT INTO store_resources (id, store_id, resource_type, name, active) VALUES ('a-new-first', 'kyoto', 'staff_calendar', '1', 1)");
    await importEvents([event({ etag: "etag-3", start: at("16:00"), end: at("17:00") })]);
    expect(d1.sqlite.prepare(`SELECT DISTINCT b.resource_id AS block, l.resource_id AS lock
      FROM external_blocks b JOIN slot_locks l ON l.owner_id = b.id`).all()).toEqual([{ block: "a-new-first", lock: "a-new-first" }]);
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
    expect(rows("external_blocks")).toMatchObject([{ google_event_id: "event-1" }]);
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
    d1.sqlite.exec(`UPDATE stores SET google_calendar_id = '${OSAKA_CALENDAR_ID}' WHERE id = 'kyoto';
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

  it("starts a new row, and leaves the settled one as it was, when staff settle an older version's warning during an import", async () => {
    await leftOpen();
    d1.sqlite.exec("DELETE FROM google_calendar_conflicts WHERE conflict_type = 'external_block_event_deleted'");
    const [settled] = rows("google_calendar_conflicts") as { id: string }[];
    const db = justBefore("INTO google_calendar_conflicts", () =>
      d1.sqlite.prepare("UPDATE google_calendar_conflicts SET resolution_status = 'manual_resolved'").run());
    await importEvents([event({ etag: "etag-3", start: at("12:15"), end: at("13:15") })], { db });
    const after = rows("google_calendar_conflicts") as { id: string; resolution_status: string }[];
    expect(after).toHaveLength(2);
    expect(after.find((row) => row.id === settled.id)).toEqual({ ...settled, resolution_status: "manual_resolved" });
    expect(after.find((row) => row.id !== settled.id)).toMatchObject({ resolution_status: "ignored" });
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

  describe("a plan and two stores", () => {
    const osaka = { store: "osaka", calendar: OSAKA_CALENDAR_ID };
    const plan = (over: Record<string, unknown> = {}) => event({ start: at("16:00"), end: at("17:00"), ...over });
    const blocks = () => (d1.sqlite.prepare("SELECT store_id, status, start_at FROM external_blocks ORDER BY store_id").all() as object[]);
    const kyotoBlock = { store_id: "kyoto", start_at: utc("16:00") };
    const osakaBlock = { store_id: "osaka", start_at: utc("16:00") };
    beforeEach(() => d1.sqlite.prepare("UPDATE stores SET google_calendar_id = ? WHERE id = 'osaka'").run(OSAKA_CALENDAR_ID));

    it.each([["the old store", false], ["the new store", true]])("follows a plan moved to another store's calendar when %s is read first", async (_name, newFirst) => {
      await importEvents([plan()]);
      const reads = [() => importEvents([plan({ etag: "etag-2", status: "cancelled" })]), () => importEvents([plan({ etag: "etag-2" })], osaka)];
      for (const read of newFirst ? reads.reverse() : reads) await read();
      expect(blocks()).toEqual([{ ...kyotoBlock, status: "cancelled" }, { ...osakaBlock, status: "active" }]);
      expect(held()).toEqual([]);
      expect(held("osaka")).toEqual(steps("16:00", "17:00"));
      // And back again: each store keeps its own block.
      await importEvents([plan({ etag: "etag-3" })]);
      await importEvents([plan({ etag: "etag-3", status: "cancelled" })], osaka);
      expect(blocks()).toEqual([{ ...kyotoBlock, status: "active" }, { ...osakaBlock, status: "cancelled" }]);
    });

    it("holds a plan shared with two stores' calendars in both, and frees only the store it is taken out of", async () => {
      await importEvents([plan()]);
      await importEvents([plan()], osaka);
      expect([held(), held("osaka")]).toEqual([steps("16:00", "17:00"), steps("16:00", "17:00")]);
      await importEvents([plan({ etag: "etag-2", status: "cancelled" })]);
      expect([held(), held("osaka")]).toEqual([[], steps("16:00", "17:00")]);
    });

    it("lists a plan moved onto a taken time of the other store as that store's memo", async () => {
      await importEvents([plan()]);
      await importEvents([event({ id: "osaka-plan", start: at("16:30"), end: at("17:30") })], osaka);
      await importEvents([plan({ etag: "etag-2" })], osaka);
      expect((await list()).memos).toMatchObject([{ storeId: "osaka", startAt: utc("16:00") }]);
    });

    it("lists a desk block's event that is shared onto a taken time of the other store as that store's memo", async () => {
      d1.sqlite.prepare(
        `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status, google_event_id)
         VALUES ('desk-block', 'kyoto', 'resource_kyoto_calendar', 'admin_block', ?, ?, 'active', 'event-1')`
      ).run(utc("16:00"), utc("17:00"));
      await importEvents([event({ id: "osaka-plan", start: at("16:30"), end: at("17:30") })], osaka);
      await importEvents([plan({ extendedProperties: { private: { owner_type: "external_block", external_block_id: "desk-block" } } })], osaka);
      expect((await list()).memos).toMatchObject([{ storeId: "osaka", startAt: utc("16:00") }]);
    });

    const minimoEvent = `mn01${"a".repeat(32)}`;
    const minimoTitle = "ミニモ予約（自動連携）｜カット｜山田様";
    const minimoBlock = (id: string | null) => d1.sqlite.prepare(
      `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status, minimo_reservation_id, minimo_staff_id, google_event_id)
       VALUES ('minimo-block', 'kyoto', 'resource_kyoto_calendar', 'minimo', ?, ?, 'active', 'minimo-1', 'staff-1', ?)`
    ).run(utc("16:00"), utc("17:00"), id);

    it.each<[string, string | null, Record<string, unknown>]>([
      ["still has it", minimoEvent, {}],
      ["has already let it go", null, { id: minimoEvent }],
      ["got it before these ids had a form of their own", "older-event", {}],
      ["got it before that and has already let it go", null, { id: "released-event" }],
      ["still has it and it is now an all-day event", minimoEvent, { start: { date: DAY }, end: { date: "2026-06-02" } }]
    ])("leaves out a Minimo booking's event from the other store, which %s", async (_name, id, over) => {
      minimoBlock(id);
      d1.sqlite.exec(`INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, external_block_id, source_type, status, google_safe_snapshot_json)
        VALUES ('released', 'kyoto', '${CALENDAR_ID}', 'released-event', 'minimo-block', 'external_block', 'conflict', '{}')`);
      await importEvents([event({ id: "osaka-plan", start: at("16:30"), end: at("17:30") })], osaka);
      await importEvents([plan({ id, summary: minimoTitle, ...over })], osaka);
      expect(held("osaka")).toEqual(steps("16:30", "17:30"));
      expect((await list()).memos).toEqual([]);
      expect(rows("google_calendar_conflicts")).toEqual([]);
      expect(JSON.stringify(rows("google_calendar_events"))).not.toContain("山田");
    });

    it("leaves out one whose store has not heard yet that Google has it", async () => {
      minimoBlock(null);
      d1.sqlite.prepare("INSERT INTO minimo_calendar_creations (external_block_id, calendar_id, google_event_id) VALUES ('minimo-block', ?, ?)")
        .run(CALENDAR_ID, minimoEvent);
      await importEvents([plan({ id: minimoEvent, summary: minimoTitle })], osaka);
      expect(rows("google_calendar_conflicts")).toEqual([]);
      expect(held("osaka")).toEqual([]);
    });

    it("gives up the time that an older version held for another store's Minimo booking", async () => {
      d1.sqlite.prepare(
        `INSERT INTO external_blocks (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status, google_event_id)
         SELECT 'osaka-block', 'osaka', id, 'google_calendar', ?, ?, ?, 'active', ? FROM store_resources WHERE store_id = 'osaka' LIMIT 1`
      ).run(minimoTitle, utc("16:00"), utc("17:00"), minimoEvent);
      await importEvents([plan({ id: minimoEvent, summary: minimoTitle })], osaka);
      expect(blocks()).toEqual([{ ...osakaBlock, status: "cancelled" }]);
    });

    it("takes in a plan whose id only begins like a Minimo booking's", async () => {
      await importEvents([plan({ id: "mn01abcde" })], osaka);
      expect(held("osaka")).toEqual(steps("16:00", "17:00"));
    });

    it("lets no other block hold the event id of a Minimo booking, whichever comes first", () => {
      const hold = d1.sqlite.prepare(
        `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status, google_event_id)
         SELECT 'osaka-block', 'osaka', id, 'google_calendar', ?, ?, 'active', ? FROM store_resources WHERE store_id = 'osaka' LIMIT 1`);
      minimoBlock(minimoEvent);
      expect(() => hold.run(utc("16:00"), utc("17:00"), minimoEvent)).toThrow("minimo_event_id_taken");
      hold.run(utc("16:00"), utc("17:00"), "other-event");
      expect(() => d1.sqlite.exec("UPDATE external_blocks SET google_event_id = 'other-event' WHERE id = 'minimo-block'")).toThrow("minimo_event_id_taken");
      d1.sqlite.exec(`UPDATE external_blocks SET google_event_id = '${minimoEvent}' WHERE id = 'minimo-block'`);
      // Two stores may hold one hand-written plan, but neither row may turn into a Minimo booking then.
      d1.sqlite.exec(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status, google_event_id)
        VALUES ('kyoto-block', 'kyoto', 'resource_kyoto_calendar', 'google_calendar', '${utc("18:00")}', '${utc("19:00")}', 'active', 'other-event')`);
      expect(() => d1.sqlite.exec(`UPDATE external_blocks SET source = 'minimo', minimo_reservation_id = 'minimo-2', minimo_staff_id = 'staff-1'
        WHERE id = 'kyoto-block'`)).toThrow("minimo_event_id_taken");
    });
  });

  it("comes back with the next import when its old conflict row was swept", async () => {
    await importEvents([event()]);
    d1.sqlite.prepare("DELETE FROM google_calendar_conflicts").run();
    expect((await list()).memos).toEqual([]);
    await importEvents([event()]);
    expect((await list()).memos).toHaveLength(1);
  });
});
