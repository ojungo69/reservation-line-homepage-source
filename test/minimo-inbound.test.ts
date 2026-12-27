import { describe, expect, it, onTestFinished } from "vitest";
import { addForeignMinimoLock, addMemo } from "./helpers/minimo";
import { createMigratedSqliteD1 } from "./helpers/sqlite-d1";
import { minimoStaffPairs } from "../src/minimo/config";
import { applyInboundDay } from "../src/minimo/inbound";
import { claimStoreLease, minimoConnectionHash } from "../src/minimo/state";

const now = Date.parse("2026-09-29T00:00:00Z");
const booking = { id: "shared-id", staffId: "artist", status: "confirmed" as const,
  startAt: "2026-09-29T01:00:00.000Z", endAt: "2026-09-29T02:30:00.000Z" };

describe("Minimo imported bookings", () => {
  it("isolates repeated external IDs across stores and atomically replays, moves and cancels", async () => {
    const db = createMigratedSqliteD1();
    for (const storeId of ["kyoto", "osaka", "nagoya", "wakayama"]) {
      const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = ? AND active = 1 LIMIT 1")
        .get(storeId) as { id: string };
      const account = { storeId, salonId: `salon-${storeId}`, password: "synthetic", intervalMinutes: 30,
        staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
      const lease = (await claimStoreLease(db as unknown as D1Database, storeId, [resourceId], now))!;
      const day = { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [booking] }] };
      const first = await applyInboundDay(db as unknown as D1Database, account, day, lease, "apply", () => now);
      expect(first.imported).toBe(1);
      const writes = () => db.sqlite.prepare(`SELECT (SELECT count(*) FROM slot_lock_history) AS history,
        (SELECT count(*) FROM calendar_sync_jobs) AS jobs, total_changes() AS writes`).get();
      const before = writes();
      expect(await applyInboundDay(db as unknown as D1Database, account, day, lease, "apply", () => now))
        .toMatchObject({ imported: 0, updated: 0, cancelled: 0, conflicts: 0 });
      expect(writes()).toEqual(before);
      const moved = { ...day, entries: [{ ...day.entries[0], reservations: [{ ...booking,
        startAt: "2026-09-29T03:00:00.000Z", endAt: "2026-09-29T04:30:00.000Z" }] }] };
      expect((await applyInboundDay(db as unknown as D1Database, account, moved, lease, "apply", () => now)).updated).toBe(1);
      const count = db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE store_id = ? AND slot_at < '2026-09-29T03:00:00.000Z'")
        .get(storeId) as { n: number };
      expect(count.n).toBe(0);
      expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE store_id = ?").get(storeId) as { n: number }).n).toBe(18);
      const cancelled = { ...day, entries: [{ ...day.entries[0], reservations: [{ ...booking,
        status: "cancelled" as const, startAt: null, endAt: null }] }] };
      expect((await applyInboundDay(db as unknown as D1Database, account, cancelled, lease, "apply", () => now)).cancelled).toBe(1);
    }
    expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo' AND status = 'cancelled'").get() as { n: number }).n).toBe(4);
    expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks").get() as { n: number }).n).toBe(0);
    db.sqlite.close();
  });

  it("locks the free part of a partly occupied interval and completes the block once that interval is free", async () => {
    const db = createMigratedSqliteD1();
    const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    const account = { storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "osaka", [resourceId], now))!;
    const apply = (startAt: string, endAt: string) => applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [{ ...booking, startAt, endAt }] }] },
      lease, "apply", () => now);
    const foreign = (slot: string) => addForeignMinimoLock(db.sqlite, `foreign-${slot}`, "osaka", resourceId, slot);
    const block = () => db.sqlite.prepare("SELECT start_at, end_at, status FROM external_blocks WHERE source = 'minimo'").get();
    const locks = () => (db.sqlite.prepare("SELECT slot_at FROM slot_locks WHERE owner_type = 'external_block' ORDER BY slot_at")
      .all() as { slot_at: string }[]).map((row) => row.slot_at);
    const created = () => db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_lock_history WHERE action = 'created'").get();
    const first = { start: booking.startAt, end: booking.endAt, status: "active" };
    // A first import over a foreign lock at 10:30 JST still locks the other 17 of its 18 slots.
    foreign("2026-09-29T01:30:00.000Z");
    expect(await apply(booking.startAt, booking.endAt)).toMatchObject({ imported: 0, conflicts: 1 });
    expect(block()).toEqual({ start_at: first.start, end_at: first.end, status: first.status });
    expect(locks()).toHaveLength(17);
    expect(created()).toEqual({ n: 17 });
    // The conflict stays visible on the next pass instead of passing as an unchanged import.
    expect(await apply(booking.startAt, booking.endAt)).toMatchObject({ conflicts: 1 });
    expect(created()).toEqual({ n: 17 });
    db.sqlite.exec("DELETE FROM slot_locks WHERE owner_id = 'foreign'");
    expect(await apply(booking.startAt, booking.endAt)).toMatchObject({ updated: 1, conflicts: 0 });
    expect(locks()).toHaveLength(18);
    // A move onto a partly occupied interval keeps the old interval and locks, and adds the free new slots.
    foreign("2026-09-29T03:30:00.000Z");
    expect(await apply("2026-09-29T03:00:00.000Z", "2026-09-29T04:30:00.000Z")).toMatchObject({ updated: 0, conflicts: 1 });
    expect(block()).toEqual({ start_at: first.start, end_at: first.end, status: first.status });
    expect(locks()).toHaveLength(18 + 17);
    // Moving back releases the extra locks instead of keeping them as an unchanged import.
    expect(await apply(booking.startAt, booking.endAt)).toMatchObject({ updated: 1, conflicts: 0 });
    expect(locks()).toEqual(locks().filter((slot) => slot >= first.start && slot < first.end));
    expect(locks()).toHaveLength(18);
    db.sqlite.close();
  });

  it("keeps the whole time of a booking that was made longer, although a part of it is still taken", async () => {
    const db = createMigratedSqliteD1();
    const resourceId = "resource_kyoto_calendar";
    const account = { storeId: "kyoto", salonId: "test", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 120 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "kyoto", [resourceId], now))!;
    const apply = (endAt: string) => applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [{ ...booking, endAt }] }] }, lease, "apply", () => now);
    const block = () => db.sqlite.prepare("SELECT start_at, end_at FROM external_blocks WHERE source = 'minimo'").get();
    const counts = () => db.sqlite.prepare(`SELECT (SELECT COUNT(*) FROM slot_locks WHERE owner_type = 'external_block') AS locks,
      (SELECT COUNT(*) FROM calendar_sync_jobs) AS jobs`).get();
    await apply("2026-09-29T02:00:00.000Z");
    addForeignMinimoLock(db.sqlite, "foreign-lock", "kyoto", resourceId, "2026-09-29T02:25:00.000Z");
    // The detail has no end, and nothing is given up, so the day's schedule is enough. Google is told once.
    expect(await apply(booking.endAt)).toMatchObject({ updated: 1, conflicts: 1 });
    for (let run = 0; run < 2; run += 1) {
      expect(block()).toEqual({ start_at: booking.startAt, end_at: booking.endAt });
      expect(counts()).toEqual({ locks: 17, jobs: 2 });
      expect(await apply(booking.endAt)).toMatchObject({ updated: 0, conflicts: 1 });
    }
    // Made shorter again, it gives its time up only once nothing is in the way.
    db.sqlite.exec("DELETE FROM slot_locks WHERE id = 'foreign-lock' OR slot_at = '2026-09-29T01:30:00.000Z'");
    addForeignMinimoLock(db.sqlite, "foreign-lock-2", "kyoto", resourceId, "2026-09-29T01:30:00.000Z");
    expect(await apply("2026-09-29T02:00:00.000Z")).toMatchObject({ updated: 0, conflicts: 1 });
    expect(block()).toEqual({ start_at: booking.startAt, end_at: booking.endAt });
    db.sqlite.exec("DELETE FROM slot_locks WHERE id = 'foreign-lock-2'");
    expect(await apply("2026-09-29T02:00:00.000Z")).toMatchObject({ updated: 1, conflicts: 0 });
    expect(block()).toEqual({ start_at: booking.startAt, end_at: "2026-09-29T02:00:00.000Z" });
    db.sqlite.close();
  });

  it("releases an earlier conflicted destination when Minimo moves the booking again onto taken time", async () => {
    const db = createMigratedSqliteD1();
    const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    const account = { storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "osaka", [resourceId], now))!;
    const apply = (startAt: string, endAt: string) => applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [{ ...booking, startAt, endAt }] }] },
      lease, "apply", () => now);
    const foreign = (slot: string) => addForeignMinimoLock(db.sqlite, `foreign-${slot}`, "osaka", resourceId, slot);
    const locks = () => (db.sqlite.prepare("SELECT slot_at FROM slot_locks WHERE owner_type = 'external_block' ORDER BY slot_at")
      .all() as { slot_at: string }[]).map((row) => row.slot_at);
    expect(await apply(booking.startAt, booking.endAt)).toMatchObject({ imported: 1 });
    // Minimo moves the 10:00 JST booking to 12:00, where 12:30 is taken, and then to 15:00, where 15:30 is taken.
    foreign("2026-09-29T03:30:00.000Z");
    foreign("2026-09-29T06:30:00.000Z");
    expect(await apply("2026-09-29T03:00:00.000Z", "2026-09-29T04:30:00.000Z")).toMatchObject({ conflicts: 1 });
    expect(locks()).toHaveLength(18 + 17);
    expect(await apply("2026-09-29T06:00:00.000Z", "2026-09-29T07:30:00.000Z")).toMatchObject({ conflicts: 1 });
    // The 12:00 time Minimo no longer shows is released with history; the stored interval and the free part of 15:00 stay.
    expect(locks().filter((slot) => slot >= "2026-09-29T03:00" && slot < "2026-09-29T04:30")).toEqual([]);
    expect(locks()).toHaveLength(18 + 17);
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_lock_history WHERE action = 'released'").get()).toEqual({ n: 17 });
    db.sqlite.close();
  });

  it("releases a conflicted move only when the cancellation detail names the same booking", async () => {
    const db = createMigratedSqliteD1();
    const resourceId = "resource_kyoto_calendar";
    const account = { storeId: "kyoto", salonId: "test", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "kyoto", [resourceId], now))!;
    const apply = (row: typeof booking, id: string, mode: "apply" | "preview") => applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [row] }] },
      lease, mode, () => now, async () => ({ id, staffId: booking.staffId, status: "cancelled", startAt: null, date: null }));
    expect(await apply(booking, booking.id, "apply")).toMatchObject({ imported: 1 });
    const moved = { ...booking, startAt: "2026-09-29T03:00:00.000Z", endAt: "2026-09-29T04:30:00.000Z" };
    addForeignMinimoLock(db.sqlite, "foreign-lock", "kyoto", resourceId, moved.startAt);
    expect(await apply(moved, "other", "apply")).toMatchObject({ cancelled: 0, conflicts: 1 });
    const before = db.sqlite.prepare("SELECT total_changes() AS n").get();
    expect(await apply(moved, booking.id, "preview")).toMatchObject({ cancelled: 1, conflicts: 0 });
    expect(db.sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(before);
    expect(await apply(moved, booking.id, "apply")).toMatchObject({ cancelled: 1, updated: 0, conflicts: 0 });
    expect(db.sqlite.prepare("SELECT owner_id FROM slot_locks").all()).toEqual([{ owner_id: "foreign" }]);
    expect(db.sqlite.prepare("SELECT status FROM external_blocks WHERE source='minimo'").get()).toEqual({ status: "cancelled" });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs WHERE google_action='delete'").get()).toEqual({ n: 1 });
    db.sqlite.close();
  });

  it("rolls a verified move back on audit failure and retries without losing another owner's lock", async () => {
    const db = createMigratedSqliteD1();
    const resourceId = "resource_kyoto_calendar";
    const account = { storeId: "kyoto", salonId: "test", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "kyoto", [resourceId], now))!;
    const apply = (row: typeof booking, mode: "apply" | "preview") => applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [row] }] },
      lease, mode, () => now, async () => ({ ...row, date: "2026-09-29" }));
    await apply(booking, "apply");
    const moved = { ...booking, startAt: "2026-09-29T02:00:00.000Z", endAt: "2026-09-29T03:30:00.000Z" };
    addForeignMinimoLock(db.sqlite, "foreign-lock", "kyoto", resourceId, "2026-09-29T03:00:00.000Z");
    const state = () => ["external_blocks", "slot_locks", "slot_lock_history", "calendar_sync_jobs", "audit_logs"]
      .map(table => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
    const before = state();
    expect(await apply(moved, "preview")).toMatchObject({ updated: 1, conflicts: 1 });
    expect(state()).toEqual(before);
    db.sqlite.exec(`CREATE TRIGGER audit_down BEFORE INSERT ON audit_logs WHEN NEW.action = 'minimo_sync_conflict'
      BEGIN SELECT RAISE(ABORT, 'audit_down'); END`);
    await expect(apply(moved, "apply")).rejects.toThrow("audit_down");
    expect(state()).toEqual(before);
    db.sqlite.exec("DROP TRIGGER audit_down");
    expect(await apply(moved, "apply")).toMatchObject({ updated: 1, conflicts: 1 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_lock_history WHERE action = 'released'").get()).toEqual({ n: 12 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE slot_at >= ? AND slot_at < ?")
      .get(moved.startAt, moved.endAt)).toEqual({ n: 18 });
    expect(db.sqlite.prepare("SELECT owner_id FROM slot_locks WHERE id='foreign-lock'").get()).toEqual({ owner_id: "foreign" });
    db.sqlite.exec("DELETE FROM slot_locks WHERE id='foreign-lock'");
    expect(await apply(moved, "apply")).toMatchObject({ updated: 1, conflicts: 0 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks").get()).toEqual({ n: 18 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs").get()).toEqual({ n: 2 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_lock_history WHERE action='released'").get()).toEqual({ n: 12 });
    db.sqlite.close();
  });

  it("commits a conflict's block and partial locks only together with its audit row", async () => {
    const db = createMigratedSqliteD1();
    const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    const account = { storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "osaka", [resourceId], now))!;
    addForeignMinimoLock(db.sqlite, "foreign-lock", "osaka", resourceId, "2026-09-29T01:30:00.000Z");
    // The conflict's audit write fails, as a D1 error would.
    db.sqlite.exec(`CREATE TRIGGER audit_down BEFORE INSERT ON audit_logs WHEN NEW.action = 'minimo_sync_conflict'
      BEGIN SELECT RAISE(ABORT, 'audit_down'); END`);
    await expect(applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [booking] }] }, lease, "apply", () => now))
      .rejects.toThrow("audit_down");
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get()).toEqual({ n: 0 });
    expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'").get()).toEqual({ n: 0 });
    db.sqlite.close();
  });

  it("reports the conflict again after a conflicted move to another stylist and back", async () => {
    const db = createMigratedSqliteD1();
    const { id: resourceA } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    db.sqlite.exec(`INSERT INTO store_resources (id, store_id, name, resource_type)
      VALUES ('resource_osaka_second', 'osaka', 'Second calendar', 'staff_calendar')`);
    const resourceB = "resource_osaka_second";
    const account = { storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId: resourceA, maxDurationMinutes: 90 },
        { rimaUserId: "artist-b", resourceId: resourceB, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "osaka", [resourceA, resourceB], now))!;
    const apply = (staffId: string) => applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId, openSlots: [], reservations: [{ ...booking, staffId }] }] }, lease, "apply", () => now);
    // 18 five-minute slots from 10:00 JST: A is taken in the later 9, B in the earlier 9, so each holds 9 of the block's locks.
    const slot = (index: number) => new Date(Date.parse(booking.startAt) + index * 300_000).toISOString();
    const foreign = (resource: string, from: number) => {
      for (let index = from; index < from + 9; index += 1) {
        addForeignMinimoLock(db.sqlite, `foreign-${resource}-${index}`, "osaka", resource, slot(index), `foreign-${resource}`);
      }
    };
    const blockLocks = (resource: string) => (db.sqlite.prepare(`SELECT COUNT(*) AS n FROM slot_locks
      WHERE owner_type = 'external_block' AND resource_id = ?`).get(resource) as { n: number }).n;
    foreign(resourceA, 9);
    foreign(resourceB, 0);
    expect(await apply("artist")).toMatchObject({ conflicts: 1 });
    expect(await apply("artist-b")).toMatchObject({ conflicts: 1 });
    expect([blockLocks(resourceA), blockLocks(resourceB)]).toEqual([9, 9]);
    // The 18 locks across both resources are not the 18 the block needs on its own stylist's resource.
    expect(await apply("artist")).toMatchObject({ conflicts: 1 });
    expect([blockLocks(resourceA), blockLocks(resourceB)]).toEqual([9, 0]);
    db.sqlite.close();
  });

  it("does not treat locks outside the block's interval as its unchanged locks", async () => {
    const db = createMigratedSqliteD1();
    const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    const account = { storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "osaka", [resourceId], now))!;
    const apply = (startAt: string, endAt: string) => applyInboundDay(db as unknown as D1Database, account,
      { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [{ ...booking, startAt, endAt }] }] },
      lease, "apply", () => now);
    const locks = () => (db.sqlite.prepare("SELECT slot_at FROM slot_locks WHERE owner_type = 'external_block' ORDER BY slot_at")
      .all() as { slot_at: string }[]).map((row) => row.slot_at);
    expect(await apply(booking.startAt, booking.endAt)).toMatchObject({ imported: 1 });
    // The block's interval moves while its 18 locks stay at the old time, on the same resource: the count still matches.
    const moved = { startAt: "2026-09-29T03:00:00.000Z", endAt: "2026-09-29T04:30:00.000Z" };
    db.sqlite.prepare("UPDATE external_blocks SET start_at = ?, end_at = ? WHERE source = 'minimo'").run(moved.startAt, moved.endAt);
    expect(await apply(moved.startAt, moved.endAt)).toMatchObject({ updated: 1, conflicts: 0 });
    expect(locks()).toHaveLength(18);
    expect(locks().every((slot) => slot >= moved.startAt && slot < moved.endAt)).toBe(true);
    db.sqlite.close();
  });

  it("refuses to move an import when only the configured resource of its stylist changed", async () => {
    const db = createMigratedSqliteD1();
    const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    db.sqlite.exec(`INSERT INTO store_resources (id, store_id, name, resource_type)
      VALUES ('resource_osaka_second', 'osaka', 'Second calendar', 'staff_calendar')`);
    const account = (resource: string) => ({ storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId: resource, maxDurationMinutes: 90 }] });
    const lease = (await claimStoreLease(db as unknown as D1Database, "osaka", [resourceId, "resource_osaka_second"], now))!;
    const day = { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [booking] }] };
    expect((await applyInboundDay(db as unknown as D1Database, account(resourceId), day, lease, "apply", () => now)).imported).toBe(1);
    const before = db.sqlite.prepare("SELECT resource_id, minimo_staff_id FROM external_blocks WHERE source = 'minimo'").get();
    // A stylist move follows Minimo; the same stylist on another resource is a configuration remap for review.
    expect(await applyInboundDay(db as unknown as D1Database, account("resource_osaka_second"), day, lease, "apply", () => now))
      .toEqual({ imported: 0, updated: 0, cancelled: 0, conflicts: 1 });
    expect(db.sqlite.prepare("SELECT resource_id, minimo_staff_id FROM external_blocks WHERE source = 'minimo'").get()).toEqual(before);
    expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE resource_id = ?").get(resourceId) as { n: number }).n).toBe(18);
    db.sqlite.close();
  });

  it("never imports a negotiating or treated reservation even when its time is readable", async () => {
    const db = createMigratedSqliteD1();
    const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    const account = { storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 }] };
    const lease = (await claimStoreLease(db as unknown as D1Database, "osaka", [resourceId], now))!;
    const day = { date: "2026-09-29", entries: [{ staffId: "artist", openSlots: [], reservations: [{ ...booking, status: "held" as const }] }] };
    expect(await applyInboundDay(db as unknown as D1Database, account, day, lease, "apply", () => now))
      .toEqual({ imported: 0, updated: 0, cancelled: 0, conflicts: 0 });
    expect((db.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get() as { n: number }).n).toBe(0);
    // A confirmed import that the day later shows as held keeps its block and locks.
    const confirmed = { ...day, entries: [{ ...day.entries[0], reservations: [booking] }] };
    expect((await applyInboundDay(db as unknown as D1Database, account, confirmed, lease, "apply", () => now)).imported).toBe(1);
    const locks = () => (db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks").get() as { n: number }).n;
    const before = locks();
    expect(await applyInboundDay(db as unknown as D1Database, account, day, lease, "apply", () => now))
      .toEqual({ imported: 0, updated: 0, cancelled: 0, conflicts: 0 });
    expect(db.sqlite.prepare("SELECT status FROM external_blocks WHERE source = 'minimo'").all()).toEqual([{ status: "active" }]);
    expect(locks()).toBe(before);
    db.sqlite.close();
  });

  it("hashes a connection the same whatever order canonically equivalent staff IDs arrive in", async () => {
    const pair = (rimaUserId: string, resourceId: string) => ({ rimaUserId, resourceId });
    // 'é' as one code point and as 'e' plus a combining accent: localeCompare calls them equal.
    const [composed, decomposed] = ["\u00e9", "e\u0301"];
    expect(composed.localeCompare(decomposed)).toBe(0);
    const a = pair(composed, "resource-1");
    const b = pair(decomposed, "resource-2");
    expect(await minimoConnectionHash({ salonId: "salon", staff: [a, b] }))
      .toBe(await minimoConnectionHash({ salonId: "salon", staff: [b, a] }));
    // The stored hash stays stable only if the tie breaks by code unit, ascending: 'e' (U+0065) sorts before U+00E9.
    const z = pair("z", "resource-0");
    for (const input of [[a, b, z], [z, b, a], [b, z, a]]) expect(minimoStaffPairs(input)).toEqual([b, a, z]);
  });
});

