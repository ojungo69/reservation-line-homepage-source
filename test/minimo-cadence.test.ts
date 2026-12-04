import { describe, expect, it } from "vitest";
import { runMinimoSync } from "../src/minimo/sync";
import { createMinimoFixture as fixture } from "./helpers/minimo";

const STYLISTS = 20;

describe("Minimo cadence for four busy stores", () => {
  // Each store has 20 mapped stylists and 26 booked days, and every request takes a second, so an inbound pass reads 29
  // times. Inbound on every tick would leave outbound about 54 of a run's 180 seconds, and a store needs 48 to check its 20
  // menus and write a changed day.
  it("writes each store's changed day within eight ticks on the default intervals, with no stall reported", async () => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    const start = f.now();
    const day = (index: number) => new Date(start + (9 + 24 * index) * 3_600_000).toISOString().slice(0, 10);
    const open = new Set((f.db.sqlite.prepare("SELECT weekday FROM store_business_hours WHERE store_id = 'kyoto' AND active = 1")
      .all() as { weekday: number }[]).map((row) => row.weekday));
    const booked = Array.from({ length: 30 }, (_, index) => day(index + 1))
      .filter((date) => open.has(new Date(`${date}T12:00:00Z`).getUTCDay()));
    expect(booked).toHaveLength(26);
    f.db.sqlite.exec("DELETE FROM external_blocks; UPDATE store_settings SET booking_window_days = 30");
    // No interval is configured, so both phases use their defaults.
    const accounts = f.accounts.map(({ storeId, salonId, password, staff: [first] }) => ({ storeId, salonId, password,
      staff: Array.from({ length: STYLISTS }, (_, index) => {
        const resourceId = index ? `${first.resourceId}_${index}` : first.resourceId;
        if (index) f.db.sqlite.prepare("INSERT INTO store_resources (id, store_id, name) VALUES (?, ?, ?)").run(resourceId, storeId, resourceId);
        return { ...first, rimaUserId: index ? `${first.rimaUserId}-${index}` : first.rimaUserId, resourceId };
      }) }));
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify(accounts);
    const bookings = new Map(accounts.map((account) => [account.salonId, booked.map((date, index) => ({
      reservation_id: `${account.storeId}-${date}`, staff_id: account.staff[index % STYLISTS].rimaUserId, status: 1,
      visit_datetime: `${date} 10:00:00` }))]));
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
        return Response.json({ reservations: rows, _page: { current_page: 1, entities: rows.length, entities_by_page: 100, max_page: 1 } });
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
    // A settled start: one instant run completes every store's inbound pass and outbound sweep.
    const settled = await runMinimoSync({ ...f, db, fetchImpl });
    expect(settled.stores.map((store) => [store.outcome, store.imported])).toEqual(accounts.map(() => ["complete", 26]));
    // Then a local block (16:00-17:00 JST) on each store's first stylist tomorrow, which closes that day's 16:00 slot.
    const changed = day(1);
    for (const account of accounts) {
      f.db.sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
        VALUES (?, ?, ?, 'admin_block', ?, ?, 'active')`)
        .run(`change-${account.storeId}`, account.storeId, account.staff[0].resourceId, `${changed}T07:00:00.000Z`, `${changed}T08:00:00.000Z`);
    }
    requestMs = 1000;
    const errors: string[] = [];
    for (let tick = 1; tick <= 8; tick += 1) {
      f.advance(start + tick * 10 * 60_000 - f.now());
      const result = await runMinimoSync({ ...f, db, fetchImpl });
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
});
