import { describe, expect, it } from "vitest";
import { runMinimoSync } from "../src/minimo/sync";
import { meterMinimoD1 } from "../src/minimo/state";
import { createMinimoFixture as fixture } from "./helpers/minimo";

const STYLISTS = 20;

function busyStores(windowDays: number, bookingsPerStore?: number) {
  const f = fixture("apply");
  const db = f.db as unknown as D1Database;
  const start = f.now();
  const day = (index: number) => new Date(start + (9 + 24 * index) * 3_600_000).toISOString().slice(0, 10);
  const open = new Set((f.db.sqlite.prepare("SELECT weekday FROM store_business_hours WHERE store_id = 'kyoto' AND active = 1")
    .all() as { weekday: number }[]).map((row) => row.weekday));
  const booked = Array.from({ length: windowDays }, (_, index) => day(index + 1))
    .filter((date) => open.has(new Date(`${date}T12:00:00Z`).getUTCDay()));
  f.db.sqlite.exec("DELETE FROM external_blocks");
  f.db.sqlite.prepare("UPDATE store_settings SET booking_window_days = ?").run(windowDays);
  // No interval is configured, so both phases use their defaults.
  const accounts = f.accounts.map(({ storeId, salonId, password, staff: [first] }) => ({ storeId, salonId, password,
    staff: Array.from({ length: STYLISTS }, (_, index) => {
      const resourceId = index ? `${first.resourceId}_${index}` : first.resourceId;
      if (index) f.db.sqlite.prepare("INSERT INTO store_resources (id, store_id, name) VALUES (?, ?, ?)").run(resourceId, storeId, resourceId);
      return { ...first, rimaUserId: index ? `${first.rimaUserId}-${index}` : first.rimaUserId, resourceId };
    }) }));
  f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify(accounts);
  const bookings = new Map(accounts.map((account) => [account.salonId, Array.from({ length: bookingsPerStore ?? booked.length }, (_, index) => ({
    reservation_id: `${account.storeId}-${index}`, staff_id: account.staff[index % STYLISTS].rimaUserId, status: 1,
    visit_datetime: `${booked[index % booked.length]} 10:00:00` }))]));
  const slots = new Map<string, string[]>();
  let requestMs = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    f.advance(requestMs);
    const url = new URL(String(input));
    const salon = new Headers(init?.headers).get("Cookie")?.match(/minimo_salontool=synthetic-(salon-[a-z]+)/)?.[1];
    const account = accounts.find((value) => value.salonId === salon);
    // The fixture answers the login, the account check and the menu reads.
    if (!account || url.pathname === "/api/v1/salontool/accounts" || url.pathname.endsWith("/recruitment/menus")) {
      return f.fetchImpl(input, init);
    }
    const rows = bookings.get(account.salonId)!;
    if (url.pathname === "/api/v1/salontool/staffs") {
      return Response.json({ staffs: account.staff.map((staff) => ({ staff_id: staff.rimaUserId })) });
    }
    if (url.pathname === "/api/v1/salontool/reservations") {
      const page = Number(url.searchParams.get("page") ?? "1");
      return Response.json({ reservations: rows.slice((page - 1) * 100, page * 100), _page: {
        current_page: page, entities: rows.length, entities_by_page: 100, max_page: Math.ceil(rows.length / 100)
      } });
    }
    expect(url.pathname).toBe("/api/v1/salontool/schedule");
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { date: string; entries: { rima_user_id: string; quick_reservation: string[] }[] };
      for (const entry of body.entries) slots.set(`${salon}:${body.date}:${entry.rima_user_id}`, entry.quick_reservation);
      return new Response(null, { status: 204 });
    }
    const date = url.searchParams.get("date")!;
    return Response.json({ entries: account.staff.map((staff) => ({ staff: { rima_user_id: staff.rimaUserId },
      schedule: slots.get(`${salon}:${date}:${staff.rimaUserId}`) ?? [`${date} 13:00:00`, `${date} 16:00:00`],
      reservation: rows.filter((row) => row.staff_id === staff.rimaUserId && row.visit_datetime.startsWith(date))
        .map((row) => ({ ...row, new_menu_entity: { time_required: 90 } })) })) });
  };

  const run = async () => {
    const meter = meterMinimoD1(db);
    const result = await runMinimoSync({ ...f, db: meter.db, fetchImpl });
    return { result, requests: meter.requests() };
  };
  return { f, accounts, slots, day, booked, run, setRequestMs: (value: number) => { requestMs = value; } };
}

