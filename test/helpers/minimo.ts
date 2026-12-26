import { expect, vi } from "vitest";
import { seedLockOwnerReservation } from "./lock-owner";
import { createMigratedSqliteD1, type SqliteD1Database } from "./sqlite-d1";

const storeIds = ["kyoto", "osaka", "nagoya", "wakayama"];
const start = Date.parse("2026-09-29T00:00:00Z");
const key = btoa(String.fromCharCode(...new Array<number>(32).fill(17)));

// Use a reservation owner so the collision is allowed by the deployed lock-owner guard.
export function addForeignMinimoLock(
  sqlite: SqliteD1Database["sqlite"], id: string, storeId: string, resourceId: string, slotAt: string, ownerId = "foreign"
) {
  seedLockOwnerReservation(sqlite, {
    id: ownerId, customerId: "fixture-foreign-customer", storeId, resourceId, serviceId: `service_${storeId}_default_60`,
    startAt: "2000-01-01T00:00:00.000Z", endAt: "2000-01-01T01:00:00.000Z"
  });
  sqlite.prepare(`INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
    VALUES (?, ?, ?, ?, 'reservation', ?, 'confirmed')`).run(id, storeId, resourceId, slotAt, ownerId);
}

/** A plan written by hand in Google that the import left out, as the import records it (specs/034-calendar-memos). */
export function addMemo(
  sqlite: SqliteD1Database["sqlite"], id: string, storeId: string, startAt: string, endAt: string, summary: string | null = "休憩"
) {
  const calendar = `${storeId}@example.invalid`;
  const snapshot = { google_event_id: id, start_at: startAt, end_at: endAt };
  sqlite.prepare("UPDATE stores SET google_calendar_id = ? WHERE id = ?").run(calendar, storeId);
  sqlite.prepare(`INSERT INTO google_calendar_conflicts
    (id, store_id, calendar_id, google_event_id, conflict_type, google_safe_snapshot_json, resolution_status)
    VALUES (?, ?, ?, ?, 'external_block_slot_conflict', ?, 'ignored')`)
    .run(`overlap-${id}`, storeId, calendar, id, JSON.stringify({ ...snapshot, summary }));
  sqlite.prepare(`INSERT INTO google_calendar_events
    (id, store_id, calendar_id, google_event_id, source_type, status, google_safe_snapshot_json)
    VALUES (?, ?, ?, ?, 'unknown', 'conflict', ?)`)
    .run(id, storeId, calendar, id, JSON.stringify({ ...snapshot, overlap_conflict_id: `overlap-${id}` }));
}