describe("a Minimo booking that comes to a taken time (specs/036-minimo-accept-and-tell)", () => {
  const at = (time: string) => `2026-09-29T${time}:00.000Z`;

  async function osaka() {
    const db = createMigratedSqliteD1();
    onTestFinished(() => db.sqlite.close());
    const { id: resourceId } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = 'osaka' AND active = 1 LIMIT 1")
      .get() as { id: string };
    db.sqlite.exec(`INSERT INTO store_resources (id, store_id, name, resource_type)
      VALUES ('resource_osaka_second', 'osaka', 'Second calendar', 'staff_calendar')`);
    const account = { storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
      staff: [{ rimaUserId: "artist", resourceId, maxDurationMinutes: 90 },
        { rimaUserId: "artist-b", resourceId: "resource_osaka_second", maxDurationMinutes: 90 }] };
    const claim = async (nowMs: number) =>
      (await claimStoreLease(db as unknown as D1Database, "osaka", account.staff.map((staff) => staff.resourceId), nowMs))!;
    const first = await claim(now);
    const apply = async (over: Partial<typeof booking> = {}, nowMs = now) => {
      const reservation = { ...booking, ...over };
      const lease = nowMs === now ? first : await claim(nowMs);
      return applyInboundDay(db as unknown as D1Database, account,
        { date: "2026-09-29", entries: [{ staffId: reservation.staffId, openSlots: [], reservations: [reservation] }] }, lease, "apply", () => nowMs);
    };
    const starts = (reason: string) => db.sqlite.prepare(`SELECT json_extract(metadata_json, '$.start_at') AS start FROM audit_logs
      WHERE action = 'minimo_sync_conflict' AND json_extract(metadata_json, '$.reason') = ? ORDER BY rowid`).all(reason)
      .flatMap((row) => row.start ?? []);
    /** The starts recorded as taken, and as on a closed day, in order. */
    const [taken, closed] = ["slot_conflict", "store_closed"].map((reason) => () => starts(reason));
    return { sqlite: db.sqlite, resourceId, apply, taken, closed };
  }

  it("records each taken time once, with its start", async () => {
    const { sqlite, resourceId, apply, taken } = await osaka();
    addForeignMinimoLock(sqlite, "lock-1", "osaka", resourceId, at("01:30"));
    addForeignMinimoLock(sqlite, "lock-2", "osaka", resourceId, at("04:00"));
    for (let run = 0; run < 2; run += 1) expect(await apply()).toMatchObject({ conflicts: 1 });
    expect(taken()).toEqual([booking.startAt]);
    // Moved, and again onto somebody's time: that is news.
    for (let run = 0; run < 2; run += 1) {
      expect(await apply({ startAt: at("03:00"), endAt: at("04:30") })).toMatchObject({ conflicts: 1 });
    }
    expect(taken()).toEqual([booking.startAt, at("03:00")]);
  });

  it("records a booking over a memo, whose time no lock shows, together with its import", async () => {
    const { sqlite, apply, taken } = await osaka();
    addMemo(sqlite, "memo", "osaka", at("02:00"), at("03:00"));
    sqlite.exec(`CREATE TRIGGER audit_down BEFORE INSERT ON audit_logs WHEN NEW.action = 'minimo_sync_conflict'
      BEGIN SELECT RAISE(ABORT, 'audit_down'); END`);
    await expect(apply()).rejects.toThrow("audit_down");
    expect(sqlite.prepare("SELECT 1 FROM external_blocks WHERE source = 'minimo'").all()).toEqual([]);
    sqlite.exec("DROP TRIGGER audit_down");
    expect(await apply()).toMatchObject({ imported: 1, conflicts: 0 });
    expect(await apply()).toMatchObject({ imported: 0, updated: 0, conflicts: 0 });
    expect(taken()).toEqual([booking.startAt]);
    // To free time, back over the memo at another start, and to its end.
    for (const [startAt, endAt] of [["05:00", "06:30"], ["02:30", "04:00"], ["03:00", "04:30"]]) {
      expect(await apply({ startAt: at(startAt), endAt: at(endAt) })).toMatchObject({ updated: 1 });
    }
    expect(taken()).toEqual([booking.startAt, at("02:30")]);
  });

  it("does not take a plan written after the booking, a hand-made copy of it or another stylist's plan for a taken time", async () => {
    const { sqlite, apply, taken } = await osaka();
    addMemo(sqlite, "copy", "osaka", at("01:00"), at("02:30"), "ミニモ 山田様");
    expect(await apply()).toMatchObject({ imported: 1 });
    addMemo(sqlite, "later", "osaka", at("02:00"), at("03:00"));
    // The booking's locks are taken again, although it did not move.
    sqlite.exec("DELETE FROM slot_locks WHERE owner_type = 'external_block' AND slot_at = '2026-09-29T01:00:00.000Z'");
    expect(await apply()).toMatchObject({ updated: 1 });
    // The import would put a plan on the store's first calendar.
    expect(await apply({ id: "second", staffId: "artist-b" })).toMatchObject({ imported: 1 });
    expect(taken()).toEqual([]);
  });

  it("does not take the whole-time copy that staff made of a moved booking for a taken time or a closed day", async () => {
    const { sqlite, resourceId, apply, taken, closed } = await osaka();
    await apply();
    sqlite.exec(noTuesdays);
    sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status, google_event_id)
      VALUES ('copy', 'osaka', ?, 'google_calendar', 'ミニモ 山田様', ?, ?, 'active', 'copy-event')`).run(resourceId, at("05:00"), at("06:30"));
    for (let minute = 0; minute < 90; minute += 5) {
      sqlite.prepare(`INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
        VALUES (?, 'osaka', ?, ?, 'external_block', 'copy', 'confirmed')`)
        .run(`copy-${minute}`, resourceId, new Date(Date.parse(at("05:00")) + minute * 60_000).toISOString());
    }
    expect(await apply({ startAt: at("05:00"), endAt: at("06:30") })).toMatchObject({ conflicts: 1 });
    expect(taken()).toEqual([]);
    // It covers only a part of the next time, which may be anybody's.
    expect(await apply({ startAt: at("05:30"), endAt: at("07:00") })).toMatchObject({ conflicts: 1 });
    expect(taken()).toEqual([at("05:30")]);
    expect(closed()).toEqual([]);
  });

  it("looks only at the time that is new to a booking for a memo", async () => {
    const { sqlite, apply, taken } = await osaka();
    await apply();
    addMemo(sqlite, "later", "osaka", at("01:30"), at("03:00"));
    for (const [startAt, endAt] of [["01:00", "02:00"], ["01:30", "02:00"]]) {
      expect(await apply({ startAt: at(startAt), endAt: at(endAt) })).toMatchObject({ updated: 1 });
    }
    expect(taken()).toEqual([]);
    expect(await apply({ startAt: at("01:30"), endAt: at("02:30") })).toMatchObject({ updated: 1 });
    expect(taken()).toEqual([at("01:30")]);
  });

  // The booking is on a Tuesday, from 10:00 to 11:30 in Japan.
  const closeWeekday = (weekday: number) => `UPDATE store_business_hours SET active = 0 WHERE store_id = 'osaka' AND weekday = ${weekday}`;
  const noTuesdays = closeWeekday(2);
  const closure = (startsAt: string, endsAt: string, storeId = "osaka") => `INSERT INTO store_closures (id, store_id, starts_at, ends_at, reason, source)
    VALUES ('closure-${storeId}-${startsAt}', '${storeId}', '${startsAt}', '${endsAt}', 'synthetic', 'admin')`;

  it.each([
    ["on a weekday without business hours", noTuesdays],
    ["on a day with a closure", closure("2026-09-28T15:00:00.000Z", "2026-09-29T15:00:00.000Z")],
    ["partly in a closure", closure(at("02:00"), at("05:00"))]
  ])("records a booking %s once, together with its import, and again at another time", async (_, sql) => {
    const { sqlite, apply, taken, closed } = await osaka();
    sqlite.exec(sql);
    expect(await apply()).toMatchObject({ imported: 1, conflicts: 0 });
    expect(await apply()).toMatchObject({ imported: 0, updated: 0, conflicts: 0 });
    expect(closed()).toEqual([booking.startAt]);
    // A part of the time that it had is nothing new, also from a later start.
    for (const [startAt, endAt] of [["01:00", "02:15"], ["01:30", "02:15"]]) {
      expect(await apply({ startAt: at(startAt), endAt: at(endAt) })).toMatchObject({ updated: 1 });
      expect(closed()).toEqual([booking.startAt]);
    }
    expect(await apply({ startAt: at("03:00"), endAt: at("04:30") })).toMatchObject({ updated: 1 });
    expect(closed()).toEqual([booking.startAt, at("03:00")]);
    expect(taken()).toEqual([]);
  });

  it("goes by the weekday in Japan", async () => {
    const { sqlite, apply, closed } = await osaka();
    // Tuesday 08:00, when it is still Monday in UTC.
    const early = { startAt: "2026-09-28T23:00:00.000Z", endAt: at("00:30") };
    sqlite.exec(closeWeekday(1));
    expect(await apply(early)).toMatchObject({ imported: 1 });
    expect(closed()).toEqual([]);
    sqlite.exec(noTuesdays);
    expect(await apply({ ...early, id: "another", staffId: "artist-b" })).toMatchObject({ imported: 1 });
    expect(closed()).toEqual([early.startAt]);
  });

  it("looks at both days of a booking that goes on past midnight", async () => {
    const { sqlite, apply, closed } = await osaka();
    sqlite.exec(closeWeekday(3));
    // Tuesday 22:30 to 23:30, then an hour into the closed Wednesday, and a part of that time.
    const late = { startAt: at("13:30"), endAt: at("14:30") };
    expect(await apply(late)).toMatchObject({ imported: 1 });
    expect(closed()).toEqual([]);
    for (const [startAt, endAt] of [["13:30", "16:00"], ["13:45", "15:30"]]) {
      expect(await apply({ startAt: at(startAt), endAt: at(endAt) })).toMatchObject({ updated: 1 });
      expect(closed()).toEqual([late.startAt]);
    }
    // To midnight only, and later from a Tuesday that is closed by then into an open Wednesday.
    const another = { id: "another", staffId: "artist-b" };
    expect(await apply({ ...another, startAt: at("14:30"), endAt: at("15:00") })).toMatchObject({ imported: 1 });
    expect(closed()).toEqual([late.startAt]);
    sqlite.exec(`${noTuesdays}; ${closeWeekday(3).replace("active = 0", "active = 1")}`);
    expect(await apply({ ...another, startAt: at("14:15"), endAt: at("15:15") })).toMatchObject({ updated: 1 });
    expect(closed()).toEqual([late.startAt, at("14:15")]);
  });

  it("does not report an open day, a closure beside the booking, of another store or made later", async () => {
    const { sqlite, apply, closed } = await osaka();
    sqlite.exec([closure(at("00:00"), at("01:00")), closure(at("02:30"), at("04:00")), closure(at("00:00"), at("05:00"), "kyoto")].join(";"));
    expect(await apply()).toMatchObject({ imported: 1 });
    sqlite.exec([noTuesdays, closure(at("01:30"), at("02:00"))].join(";"));
    // The booking's locks are taken again, although it did not move.
    sqlite.exec("DELETE FROM slot_locks WHERE owner_type = 'external_block' AND slot_at = '2026-09-29T01:00:00.000Z'");
    expect(await apply()).toMatchObject({ updated: 1 });
    expect(closed()).toEqual([]);
    // Nor when it moves inside the time that it had.
    expect(await apply({ startAt: at("01:15"), endAt: at("02:15") })).toMatchObject({ updated: 1 });
    expect(closed()).toEqual([]);
  });

  it("names a taken time first when the day is closed too", async () => {
    const { sqlite, resourceId, apply, taken, closed } = await osaka();
    sqlite.exec(noTuesdays);
    addMemo(sqlite, "memo", "osaka", at("02:00"), at("03:00"));
    addForeignMinimoLock(sqlite, "lock", "osaka", resourceId, at("06:00"));
    expect(await apply()).toMatchObject({ imported: 1 });
    expect(await apply({ startAt: at("05:00"), endAt: at("06:30") })).toMatchObject({ conflicts: 1 });
    expect(taken()).toEqual([booking.startAt, at("05:00")]);
    expect(closed()).toEqual([]);
  });

  it("still reports a taken time that a booking on a closed day grows into", async () => {
    const { sqlite, resourceId, apply, taken, closed } = await osaka();
    sqlite.exec(noTuesdays);
    expect(await apply({ endAt: at("02:00") })).toMatchObject({ imported: 1 });
    addForeignMinimoLock(sqlite, "lock", "osaka", resourceId, at("02:15"));
    for (let run = 0; run < 2; run += 1) expect(await apply()).toMatchObject({ conflicts: 1 });
    expect(closed()).toEqual([booking.startAt]);
    expect(taken()).toEqual([booking.startAt]);
  });

  it("reports one start once for each kind, when the day is closed and the other booking is gone", async () => {
    const { sqlite, apply, taken, closed } = await osaka();
    expect(await apply()).toMatchObject({ imported: 1 });
    sqlite.exec(noTuesdays);
    // The new stylist's time is taken, so the block waits where it was.
    addForeignMinimoLock(sqlite, "lock", "osaka", "resource_osaka_second", at("01:30"));
    expect(await apply({ staffId: "artist-b" })).toMatchObject({ conflicts: 1 });
    expect([taken(), closed()]).toEqual([[booking.startAt], []]);
    sqlite.exec("DELETE FROM slot_locks WHERE id = 'lock'");
    expect(await apply({ staffId: "artist-b" })).toMatchObject({ updated: 1 });
    expect(await apply({ staffId: "artist-b" })).toMatchObject({ updated: 0 });
    expect([taken(), closed()]).toEqual([[booking.startAt], [booking.startAt]]);
  });

  it("does not report a change to a booking that has ended", async () => {
    const { sqlite, apply, taken, closed } = await osaka();
    expect(await apply()).toMatchObject({ imported: 1 });
    sqlite.exec(noTuesdays);
    addMemo(sqlite, "memo", "osaka", at("03:00"), at("03:30"));
    for (const [endAt, seenAt] of [["03:00", "04:00"], ["03:30", "05:00"]]) {
      expect(await apply({ startAt: at("02:00"), endAt: at(endAt) }, Date.parse(at(seenAt)))).toMatchObject({ updated: 1 });
    }
    expect([taken(), closed()]).toEqual([[], []]);
  });
});
