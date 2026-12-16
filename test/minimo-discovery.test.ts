import { describe, expect, it } from "vitest";
import { loadAvailabilityInputs } from "../src/minimo/outbound";
import { runMinimoSync } from "../src/minimo/sync";
import { claimStoreLease } from "../src/minimo/state";
import { addForeignMinimoLock, createMinimoFixture } from "./helpers/minimo";

function fixture() {
  const f = createMinimoFixture("apply");
  f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
  return { ...f, db: f.db as unknown as D1Database, sqlite: f.db.sqlite };
}

const index = (id: string, date = "2026-09-29", status = 1) => ({ reservation_id: id,
  staff_id: "artist-kyoto", status, visit_datetime: `${date} 10:00:00` });
const page = (current: number, reservations: unknown[], total = 2) => Response.json({ reservations,
  _page: { current_page: current, entities: total, entities_by_page: 1, max_page: 2 } });

const october = (count: number, id: (n: number) => string, day = (n: number) => n) => Array.from({ length: count }, (_, n) =>
  index(id(n), new Date(Date.parse("2026-10-01T00:00:00Z") + day(n) * 86_400_000).toISOString().slice(0, 10)));

/** Each request takes a second. The catalogue lists `rows` (which a test may change) and each day lists its rows. */
function paced(f: ReturnType<typeof fixture>, rows: ReturnType<typeof index>[]) {
  const reads = { lists: 0, days: [] as string[] };
  const fetchImpl: typeof fetch = async (input, init) => {
    f.advance(1000);
    const url = new URL(String(input));
    if (url.pathname.endsWith("/reservations")) {
      reads.lists += 1;
      return Response.json({ reservations: rows,
        _page: { current_page: 1, entities: rows.length, entities_by_page: 100, max_page: rows.length ? 1 : 0 } });
    }
    if (url.pathname.endsWith("/schedule") && init?.method === "GET") {
      const date = url.searchParams.get("date")!;
      reads.days.push(date);
      return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" }, schedule: [],
        reservation: rows.filter((row) => row.visit_datetime.startsWith(date)).map((row) => ({ ...row, new_menu_entity: { time_required: 60 } })) }] });
    }
    return f.fetchImpl(input, init);
  };
  return { fetchImpl, reads };
}

/** Kyoto with a second mapped stylist and a booking whose time, stylist and status can change. */
function twoStylists() {
  const f = fixture();
  f.sqlite.exec(`DELETE FROM external_blocks WHERE source = 'admin_block';
    INSERT INTO store_resources (id, store_id, name, resource_type)
    VALUES ('resource_kyoto_second', 'kyoto', 'Second calendar', 'staff_calendar')`);
  f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([{ ...f.accounts[0], staff: [f.accounts[0].staff[0],
    { rimaUserId: "artist-kyoto-second", resourceId: "resource_kyoto_second", maxDurationMinutes: 90 }] }]);
  const booking = { staffId: "artist-kyoto", status: 1, date: "2026-09-29", time: "10:00", detailAvailable: true };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const row = { ...index("shared-booking", booking.date, booking.status), staff_id: booking.staffId,
      visit_datetime: `${booking.date} ${booking.time}:00` };
    const active = [1, 2].includes(booking.status);
    if (url.pathname.endsWith("/staffs")) return Response.json({ staffs: [{ staff_id: "artist-kyoto" }, { staff_id: "artist-kyoto-second" }] });
    if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: active ? [row] : [],
      _page: { current_page: 1, entities: active ? 1 : 0, entities_by_page: 100, max_page: active ? 1 : 0 } });
    if (url.pathname.endsWith("/reservations/shared-booking")) {
      return booking.detailAvailable ? Response.json({ reservation: row }) : new Response(null, { status: 404 });
    }
    if (url.pathname.endsWith("/schedule") && init?.method !== "POST") {
      const date = url.searchParams.get("date")!;
      return Response.json({ entries: ["artist-kyoto", "artist-kyoto-second"].map((staffId) => ({ staff: { rima_user_id: staffId },
        schedule: [`${date} 13:00:00`, `${date} 16:00:00`], reservation: date === booking.date && staffId === booking.staffId && active
          ? [{ ...row, new_menu_entity: { time_required: 90 } }] : [] })) });
    }
    return f.fetchImpl(input, init);
  };
  const locks = () => f.sqlite.prepare(`SELECT resource_id, COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'
    GROUP BY resource_id ORDER BY resource_id`).all();
  const block = () => f.sqlite.prepare("SELECT resource_id, minimo_staff_id, start_at, end_at, status FROM external_blocks WHERE source = 'minimo'").get();
  return { ...f, fetchImpl, booking, locks, block };
}

async function pollWithOldTime(f: ReturnType<typeof twoStylists>, resumed = false) {
  if (resumed) {
    const row = { id: "shared-booking", staffId: "artist-kyoto", status: "confirmed",
      date: "2026-09-29", startAt: "2026-09-29T01:00:00.000Z" };
    f.sqlite.prepare("UPDATE minimo_sync_state SET next_inbound_id=?, inbound_pass_json=? WHERE store_id='kyoto'")
      .run(row.id, JSON.stringify({ savedAt: new Date(f.now()).toISOString(), entries: [{ id: row.id, row }] }));
  }
  const reads = { detail: 0, catalogue: 0 };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/reservations")) {
      reads.catalogue++;
      return Response.json({ reservations: [index("shared-booking")],
        _page: { current_page: 1, entities: 1, entities_by_page: 100, max_page: 1 } });
    }
    if (url.pathname.endsWith("/reservations/shared-booking")) reads.detail++;
    return f.fetchImpl(input, init);
  };
  const store = (await runMinimoSync({ ...f, fetchImpl })).stores[0];
  expect(reads).toEqual({ detail: 1, catalogue: resumed ? 0 : 1 });
  return store;
}