// The simulated clock and D1 request limits below bound the sync. Give the SQLite fixtures room on a busy runner.
describe("Minimo cadence for four busy stores", { timeout: 20_000 }, () => {
  it("writes each store's changed day within eight ticks on the default intervals, with no stall reported", async () => {
    const { f, accounts, slots, day, booked, run, setRequestMs } = busyStores(30);
    expect(booked).toHaveLength(26);
    const ready = () => Number((f.db.sqlite.prepare(
      "SELECT count(*) AS n FROM minimo_sync_state WHERE last_success_at IS NOT NULL AND last_inbound_success_at IS NOT NULL"
    ).get() as { n: number }).n);
    for (let attempt = 0; attempt < 8 && ready() < accounts.length; attempt += 1) {
      if (attempt) f.advance(10 * 60_000);
      expect((await run()).requests).toBeLessThan(600);
    }
    expect(ready()).toBe(accounts.length);
    expect(f.db.sqlite.prepare("SELECT count(*) AS n FROM external_blocks WHERE source = 'minimo'").get()).toEqual({ n: 104 });
    // Then a local block (16:00-17:00 JST) on each store's first stylist tomorrow, which closes that day's 16:00 slot.
    const changed = day(1);
    for (const account of accounts) {
      f.db.sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
        VALUES (?, ?, ?, 'admin_block', ?, ?, 'active')`)
        .run(`change-${account.storeId}`, account.storeId, account.staff[0].resourceId, `${changed}T07:00:00.000Z`, `${changed}T08:00:00.000Z`);
    }
    setRequestMs(1000);
    const settledAt = f.now();
    const errors: string[] = [];
    for (let tick = 1; tick <= 8; tick += 1) {
      f.advance(settledAt + tick * 10 * 60_000 - f.now());
      const { result } = await run();
      // A store that is not yet due is skipped quietly; any other error code is a problem.
      errors.push(...result.stores.filter((store) => store.error && store.error !== "not_due").map((store) => `${tick} ${store.storeId} ${store.error}`));
    }
    const written = accounts.map((account) => [account.storeId,
      (f.db.sqlite.prepare("SELECT status FROM minimo_schedule_state WHERE store_id = ? AND date = ?")
        .get(account.storeId, changed) as { status: string } | undefined)?.status,
      slots.get(`${account.salonId}:${changed}:${account.staff[0].rimaUserId}`)]);
    expect(written).toEqual(accounts.map((account) => [account.storeId, "verified", [`${changed} 13:00:00`]]));
    expect(errors).toEqual([]);
    f.db.sqlite.close();
  });

  it("bounds D1 requests and resumes a 300-booking pass for each of four stores", async () => {
    const { f, accounts, run } = busyStores(90, 300);
    // Immediate provider responses make the D1 budget, rather than the wall clock, limit this fixture.
    let peak = 0;
    let yielded = false;
    const imported = () => Number((f.db.sqlite.prepare(
      "SELECT count(*) AS n FROM external_blocks WHERE source = 'minimo'"
    ).get() as { n: number }).n);
    try {
      for (let tick = 0; tick < 44 && imported() < 1200; tick += 1) {
        if (tick) f.advance(10 * 60_000);
        const { result, requests } = await run();
        if (tick === 0) {
          expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_sync_state WHERE next_inbound_id IS NOT NULL").get())
            .toEqual({ n: 1 });
          expect(requests).toBeGreaterThanOrEqual(350);
          expect(requests).toBeLessThan(380);
        }
        peak = Math.max(peak, requests);
        yielded ||= result.stores.some(store => store.outcome === "partial");
        expect(result.stores.some(store => store.outcome === "failed")).toBe(false);
      }
      expect(yielded).toBe(true);
      expect(peak).toBeGreaterThanOrEqual(350);
      expect(peak).toBeLessThan(600);
      expect(f.db.sqlite.prepare("SELECT store_id, count(*) AS n FROM external_blocks WHERE source='minimo' GROUP BY store_id ORDER BY store_id").all())
        .toEqual(accounts.map(account => ({ store_id: account.storeId, n: 300 })).sort((a, b) => a.store_id.localeCompare(b.store_id)));
    } finally {
      f.db.sqlite.close();
    }
  });
});