export function createMinimoFixture(mode: "preview" | "apply") {
  const db = createMigratedSqliteD1();
  db.sqlite.exec("UPDATE store_settings SET booking_window_days = 1");
  const accounts = storeIds.map((storeId) => {
    const resource = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = ? AND active = 1 LIMIT 1")
      .get(storeId) as { id: string };
    // The tests' timings assume inbound every ten minutes, below the default of 20.
    return { storeId, salonId: `salon-${storeId}`, password: "synthetic-password", intervalMinutes: 30, inboundIntervalMinutes: 10,
      staff: [{ rimaUserId: `artist-${storeId}`, resourceId: resource.id, maxDurationMinutes: 90 }] };
  });
  for (const account of accounts) {
    db.sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
      VALUES (?, ?, ?, 'admin_block', '2026-09-29T05:00:00.000Z', '2026-09-29T06:00:00.000Z', 'active')`)
      .run(`local-${account.storeId}`, account.storeId, account.staff[0].resourceId);
  }
  const remote = new Map<string, string[]>();
  const requests: { salon: string; path: string; method: string }[] = [];
  let throttle = false;
  let throttleChallenge = false;
  let uncertainPost = false;
  // The salon tool's other writes answer 200 with JSON; a 200 that did not apply shows only in the read-back.
  let postAnswer: "204" | "200" | "200-not-applied" = "204";
  let retryAfter = "3600";
  let bookingTime = "10:00";
  let bookingStatus = 1;
  let bookingPresent = true;
  let clock = start;
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://minimodel.jp");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    let salon = headers.get("Cookie")?.match(/minimo_salontool=synthetic-(salon-[a-z]+)/)?.[1] ?? "";
    if (url.pathname === "/salontool/login") {
      if (method === "GET") {
        requests.push({ salon, path: url.pathname, method });
        return new Response('<input name="csrf_token" value="synthetic-csrf">', { headers: { "content-type": "text/html" } });
      }
      salon = new URLSearchParams(String(init?.body)).get("salon_id")!;
      requests.push({ salon, path: url.pathname, method });
      return new Response(null, { status: 302, headers: { Location: "/salontool/home",
        "Set-Cookie": `minimo_salontool=synthetic-${salon}; Path=/; HttpOnly; Secure` } });
    }
    requests.push({ salon, path: url.pathname, method });
    const account = accounts.find((value) => value.salonId === salon);
    if (!account) return new Response(null, { status: 401 });
    if (throttle) return new Response(null, { status: 429, headers: { "Retry-After": retryAfter,
      ...(throttleChallenge ? { "cf-mitigated": "challenge" } : {}) } });
    if (url.pathname === "/api/v1/salontool/accounts") return Response.json({ current_account: { salon_id: account.salonId } });
    if (url.pathname === "/api/v1/salontool/staffs") return Response.json({ staffs: [{ staff_id: account.staff[0].rimaUserId }] });
    if (url.pathname.endsWith("/recruitment/menus")) return Response.json({ menus: [{ is_open: true, is_enable: true, time_required: 90 }] });
    const indexedBooking = { reservation_id: "shared-booking", staff_id: account.staff[0].rimaUserId, status: bookingStatus,
      visit_datetime: `2026-09-29 ${bookingTime}:00` };
    if (url.pathname === "/api/v1/salontool/reservations") {
      const reservations = bookingPresent && [1, 2].includes(bookingStatus) ? [indexedBooking] : [];
      return Response.json({ reservations, _page: { current_page: 1, entities: reservations.length,
        entities_by_page: 100, max_page: reservations.length ? 1 : 0 } });
    }
    if (url.pathname === "/api/v1/salontool/reservations/shared-booking") {
      return bookingStatus === 404 ? new Response(null, { status: 404 }) : Response.json({ reservation: indexedBooking });
    }
    // Anything but the real schedule path is a client bug, not a schedule read or write.
    if (url.pathname !== "/api/v1/salontool/schedule" || (method !== "GET" && method !== "POST")) return new Response(null, { status: 404 });
    if (method === "POST") {
      const body = JSON.parse(String(init?.body)) as { date: string; entries: { rima_user_id: string; quick_reservation: string[] }[] };
      expect(body.entries[0].rima_user_id).toBe(account.staff[0].rimaUserId);
      if (postAnswer !== "200-not-applied") remote.set(`${salon}:${body.date}`, body.entries[0].quick_reservation);
      if (uncertainPost) return new Response(null, { status: 500 });
      return postAnswer === "204" ? new Response(null, { status: 204 }) : Response.json({ result: "ok" });
    }
    const date = url.searchParams.get("date")!;
    return Response.json({ entries: [{ staff: { rima_user_id: account.staff[0].rimaUserId },
      schedule: remote.get(`${salon}:${date}`) ?? [`${date} 13:00:00`, `${date} 16:00:00`],
      reservation: date === "2026-09-29" && bookingPresent ? [{ reservation_id: "shared-booking", status: bookingStatus,
        visit_datetime: `${date} ${bookingTime}:00`, new_menu_entity: { time_required: 90 },
        customer_profile: { new_entity: { first_name: "must-not-be-stored" } } }] : [] }] });
  }) as unknown as typeof fetch;
  const env = { MINIMO_SYNC_MODE: mode, MINIMO_ACCOUNTS_JSON: JSON.stringify(accounts), MINIMO_SESSION_KEY: key };
  return { db, accounts, remote, requests, fetchImpl, env, pace: async () => {},
    now: () => clock, advance: (ms: number) => { clock += ms; },
    throttle: (delay = "3600", challenge = false) => { throttle = true; retryAfter = delay; throttleChallenge = challenge; },
    uncertain: () => { uncertainPost = true; },
    answerPosts: (answer: "204" | "200" | "200-not-applied") => { postAnswer = answer; },
    booking: (time: string, status = 1, present = true) => { bookingTime = time; bookingStatus = status; bookingPresent = present; } };
}