describe("Minimo catalogue reconciliation", () => {
  it("moves only the verified import when a manually entered Google event covers the destination", async () => {
    const f = twoStylists();
    f.booking.date = "2026-09-30";
    await runMinimoSync(f);
    const resourceId = f.accounts[0].staff[0].resourceId;
    f.sqlite.exec("UPDATE external_blocks SET google_event_id = 'managed' WHERE source = 'minimo'");
    f.sqlite.prepare(`INSERT INTO external_blocks
      (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status, google_event_id)
      VALUES ('manual','kyoto',?,'google_calendar','ミニモ','2026-09-29T01:00:00.000Z','2026-09-29T02:45:00.000Z','active','original')`)
      .run(resourceId);
    const lock = f.sqlite.prepare(`INSERT INTO slot_locks (id,store_id,resource_id,slot_at,owner_type,owner_id,lock_status)
      VALUES (?, 'kyoto', ?, ?, 'external_block', 'manual', 'confirmed')`);
    for (let i = 0; i < 21; i++) {
      lock.run(`manual-${i}`, resourceId, new Date(Date.parse("2026-09-29T01:00:00Z") + i * 300_000).toISOString());
    }
    const untouched = () => [f.sqlite.prepare("SELECT * FROM external_blocks WHERE id='manual'").get(),
      f.sqlite.prepare("SELECT * FROM slot_locks WHERE owner_id='manual' ORDER BY id").all()];
    const manual = untouched();
    const jobs = () => f.sqlite.prepare(`SELECT COUNT(*) AS n FROM calendar_sync_jobs j JOIN external_blocks b ON b.id=j.owner_id
      WHERE b.google_event_id='managed' AND j.google_action='upsert'`).get();
    f.booking.date = "2026-09-29";
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 1, conflicts: 1, error: "minimo_inbound_conflict" });
    expect(f.block()).toMatchObject({ start_at: "2026-09-29T01:00:00.000Z", end_at: "2026-09-29T02:30:00.000Z" });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_id <> 'manual'").get()).toEqual({ n: 0 });
    expect(jobs()).toEqual({ n: 2 });
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 0, conflicts: 1 });
    expect(jobs()).toEqual({ n: 2 });
    expect(untouched()).toEqual(manual);
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs WHERE owner_id='manual'").get()).toEqual({ n: 0 });
    f.sqlite.close();
  });

  it.each(["confirmed", "wrong_time", "wrong_staff", "held", "missing"])(
    "releases the old time of a partly covered move only with consistent detail (%s)", async (kind) => {
      const f = fixture();
      await runMinimoSync(f);
      const resource = f.accounts[0].staff[0].resourceId;
      addForeignMinimoLock(f.sqlite, "other", "kyoto", resource, "2026-09-29T03:30:00.000Z");
      f.booking("12:00");
      f.advance(11 * 60_000);
      let reads = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        if (!new URL(String(input)).pathname.endsWith("/reservations/shared-booking")) return f.fetchImpl(input, init);
        reads += 1;
        if (kind === "missing") return new Response(null, { status: 404 });
        return Response.json({ reservation: { ...index("shared-booking"), status: kind === "held" ? 3 : 1,
          staff_id: kind === "wrong_staff" ? "other" : "artist-kyoto",
          visit_datetime: kind === "wrong_time" ? "2026-09-29 12:05:00" : "2026-09-29 12:00:00" } });
      };
      const moved = kind === "confirmed";
      const result = (await runMinimoSync({ ...f, fetchImpl })).stores[0];
      expect(reads).toBe(1);
      expect(result).toMatchObject({ updated: Number(moved), conflicts: 1, error: "minimo_inbound_conflict" });
      expect(f.sqlite.prepare("SELECT start_at FROM external_blocks WHERE source='minimo'").get())
        .toEqual({ start_at: moved ? "2026-09-29T03:00:00.000Z" : "2026-09-29T01:00:00.000Z" });
      expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type='external_block'").get())
        .toEqual({ n: moved ? 17 : 35 });
      expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE id='other'").get()).toEqual({ n: 1 });
      expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs").get()).toEqual({ n: moved ? 2 : 1 });
      f.sqlite.close();
    });

  it.each(["same day", "different day", "resumed pass"])("rechecks an old catalogue time against current detail and day (%s)", async (scenario) => {
    const f = twoStylists();
    await runMinimoSync(f);
    const nextDay = scenario !== "same day";
    if (nextDay) f.booking.date = "2026-09-30";
    else f.booking.time = "11:00";
    f.advance(11 * 60_000);
    expect(await pollWithOldTime(f, scenario === "resumed pass")).toMatchObject({ updated: 1, conflicts: 0 });
    expect(f.block()).toMatchObject({ start_at: nextDay ? "2026-09-30T01:00:00.000Z" : "2026-09-29T02:00:00.000Z" });
    f.sqlite.close();
  });

  it.each(["same time", "different time", "resumed pass"])("accepts a detail cancellation behind a stale confirmed catalogue (%s)", async scenario => {
    const f = twoStylists();
    if (scenario === "different time") f.booking.time = "11:00";
    await runMinimoSync(f);
    expect(f.locks()).toEqual([{ resource_id: f.accounts[0].staff[0].resourceId, n: 18 }]);
    f.booking.status = scenario === "resumed pass" ? 12 : 11;
    f.advance(11 * 60_000);
    expect(await pollWithOldTime(f, scenario === "resumed pass")).toMatchObject({ cancelled: 1, updated: 0, conflicts: 0 });
    expect(f.block()).toMatchObject({ status: "cancelled" });
    expect(f.locks()).toEqual([]);
    f.advance(11 * 60_000);
    expect(await pollWithOldTime(f)).toMatchObject({ cancelled: 0, imported: 0, updated: 0 });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs WHERE google_action = 'delete'").get()).toEqual({ n: 1 });
    f.sqlite.close();
  });

  it("uses one detail read when the catalogue is stale and the new time is occupied", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    // Even the original end has passed by the time the stale page is observed.
    f.advance(4 * 3_600_000);
    f.booking.date = "2026-09-30";
    addForeignMinimoLock(f.sqlite, "other", "kyoto", f.accounts[0].staff[0].resourceId, "2026-09-30T01:30:00.000Z");
    expect(await pollWithOldTime(f)).toMatchObject({ updated: 1, conflicts: 1 });
    expect(f.locks()).toEqual([{ resource_id: f.accounts[0].staff[0].resourceId, n: 17 }]);
    f.sqlite.close();
  });

  it("does not use an unverified detail to replace a stale time", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    const before = f.block();
    f.booking.time = "11:00";
    f.booking.detailAvailable = false;
    f.advance(11 * 60_000);
    expect(await pollWithOldTime(f)).toMatchObject({ updated: 0, error: "minimo_catalogue_changed" });
    expect(f.block()).toEqual(before);
    expect(f.locks()).toEqual([{ resource_id: f.accounts[0].staff[0].resourceId, n: 18 }]);
    f.sqlite.close();
  });

  it("requires detail for a stylist change first seen after the original booking ended", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    const before = f.block();
    f.booking.date = "2026-09-30";
    f.booking.staffId = "artist-kyoto-second";
    f.booking.detailAvailable = false;
    f.advance(4 * 3_600_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 0, error: "minimo_reservation_unresolved" });
    expect(f.block()).toEqual(before);
    f.sqlite.close();
  });

  it("follows a listed time change once after the old and new intervals have both ended", async () => {
    const f = fixture();
    await runMinimoSync(f);
    f.booking("09:30");
    f.advance(4 * 3_600_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 1, conflicts: 0 });
    expect(f.sqlite.prepare("SELECT start_at FROM external_blocks WHERE source='minimo'").get())
      .toEqual({ start_at: "2026-09-29T00:30:00.000Z" });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type='external_block'").get()).toEqual({ n: 0 });
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 0 });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs").get()).toEqual({ n: 2 });
    f.sqlite.close();
  });

  it("discovers every page and imports a future appointment beyond the outbound window", async () => {
    const f = fixture();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) return url.searchParams.get("page") === "1"
        ? page(1, [index("shared-booking")]) : page(2, [index("future", "2026-12-30")]);
      if (url.pathname.endsWith("/schedule") && url.searchParams.get("date") === "2026-12-30") {
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" }, schedule: [],
          reservation: [{ ...index("future", "2026-12-30"), new_menu_entity: { time_required: 60 } }] }] });
      }
      return f.fetchImpl(input, init);
    };
    const result = await runMinimoSync({ ...f, fetchImpl });
    expect(result.stores[0]).toMatchObject({ outcome: "complete", imported: 2 });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE slot_at >= '2026-12-30'").get()).toEqual({ n: 12 });
    f.sqlite.close();
  });

  it("never writes availability for an imported day beyond the outbound window", async () => {
    const f = fixture();
    const posted: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) return url.searchParams.get("page") === "1"
        ? page(1, [index("shared-booking")]) : page(2, [index("future", "2026-12-30")]);
      if (url.pathname.endsWith("/schedule") && init?.method === "POST") {
        posted.push((JSON.parse(String(init.body)) as { date: string }).date);
      }
      if (url.pathname.endsWith("/schedule") && url.searchParams.get("date") === "2026-12-30") {
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" },
          schedule: ["2026-12-30 13:00:00", "2026-12-30 16:00:00"],
          reservation: [{ ...index("future", "2026-12-30"), new_menu_entity: { time_required: 60 } }] }] });
      }
      return f.fetchImpl(input, init);
    };
    const result = await runMinimoSync({ ...f, fetchImpl });
    // The booking beyond the window is imported, but its day's other open slots stay open on Minimo.
    expect(posted).not.toContain("2026-12-30");
    expect(result.stores[0]).toMatchObject({ outcome: "complete", imported: 2 });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_schedule_state WHERE date = '2026-12-30'").get()).toEqual({ n: 0 });
    f.sqlite.close();
  });

  it.each(["duplicate", "count_change", "truncated"])("keeps existing locks when pagination is %s", async kind => {
    const f = fixture();
    await runMinimoSync(f);
    const before = f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all();
    f.advance(11 * 60_000);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) {
        if (url.searchParams.get("page") === "1") return page(1, [index("other")]);
        if (kind === "duplicate") return page(2, [index("other")]);
        return page(2, [], kind === "count_change" ? 1 : 2);
      }
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ error: "minimo_catalogue_changed" });
    expect(f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all()).toEqual(before);
    f.sqlite.close();
  });

  it("retries inbound at its own interval after a catalogue race, without the provider cooldown", async () => {
    const f = fixture();
    await runMinimoSync(f);
    f.advance(11 * 60_000);
    const changing: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) {
        return url.searchParams.get("page") === "1" ? page(1, [index("other")]) : page(2, [], 1);
      }
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl: changing })).stores[0]).toMatchObject({ outcome: "failed", error: "minimo_catalogue_changed" });
    expect(f.sqlite.prepare("SELECT next_attempt_at, consecutive_failures, inbound_error FROM minimo_sync_state").get())
      .toEqual({ next_attempt_at: "2026-09-29T00:00:00.000Z", consecutive_failures: 0, inbound_error: "minimo_catalogue_changed" });
    f.advance(11 * 60_000);
    await runMinimoSync(f);
    expect(f.sqlite.prepare("SELECT last_inbound_success_at, inbound_error FROM minimo_sync_state").get())
      .toEqual({ last_inbound_success_at: new Date(f.now()).toISOString(), inbound_error: null });
    f.sqlite.close();
  });

  it("records no outbound attempt when a store's first inbound pass ends before outbound may run", async () => {
    const f = fixture();
    const changing: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) {
        return url.searchParams.get("page") === "1" ? page(1, [index("other")]) : page(2, [], 1);
      }
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl: changing })).stores[0]).toMatchObject({ outcome: "failed", error: "minimo_catalogue_changed" });
    expect(f.sqlite.prepare("SELECT last_attempt_at, last_inbound_attempt_at FROM minimo_sync_state").get())
      .toEqual({ last_attempt_at: null, last_inbound_attempt_at: new Date(f.now()).toISOString() });
    f.sqlite.close();
  });

  it("keeps inbound on its cadence while an outbound day lacks a mapped staff member", async () => {
    const f = fixture();
    const missing: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/schedule") && url.searchParams.get("date") === "2026-09-30") {
        return Response.json({ entries: [] });
      }
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl: missing })).stores[0]).toMatchObject({ outcome: "attention", error: "minimo_staff_missing" });
    expect(f.sqlite.prepare("SELECT next_attempt_at, next_outbound_at, consecutive_failures, last_error FROM minimo_sync_state").get())
      .toEqual({ next_attempt_at: "2026-09-29T00:00:00.000Z", next_outbound_at: new Date(f.now() + 30 * 60_000).toISOString(),
        consecutive_failures: 0, last_error: "minimo_staff_missing" });
    f.advance(11 * 60_000);
    f.booking("11:00");
    expect((await runMinimoSync({ ...f, fetchImpl: missing })).stores[0]).toMatchObject({ updated: 1 });
    f.sqlite.close();
  });

  it.each([11, 12])("does not resurrect detail cancellation %i from a stale daily schedule", async status => {
    const f = fixture();
    await runMinimoSync(f);
    f.advance(31 * 60_000);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: [],
        _page: { current_page: 1, entities: 0, entities_by_page: 100, max_page: 0 } });
      if (url.pathname.endsWith("/reservations/shared-booking")) return Response.json({ reservation: {
        reservation_id: "shared-booking", staff_id: "artist-kyoto", status } });
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ cancelled: 1 });
    expect(f.sqlite.prepare("SELECT status FROM external_blocks WHERE source='minimo'").get()).toEqual({ status: "cancelled" });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks").get()).toEqual({ n: 0 });
    f.sqlite.close();
  });

  it("requires detail cancellation even if the active-list filter returns a cancelled row", async () => {
    const f = fixture();
    await runMinimoSync(f);
    const before = f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all();
    f.advance(11 * 60_000);
    const fetchImpl: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/reservations")) return Response.json({
        reservations: [index("shared-booking", "2026-09-29", 12)],
        _page: { current_page: 1, entities: 1, entities_by_page: 100, max_page: 1 } });
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0].cancelled).toBe(0);
    expect(f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all()).toEqual(before);
    f.sqlite.close();
  });

  it("releases the lock when the active list still returns a cancelled row and the detail confirms the cancellation", async () => {
    const f = fixture();
    await runMinimoSync(f);
    f.advance(11 * 60_000);
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) return Response.json({
        reservations: [index("shared-booking", "2026-09-29", 12)],
        _page: { current_page: 1, entities: 1, entities_by_page: 100, max_page: 1 } });
      if (url.pathname.endsWith("/reservations/shared-booking")) return Response.json({ reservation: {
        reservation_id: "shared-booking", staff_id: "artist-kyoto", status: 12 } });
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ cancelled: 1 });
    expect(f.sqlite.prepare("SELECT status FROM external_blocks WHERE source='minimo'").get()).toEqual({ status: "cancelled" });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'").get()).toEqual({ n: 0 });
    f.sqlite.close();
  });

  it("checks detail before a stale future view can reactivate an expired cancellation tombstone", async () => {
    const f = fixture();
    await runMinimoSync(f);
    f.advance(11 * 60_000);
    f.booking("10:00", 12, false);
    await runMinimoSync(f);
    f.advance(2 * 86_400_000);
    let details = 0;
    const future = index("shared-booking", "2026-10-02");
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: [future],
        _page: { current_page: 1, entities: 1, entities_by_page: 100, max_page: 1 } });
      if (url.pathname.endsWith("/reservations/shared-booking")) details += 1;
      if (url.pathname.endsWith("/schedule") && url.searchParams.get("date") === "2026-10-02") {
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" }, schedule: [],
          reservation: [{ ...future, new_menu_entity: { time_required: 60 } }] }] });
      }
      return f.fetchImpl(input, init);
    };
    await runMinimoSync({ ...f, fetchImpl });
    expect(details).toBe(1);
    expect(f.sqlite.prepare("SELECT status FROM external_blocks WHERE source='minimo'").get()).toEqual({ status: "cancelled" });
    expect(f.sqlite.prepare("SELECT count(*) AS n FROM slot_locks").get()).toEqual({ n: 0 });
    f.sqlite.close();
  });

  it.each([404, 999])("retains locks and reports attention for unresolved detail %i", async status => {
    const f = fixture();
    await runMinimoSync(f);
    const before = f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all();
    f.advance(11 * 60_000);
    f.booking("10:00", status, false);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ outcome: "attention", error: "minimo_reservation_unresolved" });
    expect(f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all()).toEqual(before);
    f.sqlite.close();
  });

  it("holds moved appointments when catalogue and daily snapshots disagree", async () => {
    const f = fixture();
    await runMinimoSync(f);
    const before = f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all();
    f.advance(11 * 60_000);
    const fetchImpl: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/reservations")) return Response.json({
        reservations: [{ ...index("shared-booking"), visit_datetime: "2026-09-29 11:00:00" }],
        _page: { current_page: 1, entities: 1, entities_by_page: 100, max_page: 1 } });
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0].error).toBe("minimo_catalogue_changed");
    expect(f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all()).toEqual(before);
    f.sqlite.close();
  });

  it("moves an imported booking, its locks and its Google event to the mapped stylist Minimo moved it to", async () => {
    const f = twoStylists();
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ outcome: "complete", imported: 1 });
    expect(f.block()).toMatchObject({ resource_id: f.accounts[0].staff[0].resourceId, minimo_staff_id: "artist-kyoto" });
    // Same day and time; only the stylist changes, so the catalogue, the detail and the day schedule all show the new one.
    f.booking.staffId = "artist-kyoto-second";
    f.advance(11 * 60_000);
    const moved = (await runMinimoSync(f)).stores[0];
    expect(moved).toMatchObject({ outcome: "complete", updated: 1, conflicts: 0 });
    expect(moved.error).toBeUndefined();
    expect(f.block()).toEqual({ resource_id: "resource_kyoto_second", minimo_staff_id: "artist-kyoto-second",
      start_at: "2026-09-29T01:00:00.000Z", end_at: "2026-09-29T02:30:00.000Z", status: "active" });
    expect(f.locks()).toEqual([{ resource_id: "resource_kyoto_second", n: 18 }]);
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs WHERE owner_type = 'external_block' AND google_action = 'upsert'").get())
      .toEqual({ n: 2 });
    f.sqlite.close();
  });

  it("keeps a moved booking's old block and locks, and locks the free part of the new stylist's time, while that time is taken", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    const original = f.block();
    addForeignMinimoLock(f.sqlite, "foreign-lock", "kyoto", "resource_kyoto_second", "2026-09-29T01:30:00.000Z");
    f.booking.staffId = "artist-kyoto-second";
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 0, conflicts: 1, error: "minimo_inbound_conflict" });
    expect(f.block()).toEqual(original);
    expect(f.locks()).toEqual([{ resource_id: f.accounts[0].staff[0].resourceId, n: 18 }, { resource_id: "resource_kyoto_second", n: 17 }]
      .sort((a, b) => a.resource_id.localeCompare(b.resource_id)));
    // Once the new stylist's time is free, the next pass completes the move and releases the old stylist's time.
    f.sqlite.exec("DELETE FROM slot_locks WHERE id = 'foreign-lock'");
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 1, conflicts: 0 });
    expect(f.block()).toMatchObject({ resource_id: "resource_kyoto_second", minimo_staff_id: "artist-kyoto-second" });
    expect(f.locks()).toEqual([{ resource_id: "resource_kyoto_second", n: 18 }]);
    f.sqlite.close();
  });

  it("keeps visiting an import that holds a future lock after its stored end, so a later cancellation releases that lock", async () => {
    const f = fixture();
    await runMinimoSync(f);
    // Minimo moves the 10:00 JST booking to the next day's 10:00, where 10:30 is taken locally.
    addForeignMinimoLock(f.sqlite, "foreign-lock", "kyoto", f.accounts[0].staff[0].resourceId, "2026-09-30T01:30:00.000Z");
    let status = 1;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const row = { ...index("shared-booking", "2026-09-30"), status };
      if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: status === 1 ? [row] : [],
        _page: { current_page: 1, entities: status === 1 ? 1 : 0, entities_by_page: 100, max_page: status === 1 ? 1 : 0 } });
      if (url.pathname.endsWith("/reservations/shared-booking")) {
        // While the move is unverified the stored end can pass before the destination.
        return status === 1 ? new Response(null, { status: 404 }) : Response.json({ reservation: row });
      }
      if (url.pathname.endsWith("/schedule") && init?.method !== "POST") {
        const date = url.searchParams.get("date")!;
        const open = f.remote.get(`salon-kyoto:${date}`) ?? [`${date} 13:00:00`, `${date} 16:00:00`];
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" }, schedule: open,
          reservation: date === "2026-09-30" && status === 1 ? [{ ...row, new_menu_entity: { time_required: 90 } }] : [] }] });
      }
      return f.fetchImpl(input, init);
    };
    const blockLocks = () => f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'").get();
    f.advance(11 * 60_000);
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ conflicts: 1 });
    expect(blockLocks()).toEqual({ n: 18 + 17 });
    // The block's stored end, 11:30 JST, passes; then Minimo cancels the booking, so the catalogue stops listing it.
    f.advance(3 * 3_600_000);
    status = 12;
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ cancelled: 1 });
    expect(blockLocks()).toEqual({ n: 0 });
    expect(f.sqlite.prepare("SELECT status FROM external_blocks WHERE source = 'minimo'").get()).toEqual({ status: "cancelled" });
    f.sqlite.close();
  });

  it.each([true, false])("frees an import's future locks when Minimo moves it to a time that has already ended (conflicted first: %s)", async (conflicted) => {
    const f = fixture();
    await runMinimoSync(f);
    if (conflicted) addForeignMinimoLock(f.sqlite, "foreign-lock", "kyoto", f.accounts[0].staff[0].resourceId, "2026-09-30T01:30:00.000Z");
    let visit = "2026-09-30 10:00:00";
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const row = { ...index("shared-booking"), visit_datetime: visit };
      if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: [row],
        _page: { current_page: 1, entities: 1, entities_by_page: 100, max_page: 1 } });
      if (url.pathname.endsWith("/reservations/shared-booking")) return Response.json({ reservation: row });
      if (url.pathname.endsWith("/schedule") && init?.method !== "POST") {
        const date = url.searchParams.get("date")!;
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" },
          schedule: f.remote.get(`salon-kyoto:${date}`) ?? [`${date} 13:00:00`, `${date} 16:00:00`],
          reservation: visit.startsWith(date) ? [{ ...row, new_menu_entity: { time_required: 90 } }] : [] }] });
      }
      return f.fetchImpl(input, init);
    };
    const ahead = () => f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block' AND slot_at >= '2026-09-30'").get();
    f.advance(11 * 60_000);
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ conflicts: conflicted ? 1 : 0 });
    expect(ahead()).toEqual({ n: conflicted ? 17 : 18 });
    // Minimo moves it to 13:00-14:30 JST the same day, where 13:30 is taken locally; the next pass runs at 15:00 JST,
    // after it ended. An ended time cannot conflict with availability, so the block follows it and holds no locks.
    visit = "2026-09-29 13:00:00";
    addForeignMinimoLock(f.sqlite, "ended-lock", "kyoto", f.accounts[0].staff[0].resourceId, "2026-09-29T04:30:00.000Z");
    f.advance(Date.parse("2026-09-29T06:00:00.000Z") - f.now());
    const moved = (await runMinimoSync({ ...f, fetchImpl })).stores[0];
    expect(moved).toMatchObject({ outcome: "complete", imported: 0, updated: 1, conflicts: 0 });
    expect(moved.error).toBeUndefined();
    expect(f.sqlite.prepare("SELECT start_at, end_at, status FROM external_blocks WHERE source = 'minimo'").get())
      .toEqual({ start_at: "2026-09-29T04:00:00.000Z", end_at: "2026-09-29T05:30:00.000Z", status: "active" });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'").get()).toEqual({ n: 0 });
    expect(f.sqlite.prepare("SELECT id FROM slot_locks WHERE owner_id = 'foreign' ORDER BY id").all())
      .toEqual([{ id: "ended-lock" }, ...(conflicted ? [{ id: "foreign-lock" }] : [])]);
    // The next pass changes nothing.
    const state = () => [f.sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all(),
      f.sqlite.prepare("SELECT * FROM external_blocks WHERE source = 'minimo'").all(),
      f.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs").get(),
      f.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'minimo_sync_conflict'").get()];
    const before = state();
    f.advance(11 * 60_000);
    const next = (await runMinimoSync({ ...f, fetchImpl })).stores[0];
    expect(next).toMatchObject({ outcome: "complete", imported: 0, updated: 0, cancelled: 0, conflicts: 0 });
    expect(next.error).toBeUndefined();
    expect(state()).toEqual(before);
    f.sqlite.close();
  });

  it("releases an import's locks when Minimo cancels it after its stylist has left the mapping", async () => {
    const f = twoStylists();
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ imported: 1 });
    // Minimo moves the booking to the next day's 10:00 JST, where 10:30 is taken locally.
    addForeignMinimoLock(f.sqlite, "foreign-lock", "kyoto", f.accounts[0].staff[0].resourceId, "2026-09-30T01:30:00.000Z");
    f.booking.date = "2026-09-30";
    f.booking.detailAvailable = false;
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ conflicts: 1 });
    expect(f.locks()).toEqual([{ resource_id: f.accounts[0].staff[0].resourceId, n: 18 + 17 }]);
    // After the block's stored end, the review accepts removing its stylist from the mapping.
    f.advance(3 * 3_600_000);
    f.booking.detailAvailable = true;
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([{ ...f.accounts[0],
      staff: [{ rimaUserId: "artist-kyoto-second", resourceId: "resource_kyoto_second", maxDurationMinutes: 90 }] }]);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ outcome: "complete" });
    f.booking.status = 12;
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ cancelled: 1 });
    expect(f.locks()).toEqual([]);
    expect(f.block()).toMatchObject({ minimo_staff_id: "artist-kyoto", status: "cancelled" });
    f.sqlite.close();
  });

  it("imports a re-confirmed booking on the stylist's new resource after an accepted remap", async () => {
    const f = fixture();
    // Without local busy time outbound owns nothing, so moving the stylist to a second calendar needs no review.
    f.sqlite.exec(`DELETE FROM external_blocks WHERE source = 'admin_block';
      INSERT INTO store_resources (id, store_id, name, resource_type) VALUES ('resource_kyoto_second', 'kyoto', 'Second calendar', 'staff_calendar')`);
    await runMinimoSync(f);
    f.booking("10:00", 12, false);
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ cancelled: 1 });
    // The cancelled import's tombstone still names the first calendar when Minimo confirms the booking again.
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([{ ...f.accounts[0],
      staff: [{ ...f.accounts[0].staff[0], resourceId: "resource_kyoto_second" }] }]);
    f.booking("10:00");
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 1, conflicts: 0 });
    expect(f.sqlite.prepare("SELECT resource_id, status FROM external_blocks WHERE source = 'minimo'").get())
      .toEqual({ resource_id: "resource_kyoto_second", status: "active" });
    expect(f.sqlite.prepare(`SELECT resource_id, COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'
      GROUP BY resource_id`).all()).toEqual([{ resource_id: "resource_kyoto_second", n: 18 }]);
    f.sqlite.close();
  });

  it("reactivates a cancelled import under the mapped stylist Minimo now names, after fresh detail", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    f.booking.status = 12;
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ cancelled: 1 });
    f.booking.staffId = "artist-kyoto-second";
    f.booking.status = 1;
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 1, conflicts: 0 });
    expect(f.block()).toMatchObject({ resource_id: "resource_kyoto_second", minimo_staff_id: "artist-kyoto-second", status: "active" });
    expect(f.locks()).toEqual([{ resource_id: "resource_kyoto_second", n: 18 }]);
    f.sqlite.close();
  });

  it("ends outbound as partial before a menu read it has no time for, instead of a provider failure", async () => {
    const f = twoStylists();
    let menus = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/recruitment/menus")) {
        menus += 1;
        f.advance(9000);
      }
      return f.fetchImpl(input, init);
    };
    // Inbound ends 15 seconds before the run does, which leaves outbound time for one slow menu read but not two.
    let late = false;
    const db = { batch: f.db.batch.bind(f.db), prepare: (sql: string) => {
      // The runner reads the store's state again after each store's run, here after its inbound pass.
      if (!late && sql === "SELECT * FROM minimo_sync_state WHERE store_id = ?") {
        late = true;
        f.advance(165_000);
      }
      return f.db.prepare(sql);
    } } as unknown as D1Database;
    const start = new Date(f.now()).toISOString();
    expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0]).toMatchObject({ outcome: "partial", dates: 0 });
    expect(menus).toBe(1);
    expect(f.sqlite.prepare("SELECT consecutive_failures, paused_reason, next_attempt_at, last_error FROM minimo_sync_state").get())
      .toEqual({ consecutive_failures: 0, paused_reason: null, next_attempt_at: start, last_error: null });
    f.sqlite.close();
  });

  it("keeps a resumed sweep's earlier error when its menu check runs out of time", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    // The sweep resumes at tomorrow and carries an unresolved error from an earlier day.
    f.sqlite.exec("UPDATE minimo_sync_state SET next_date = '2026-09-30', sweep_error = 'minimo_write_review_required'");
    f.advance(31 * 60_000);
    const fetchImpl: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/recruitment/menus")) f.advance(9000);
      return f.fetchImpl(input, init);
    };
    // As above, outbound has time for one 9-second menu read but not two.
    let late = false;
    const db = { batch: f.db.batch.bind(f.db), prepare: (sql: string) => {
      if (!late && sql === "SELECT * FROM minimo_sync_state WHERE store_id = ?") {
        late = true;
        f.advance(165_000);
      }
      return f.db.prepare(sql);
    } } as unknown as D1Database;
    expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0])
      .toMatchObject({ outcome: "partial", dates: 0, error: "minimo_write_review_required" });
    expect(f.sqlite.prepare("SELECT next_date, sweep_error, last_error FROM minimo_sync_state").get()).toEqual({
      next_date: "2026-09-30", sweep_error: "minimo_write_review_required", last_error: "minimo_write_review_required" });
    f.sqlite.close();
  });

  it("previews a stylist move without moving the block or its locks", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    const [block, locks] = [f.block(), f.locks()];
    f.booking.staffId = "artist-kyoto-second";
    f.advance(11 * 60_000);
    expect((await runMinimoSync({ ...f, env: { ...f.env, MINIMO_SYNC_MODE: "preview" } })).stores[0]).toMatchObject({ updated: 1 });
    expect(f.block()).toEqual(block);
    expect(f.locks()).toEqual(locks);
    f.sqlite.close();
  });

  it.each([
    // An explicit detail cancellation releases the block whichever mapped stylist it names.
    { kind: "a cancellation naming the other stylist", staffId: "artist-kyoto-second", status: 12, cancelled: 1, locks: 0, error: undefined },
    // A cancellation frees the block even when the booking was first moved to a stylist outside the mapping.
    { kind: "a cancellation naming an unmapped stylist", staffId: "artist-unmapped", status: 12, cancelled: 1, locks: 0, error: undefined },
    // A stylist outside the mapping cannot be followed, so the old block keeps occupying its time.
    { kind: "a move to an unmapped stylist", staffId: "artist-unmapped", status: 1, cancelled: 0, locks: 18, error: "minimo_reservation_unresolved" }
  ])("follows the detail for $kind", async ({ staffId, status, cancelled, locks, error }) => {
    const f = twoStylists();
    await runMinimoSync(f);
    f.booking.staffId = staffId;
    f.booking.status = status;
    f.advance(11 * 60_000);
    const result = (await runMinimoSync(f)).stores[0];
    expect(result).toMatchObject({ cancelled });
    expect(result.error).toBe(error);
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'").get()).toEqual({ n: locks });
    expect(f.block()).toMatchObject({ resource_id: f.accounts[0].staff[0].resourceId, minimo_staff_id: "artist-kyoto",
      status: cancelled ? "cancelled" : "active" });
    // A released block also queues the delete of its Google event.
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM calendar_sync_jobs WHERE owner_type = 'external_block' AND google_action = 'delete'").get())
      .toEqual({ n: cancelled });
    f.sqlite.close();
  });

  it("still frees the block when a booking refused as a move to an unmapped stylist is cancelled in a later poll", async () => {
    const f = twoStylists();
    await runMinimoSync(f);
    f.booking.staffId = "artist-unmapped";
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ cancelled: 0, error: "minimo_reservation_unresolved" });
    expect(f.locks()).toEqual([{ resource_id: f.accounts[0].staff[0].resourceId, n: 18 }]);
    f.booking.status = 12;
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ cancelled: 1, error: undefined });
    expect(f.locks()).toEqual([]);
    expect(f.block()).toMatchObject({ minimo_staff_id: "artist-kyoto", status: "cancelled" });
    // The released block stays released and quiet on the next poll.
    f.advance(11 * 60_000);
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ imported: 0, updated: 0, cancelled: 0, conflicts: 0, error: undefined });
    expect(f.locks()).toEqual([]);
    expect(f.block()).toMatchObject({ status: "cancelled" });
    f.sqlite.close();
  });

  it("resumes a bounded inbound sweep instead of losing every appointment beyond its deadline", async () => {
    const f = fixture();
    const rows = Array.from({ length: 40 }, (_, n) => index(`${n % 2 === 0 ? "a" : "B"}-${String(n).padStart(2, "0")}`,
      new Date(Date.parse("2026-10-01T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10)));
    const fetchImpl: typeof fetch = async (input, init) => {
      f.advance(1000);
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: rows,
        _page: { current_page: 1, entities: rows.length, entities_by_page: 100, max_page: 1 } });
      if (url.pathname.endsWith("/schedule") && init?.method === "GET") {
        const row = rows.find(row => row.visit_datetime.startsWith(url.searchParams.get("date")!));
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" }, schedule: [],
          reservation: row ? [{ ...row, new_menu_entity: { time_required: 60 } }] : [] }] });
      }
      return f.fetchImpl(input, init);
    };
    const first = (await runMinimoSync({ ...f, fetchImpl })).stores[0];
    expect(first).toMatchObject({ outcome: "partial" });
    expect(first.imported).toBeGreaterThan(0);
    expect(first.imported).toBeLessThan(40);
    expect(f.sqlite.prepare("SELECT next_inbound_id,last_inbound_success_at FROM minimo_sync_state").get())
      .toMatchObject({ next_inbound_id: expect.any(String), last_inbound_success_at: null });
    // The segment that ran out of time saves the entry it did not reach, with the rest of the pass from there.
    const left = rows.slice(first.imported).map((row) => row.reservation_id);
    const saved = f.sqlite.prepare("SELECT next_inbound_id, inbound_pass_json FROM minimo_sync_state").get() as
      { next_inbound_id: string; inbound_pass_json: string };
    expect(saved.next_inbound_id).toBe(left[0]);
    expect((JSON.parse(saved.inbound_pass_json) as { entries: { id: string }[] }).entries.map((entry) => entry.id)).toEqual(left);
    f.advance(10 * 60_000);
    const second = (await runMinimoSync({ ...f, fetchImpl })).stores[0];
    expect(second.error).toBeUndefined();
    expect(first.imported + second.imported).toBe(40);
    expect(f.sqlite.prepare("SELECT next_inbound_id,last_inbound_success_at FROM minimo_sync_state").get())
      .toMatchObject({ next_inbound_id: null, last_inbound_success_at: expect.any(String) });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source='minimo'").get()).toEqual({ n: 40 });
    f.sqlite.close();
  });

  it("reads the catalogue once per pass and resumes later segments from its saved entries", async () => {
    const f = fixture();
    const { fetchImpl, reads } = paced(f, october(40, (n) => `c-${String(n).padStart(2, "0")}`));
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ outcome: "partial" });
    expect(reads.lists).toBe(1);
    f.advance(10 * 60_000);
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ outcome: "complete" });
    expect(reads.lists).toBe(1);
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get()).toEqual({ n: 40 });
    expect(f.sqlite.prepare("SELECT next_inbound_id, inbound_pass_json FROM minimo_sync_state").get())
      .toEqual({ next_inbound_id: null, inbound_pass_json: null });
    f.sqlite.close();
  });

  it("saves the inbound cursor once per entry, since the next entry's save repeats the one after it", async () => {
    const f = fixture();
    f.sqlite.exec(`CREATE TABLE cursor_writes (n INTEGER);
      CREATE TRIGGER count_cursor_writes AFTER UPDATE OF next_inbound_id ON minimo_sync_state BEGIN INSERT INTO cursor_writes VALUES (1); END`);
    const { fetchImpl } = paced(f, october(5, (n) => `w-${n}`));
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ outcome: "complete", imported: 5 });
    // One save before each of the 5 entries (the old after-entry save made it 10), plus two from outside the entry loop.
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM cursor_writes").get()).toEqual({ n: 7 });
    f.sqlite.close();
  });

  it("carries an entry's error in the cursor saves that follow it", async () => {
    const f = fixture();
    f.sqlite.exec(`CREATE TABLE cursor_errors (n INTEGER PRIMARY KEY AUTOINCREMENT, error TEXT);
      CREATE TRIGGER log_cursor_errors AFTER UPDATE OF next_inbound_id ON minimo_sync_state
      BEGIN INSERT INTO cursor_errors (error) VALUES (NEW.inbound_sweep_error); END`);
    const paceFetch = paced(f, october(3, (n) => `e-${n}`)).fetchImpl;
    // The second day's schedule no longer shows its booking, so that entry ends with an error and the pass goes on.
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/schedule") && init?.method === "GET" && url.searchParams.get("date") === "2026-10-02") {
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" }, schedule: [], reservation: [] }] });
      }
      return paceFetch(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ imported: 2 });
    // The saves before entries one, two and three: the third already holds the second entry's error.
    expect((f.sqlite.prepare("SELECT error FROM cursor_errors ORDER BY n LIMIT 3").all() as { error: string | null }[])
      .map((row) => row.error)).toEqual([null, null, "minimo_catalogue_changed"]);
    f.sqlite.close();
  });

  it("works through a pass in day order, so each day's schedule is read once", async () => {
    const f = fixture();
    // 60 bookings on 30 days, numbered so that ID order visits every day twice, 30 bookings apart.
    // The second booking on each day is at 14:00, so the two never compete for the stylist's 10:00.
    const rows = october(60, (n) => `d-${String(n).padStart(2, "0")}`, (n) => n % 30)
      .map((row, n) => n < 30 ? row : { ...row, visit_datetime: row.visit_datetime.replace("10:00", "14:00") });
    const { fetchImpl, reads } = paced(f, rows);
    const runs = [];
    for (let run = 0; run < 4 && (run === 0 || (f.sqlite.prepare("SELECT next_inbound_id FROM minimo_sync_state").get() as
      { next_inbound_id: string | null }).next_inbound_id); run += 1) {
      runs.push((await runMinimoSync({ ...f, fetchImpl })).stores[0]);
      f.advance(10 * 60_000);
    }
    expect(runs.at(-1)).toMatchObject({ outcome: "complete" });
    expect(runs.map((run) => run.conflicts ?? 0)).toEqual(runs.map(() => 0));
    expect(runs.map((run) => run.error)).toEqual(runs.map(() => undefined));
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get()).toEqual({ n: 60 });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_type = 'external_block'").get()).toEqual({ n: 60 * 12 });
    // Thirty days, plus at most the one day the two segments split.
    expect(reads.days.filter((date) => date >= "2026-10-01").length).toBeLessThanOrEqual(31);
    f.sqlite.close();
  });

  it("leaves catalogue rows dated before yesterday out of a pass, so forgotten past visits cost no day reads", async () => {
    const f = fixture();
    // Visits Minimo still lists as confirmed two days ago, yesterday (one could still run past midnight) and today.
    const { fetchImpl, reads } = paced(f, ["2026-09-27", "2026-09-28", "2026-09-29"].map((date) => index(`v-${date}`, date)));
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ outcome: "complete" });
    expect(reads.days.filter((date) => date < "2026-09-29")).toEqual(["2026-09-28"]);
    f.sqlite.close();
  });

  it("leaves a booking added during a pass to the next pass, which reads a fresh catalogue", async () => {
    const f = fixture();
    const rows = october(40, (n) => `c-${String(n).padStart(2, "0")}`);
    const { fetchImpl } = paced(f, rows);
    await runMinimoSync({ ...f, fetchImpl });
    // It sorts before every saved entry; the running pass keeps checking the snapshot it started with.
    rows.unshift({ ...index("a-added", "2026-10-01"), visit_datetime: "2026-10-01 14:00:00" });
    const added = () => f.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE minimo_reservation_id = 'a-added'").get();
    f.advance(10 * 60_000);
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ outcome: "complete" });
    expect(added()).toEqual({ n: 0 });
    f.advance(11 * 60_000);
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ imported: 1, conflicts: 0, error: undefined });
    expect(added()).toEqual({ n: 1 });
    expect(f.sqlite.prepare(`SELECT COUNT(*) AS n FROM slot_locks WHERE owner_id =
      (SELECT id FROM external_blocks WHERE minimo_reservation_id = 'a-added')`).get()).toEqual({ n: 12 });
    f.sqlite.close();
  });

  it("starts a new pass from a fresh catalogue when its saved entries have waited more than an hour", async () => {
    const f = fixture();
    const { fetchImpl, reads } = paced(f, october(40, (n) => `c-${String(n).padStart(2, "0")}`));
    await runMinimoSync({ ...f, fetchImpl });
    f.advance(61 * 60_000);
    await runMinimoSync({ ...f, fetchImpl });
    expect(reads.lists).toBe(2);
    f.sqlite.close();
  });

  it("keeps a pass's saved time when a resumed segment ends before its first entry", async () => {
    const f = fixture();
    const { fetchImpl } = paced(f, october(40, (n) => `c-${String(n).padStart(2, "0")}`));
    await runMinimoSync({ ...f, fetchImpl });
    const savedAt = () => (JSON.parse((f.sqlite.prepare("SELECT inbound_pass_json AS pass FROM minimo_sync_state").get() as
      { pass: string }).pass) as { savedAt: string }).savedAt;
    const before = savedAt();
    // The next segment's staff read takes 31 of its 35 seconds, so no entry starts: the pass made no progress.
    const slow: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/staffs")) f.advance(30_000);
      return fetchImpl(input, init);
    };
    f.advance(10 * 60_000);
    expect((await runMinimoSync({ ...f, fetchImpl: slow })).stores[0]).toMatchObject({ outcome: "partial", imported: 0 });
    expect(savedAt()).toBe(before);
    f.sqlite.close();
  });

  it("rejects oversized multibyte cursor data before binding it to D1", async () => {
    const f = fixture();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/reservations")) return f.fetchImpl(input, init);
      const current = Number(url.searchParams.get("page"));
      const reservations = Array.from({ length: 100 }, (_, n) => index("界".repeat(123) + String(current * 100 + n)));
      return Response.json({ reservations, _page: { current_page: current, entities: 2000, entities_by_page: 100, max_page: 20 } });
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0])
      .toMatchObject({ outcome: "attention", error: "minimo_catalogue_too_large" });
    expect(f.sqlite.prepare("SELECT inbound_pass_json FROM minimo_sync_state").get()).toEqual({ inbound_pass_json: null });
    f.sqlite.close();
  });

  it("fails a catalogue too large to page within one segment with its own error, not a timeout behind the provider cooldown", async () => {
    const f = fixture();
    let lists = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      f.advance(1000);
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/reservations")) return f.fetchImpl(input, init);
      lists += 1;
      const current = Number(url.searchParams.get("page"));
      return Response.json({ reservations: [index(`p-${String(current).padStart(2, "0")}`)],
        _page: { current_page: current, entities: 31, entities_by_page: 1, max_page: 31 } });
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ outcome: "attention", error: "minimo_catalogue_too_large" });
    expect(lists).toBe(1);
    expect(f.sqlite.prepare("SELECT next_attempt_at, inbound_error FROM minimo_sync_state").get())
      .toEqual({ next_attempt_at: "2026-09-29T00:00:00.000Z", inbound_error: "minimo_catalogue_too_large" });
    f.sqlite.close();
  });

  it("ignores ended appointments but imports one still running across midnight", async () => {
    const f = fixture();
    const rows = [index("ended", "2026-09-28"),
      { ...index("ongoing", "2026-09-28"), visit_datetime: "2026-09-28 23:00:00" }];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: rows,
        _page: { current_page: 1, entities: 2, entities_by_page: 100, max_page: 1 } });
      if (url.pathname.endsWith("/schedule") && url.searchParams.get("date") === "2026-09-28") {
        return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" }, schedule: [],
          reservation: rows.map(row => ({ ...row, new_menu_entity: { time_required: row.reservation_id === "ended" ? 60 : 720 } })) }] });
      }
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0].imported).toBe(1);
    expect(f.sqlite.prepare("SELECT minimo_reservation_id FROM external_blocks WHERE source='minimo'").all())
      .toEqual([{ minimo_reservation_id: "ongoing" }]);
    f.sqlite.close();
  });

  it("does not run apply outbound when a mode switch could not complete apply inbound", async () => {
    const f = fixture();
    await runMinimoSync({ ...f, env: { ...f.env, MINIMO_SYNC_MODE: "preview" } });
    f.advance(11 * 60_000);
    await claimStoreLease(f.db, "kyoto", [f.accounts[0].staff[0].resourceId], f.now());
    let released = false;
    const db = { batch: f.db.batch.bind(f.db), prepare: (sql: string) => {
      if (!released && sql.includes("INSERT INTO job_leases") && sql.includes("ON CONFLICT")) {
        const statement = f.db.prepare(sql);
        const bind = statement.bind.bind(statement);
        statement.bind = (...args: unknown[]) => {
          const bound = bind(...args);
          if (args[1] === "minimo:kyoto") {
            const run = bound.run.bind(bound);
            bound.run = async <T>() => {
              const result = await run<T>();
              f.sqlite.exec("UPDATE job_leases SET locked_until='1970-01-01' WHERE lease_key='minimo:kyoto'");
              released = true;
              return result;
            };
          }
          return bound;
        };
        return statement;
      }
      return f.db.prepare(sql);
    } } as D1Database;
    const requestsBefore = f.requests.length;
    await runMinimoSync({ ...f, db });
    expect(released).toBe(true);
    expect(f.requests).toHaveLength(requestsBefore);
    expect(f.sqlite.prepare("SELECT last_inbound_success_at,last_success_at FROM minimo_sync_state").get())
      .toEqual({ last_inbound_success_at: null, last_success_at: null });
    f.sqlite.close();
  });

  it("keeps closing another date's local bookings while one inbound conflict persists, and keeps the conflict visible", async () => {
    const f = fixture();
    const resourceId = f.accounts[0].staff[0].resourceId;
    // A foreign lock inside the Minimo booking's time makes every inbound pass report the same conflict.
    addForeignMinimoLock(f.sqlite, "foreign-lock", "kyoto", resourceId, "2026-09-29T01:30:00.000Z");
    const block = (id: string, start: string, end: string) => f.sqlite.prepare(`INSERT INTO external_blocks
      (id, store_id, resource_id, source, start_at, end_at, status) VALUES (?, 'kyoto', ?, 'admin_block', ?, ?, 'active')`)
      .run(id, resourceId, `2026-09-30T${start}:00.000Z`, `2026-09-30T${end}:00.000Z`);
    const posted: string[][] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/schedule")) {
        const body = JSON.parse(String(init.body)) as { date: string; entries: { quick_reservation: string[] }[] };
        if (body.date === "2026-09-30") posted.push(body.entries[0].quick_reservation);
      }
      return f.fetchImpl(input, init);
    };
    block("local-next-day", "05:00", "06:00");
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ conflicts: 1, error: "minimo_inbound_conflict" });
    block("later-next-day", "07:00", "08:00");
    f.advance(31 * 60_000);
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ conflicts: 1, error: "minimo_inbound_conflict" });
    expect(posted).toEqual([["2026-09-30 16:00:00"], []]);
    expect(f.sqlite.prepare("SELECT inbound_error FROM minimo_sync_state").get()).toEqual({ inbound_error: "minimo_inbound_conflict" });
    f.sqlite.close();
  });

  it.each([false, true])("keeps an inbound conflict visible across a partial pass (interrupted: %s)", async interrupted => {
    const f = fixture();
    await runMinimoSync(f);
    // A complete inbound pass ten minutes before outbound is due again keeps the inbound time fresh.
    f.advance(21 * 60_000);
    await runMinimoSync(f);
    f.advance(10 * 60_000);
    const rows = Array.from({ length: 40 }, (_, n) => index(`c-${String(n).padStart(2, "0")}`,
      new Date(Date.parse("2026-10-01T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10)));
    addForeignMinimoLock(f.sqlite, "foreign-lock", "kyoto", f.accounts[0].staff[0].resourceId, "2026-10-01T01:30:00.000Z");
    let outbound = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      f.advance(1000);
      const url = new URL(String(input));
      if (url.pathname.endsWith("/recruitment/menus")) outbound = true;
      if (url.pathname.endsWith("/reservations")) return Response.json({ reservations: rows,
        _page: { current_page: 1, entities: rows.length, entities_by_page: 100, max_page: 1 } });
      if (interrupted && url.searchParams.get("date") === "2026-10-02") f.advance(35_000);
      const row = rows.find(item => item.visit_datetime.startsWith(url.searchParams.get("date") ?? "-"));
      if (url.pathname.endsWith("/schedule") && row) return Response.json({ entries: [{ staff: { rima_user_id: "artist-kyoto" },
        schedule: [], reservation: [{ ...row, new_menu_entity: { time_required: 60 } }] }] });
      return f.fetchImpl(input, init);
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({ outcome: "partial", error: "minimo_inbound_conflict" });
    expect(f.sqlite.prepare("SELECT inbound_error FROM minimo_sync_state").get()).toEqual({ inbound_error: "minimo_inbound_conflict" });
    expect(outbound).toBe(false);
    f.sqlite.close();
  });

  it.each([
    { kind: "covering", end: "02:30", locked: true, imported: 0, conflicts: 0, reason: "mirror_covered" },
    { kind: "partly overlapping", end: "02:00", locked: true, imported: 0, conflicts: 1, reason: "slot_conflict" },
    // Local availability reads only slot locks, so a reservation row without them must not stand in for the import.
    { kind: "lock-less covering", end: "02:30", locked: false, imported: 1, conflicts: 0, reason: null }
  ])("treats a $kind local Minimo-origin reservation as a mirror only when it covers the booking", async ({ end, locked, imported, conflicts, reason }) => {
    const f = fixture();
    const resourceId = f.accounts[0].staff[0].resourceId;
    // The fixture's Minimo booking runs 10:00-11:30 JST; an operator re-entered it locally as origin 'minimo'.
    const startAt = Date.parse("2026-09-29T01:00:00.000Z");
    const endAt = Date.parse(`2026-09-29T${end}:00.000Z`);
    f.sqlite.exec("INSERT INTO customers (id, display_name) VALUES ('mirror-customer', 'mirror')");
    f.sqlite.prepare(`INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, source, status,
      start_at, end_at, duration_minutes, idempotency_key, reservation_origin) VALUES ('mirror', 'kyoto', 'service_kyoto_default_60',
      'mirror-customer', ?, 'admin', 'confirmed', ?, ?, ?, 'mirror-key', 'minimo')`)
      .run(resourceId, new Date(startAt).toISOString(), new Date(endAt).toISOString(), (endAt - startAt) / 60_000);
    for (let at = startAt; locked && at < endAt; at += 300_000) {
      f.sqlite.prepare(`INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
        VALUES (?, 'kyoto', ?, ?, 'reservation', 'mirror', 'confirmed')`).run(`mirror-${at}`, resourceId, new Date(at).toISOString());
    }
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ imported, conflicts });
    expect(f.sqlite.prepare("SELECT inbound_error FROM minimo_sync_state").get())
      .toEqual({ inbound_error: conflicts ? "minimo_inbound_conflict" : null });
    expect(f.sqlite.prepare("SELECT json_extract(metadata_json, '$.reason') AS reason FROM audit_logs WHERE action = 'minimo_sync_conflict'").all())
      .toEqual(reason ? [{ reason }] : []);
    if (reason === "mirror_covered") {
      expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get()).toEqual({ n: 0 });
    }
    f.sqlite.close();
  });

  it.each([
    { label: "ミニモ予約", slots: 18, covered: true },
    { label: "Minimo booking", slots: 18, covered: true },
    { label: "ミニモ予約", slots: 17, covered: false },
    { label: "Other event", slots: 18, covered: false }
  ])("preserves a manual Google copy and checks all of its locks ($label, $slots)", async ({ label, slots, covered }) => {
    const f = fixture();
    const resource = f.accounts[0].staff[0].resourceId;
    f.sqlite.prepare(`INSERT INTO external_blocks
      (id,store_id,resource_id,source,start_at,end_at,status,google_event_id,title_snapshot)
      VALUES ('copy','kyoto',?,'google_calendar','2026-09-29T01:00:00.000Z','2026-09-29T03:00:00.000Z','active','google-copy',?)`)
      .run(resource, label);
    const inputs = await loadAvailabilityInputs(f.db, f.accounts[0], "2026-09-29", f.now());
    expect(inputs.intervals).toContainEqual(expect.objectContaining({
      resourceId: resource, minimoOrigin: label !== "Other event", reopenOnly: false
    }));
    for (let n = 0; n < slots; n++) {
      f.sqlite.prepare(`INSERT INTO slot_locks (id,store_id,resource_id,slot_at,owner_type,owner_id,lock_status)
        VALUES (?,'kyoto',?,?,'external_block','copy','confirmed')`)
        .run(`copy-${n}`, resource, new Date(Date.parse("2026-09-29T01:00:00Z") + n * 300_000).toISOString());
    }
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ imported: 0, conflicts: covered ? 0 : 1 });
    expect(f.sqlite.prepare("SELECT count(*) AS n FROM external_blocks WHERE source='minimo'").get()).toEqual({ n: covered ? 0 : 1 });
    expect(f.sqlite.prepare("SELECT status FROM external_blocks WHERE id='copy'").get()).toEqual({ status: "active" });
    if (covered) {
      expect(f.sqlite.prepare("SELECT count(*) AS n FROM calendar_sync_jobs").get()).toEqual({ n: 0 });
      f.sqlite.exec("DELETE FROM slot_locks WHERE owner_id='copy'; UPDATE external_blocks SET status='cancelled' WHERE id='copy'");
      f.advance(11 * 60_000);
      expect((await runMinimoSync(f)).stores[0]).toMatchObject({ imported: 1, conflicts: 0 });
    }
    f.sqlite.close();
  });

  it("keeps other days moving when a confirmed booking reports two different durations", async () => {
    const f = fixture();
    const dates: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const reply = await f.fetchImpl(input, init);
      if (url.pathname.endsWith("/schedule") && init?.method === "GET") {
        const date = url.searchParams.get("date")!;
        dates.push(date);
        if (date === "2026-09-29") {
          const body = await reply.json() as { entries: { reservation: { time_required: number }[] }[] };
          body.entries[0].reservation[0].time_required = 45;
          return Response.json(body);
        }
      }
      return reply;
    };
    expect((await runMinimoSync({ ...f, fetchImpl })).stores[0]).toMatchObject({
      outcome: "attention", error: "minimo_duration_mismatch", imported: 0
    });
    expect(dates).toContain("2026-09-30");
    expect(f.sqlite.prepare("SELECT count(*) AS n FROM external_blocks WHERE source='minimo'").get()).toEqual({ n: 0 });
    f.sqlite.close();
  });

  it("keeps outbound errors and pending writes when a later inbound poll succeeds", async () => {
    const f = fixture();
    await runMinimoSync(f);
    f.sqlite.exec("UPDATE minimo_sync_state SET last_error = 'minimo_write_review_required', sweep_error = 'minimo_write_review_required'; UPDATE minimo_schedule_state SET status = 'pending'");
    const outbound = f.sqlite.prepare("SELECT last_success_at,last_error,sweep_error,next_outbound_at FROM minimo_sync_state").get();
    f.advance(11 * 60_000);
    f.booking("11:00");
    expect((await runMinimoSync(f)).stores[0]).toMatchObject({ updated: 1, outcome: "attention", error: "minimo_write_review_required" });
    expect(f.sqlite.prepare("SELECT last_success_at,last_error,sweep_error,next_outbound_at FROM minimo_sync_state").get()).toEqual(outbound);
    expect(f.sqlite.prepare("SELECT status FROM minimo_schedule_state").get()).toEqual({ status: "pending" });
    expect(f.sqlite.prepare("SELECT inbound_error FROM minimo_sync_state").get()).toEqual({ inbound_error: null });
    f.sqlite.close();
  });
});
