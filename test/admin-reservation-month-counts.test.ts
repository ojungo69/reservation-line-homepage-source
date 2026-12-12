import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { ADMIN_PATH_TEMPLATES } from "../src/sentry-path-templates";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
  type AdminRole
} from "./helpers/admin-access";

// specs/008-admin-calendar-ux API-32: GET /api/admin/reservations/month-counts.
// Every name and number here is fictitious.

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "month-counts-aud";
const signingKey = createAccessSigningKey("month-counts-key");
const PRIVATE = { "cache-control": "no-store", pragma: "no-cache" };

type Seed = {
  id: string;
  store?: "kyoto" | "osaka";
  status?: string;
  startAt: string;
  checkedInAt?: string;
};

let db: SqliteD1Database;
let seq = 0;

const seedActor = (id: string, role: AdminRole, staffStore?: "kyoto" | "osaka" | null) => {
  let staffMemberId: string | undefined;
  if (staffStore) {
    staffMemberId = `${id}_member`;
    db.sqlite
      .prepare(
        `INSERT INTO staff_members (id, store_id, display_name, role, active, updated_at)
         VALUES (?, ?, 'テスト スタッフ', 'staff', 1, '2026-05-09T00:00:00.000Z')`
      )
      .run(staffMemberId, staffStore);
  }
  const email = `${id}@example.com`;
  const sub = `${id}-subject`;
  insertAdminUser(db, { id, email, accessSubject: sub, role, staffMemberId });
  return createAccessJwtFixture({
    issuer: TEAM_DOMAIN,
    audience: ACCESS_AUD,
    keyId: "month-counts-key",
    signingKey,
    claims: { email, sub, exp: Date.parse("2026-07-01T00:00:00.000Z") / 1000 }
  }).token;
};

const seedReservation = (seed: Seed) => {
  const store = seed.store ?? "kyoto";
  seq += 1;
  const end = new Date(Date.parse(seed.startAt) + 60 * 60 * 1000).toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO customers (id, display_name, phone_normalized, phone_hash, block_status)
       VALUES (?, 'テスト 顧客', ?, ?, 'active')`
    )
    .run(`cust_${seq}`, `07000000${String(seq).padStart(3, "0")}`, `hash_${seq}`);
  db.sqlite
    .prepare(
      `INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, source, status, duration_minutes,
         idempotency_key, start_at, end_at, checked_in_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'admin', ?, 60, ?, ?, ?, ?, '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z')`
    )
    .run(
      seed.id,
      store,
      `service_${store}_default_60`,
      `cust_${seq}`,
      `resource_${store}_calendar`,
      seed.status ?? "confirmed",
      `ik_${seed.id}`,
      seed.startAt,
      end,
      seed.checkedInAt ?? null
    );
};

const get = (
  token: string | null,
  query: string,
  bindings: Record<string, unknown> = {}
) =>
  createApp().request(
    `/api/admin/reservations/month-counts${query}`,
    { method: "GET", headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} },
    {
      DB: db,
      ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
      ACCESS_AUD,
      ENVIRONMENT: "staging",
      ADMIN_CALENDAR_V2_ENABLED: "true",
      ...bindings
    }
  );

const headersOf = (response: Response) => ({
  "cache-control": response.headers.get("cache-control"),
  pragma: response.headers.get("pragma")
});

type Day = { date: string; count: number; byStatus: Record<string, number> };
const jsonOf = async (response: Response) => (await response.json()) as Record<string, unknown>;
const daysOf = async (response: Response) => (await jsonOf(response)).days as Day[];
const dayMap = (days: Day[]) => Object.fromEntries(days.map((d) => [d.date, d]));

const snapshot = () => {
  const tables = db.sqlite
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('admin_users', 'rate_limit_events') ORDER BY name"
    )
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [name, db.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all()])
  );
};

let ownerToken: string;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-06-01T00:00:00.000Z"), toFake: ["Date"] });
  db = createMigratedSqliteD1();
  seq = 0;
  vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, signingKey.jwk));
  ownerToken = seedActor("mc_owner", "owner");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.sqlite.close();
});

describe("GET /api/admin/reservations/month-counts", () => {
  it("returns exactly ok / from / to / days, and exactly date / count / byStatus per day, with a zero entry for every day", async () => {
    seedReservation({ id: "r1", startAt: "2026-06-02T01:00:00.000Z" });
    const response = await get(ownerToken, "?from=2026-06-01&to=2026-06-03");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { days: Day[] };
    expect(Object.keys(body).sort()).toEqual(["days", "from", "ok", "to"]);
    expect(body).toEqual({
      ok: true,
      from: "2026-06-01",
      to: "2026-06-03",
      days: [
        { date: "2026-06-01", count: 0, byStatus: {} },
        { date: "2026-06-02", count: 1, byStatus: { confirmed: 1 } },
        { date: "2026-06-03", count: 0, byStatus: {} }
      ]
    });
    for (const day of body.days) expect(Object.keys(day).sort()).toEqual(["byStatus", "count", "date"]);
    expect(headersOf(response)).toEqual(PRIVATE);
  });

  it("counts by the JST start date: 23:30 JST stays, 00:00 JST of the next day moves (stored in UTC)", async () => {
    seedReservation({ id: "late", startAt: "2026-06-01T14:30:00.000Z" }); // 23:30 JST Jun 1
    seedReservation({ id: "midnight", startAt: "2026-06-01T15:00:00.000Z" }); // 00:00 JST Jun 2
    seedReservation({ id: "dawn", startAt: "2026-05-31T15:00:00.000Z" }); // 00:00 JST Jun 1
    const days = dayMap(await daysOf(await get(ownerToken, "?from=2026-06-01&to=2026-06-02")));
    expect(days["2026-06-01"]!.count).toBe(2);
    expect(days["2026-06-02"]!.count).toBe(1);

    const single = await daysOf(await get(ownerToken, "?from=2026-06-01&to=2026-06-01"));
    expect(single).toEqual([{ date: "2026-06-01", count: 2, byStatus: { confirmed: 2 } }]);
  });

  it("breaks the count down by status and derives checked_in like the day view", async () => {
    const at = "2026-06-10T01:00:00.000Z";
    seedReservation({ id: "p1", status: "pending_approval", startAt: at });
    seedReservation({ id: "p2", status: "pending_approval", startAt: at });
    seedReservation({ id: "c1", status: "confirmed", startAt: at });
    seedReservation({ id: "ci", status: "confirmed", startAt: at, checkedInAt: "2026-06-10T01:01:00.000Z" });
    seedReservation({ id: "d1", status: "completed", startAt: at });
    const [day] = await daysOf(await get(ownerToken, "?from=2026-06-10&to=2026-06-10"));
    expect(day).toEqual({
      date: "2026-06-10",
      count: 5,
      byStatus: { pending_approval: 2, confirmed: 1, checked_in: 1, completed: 1 }
    });
  });

  it("does not count the statuses the calendar hides", async () => {
    const at = "2026-06-10T01:00:00.000Z";
    for (const status of ["cancelled_by_admin", "cancelled_by_customer", "rejected", "no_show", "expired"]) {
      seedReservation({ id: `h_${status}`, status, startAt: at });
    }
    seedReservation({ id: "shown", status: "confirmed", startAt: at });
    const [day] = await daysOf(await get(ownerToken, "?from=2026-06-10&to=2026-06-10"));
    expect(day).toEqual({ date: "2026-06-10", count: 1, byStatus: { confirmed: 1 } });
  });

  it("does not count external blocks", async () => {
    seedReservation({ id: "r1", startAt: "2026-06-10T01:00:00.000Z" });
    db.sqlite
      .prepare(
        `INSERT INTO external_blocks (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status)
         VALUES ('blk1', 'kyoto', 'resource_kyoto_calendar', 'admin_block', 'ブロック', '2026-06-10T03:00:00.000Z', '2026-06-10T04:00:00.000Z', 'active')`
      )
      .run();
    const [day] = await daysOf(await get(ownerToken, "?from=2026-06-10&to=2026-06-10"));
    expect(day).toEqual({ date: "2026-06-10", count: 1, byStatus: { confirmed: 1 } });
  });

  it("owner: one store with storeId, the sum of every store without; system_admin the same", async () => {
    const at = "2026-06-10T01:00:00.000Z";
    seedReservation({ id: "k1", store: "kyoto", startAt: at });
    seedReservation({ id: "k2", store: "kyoto", startAt: at });
    seedReservation({ id: "o1", store: "osaka", status: "pending_approval", startAt: at });
    const systemAdminToken = seedActor("mc_sysadmin", "system_admin");
    for (const token of [ownerToken, systemAdminToken]) {
      const all = await daysOf(await get(token, "?from=2026-06-10&to=2026-06-10"));
      expect(all[0]).toEqual({ date: "2026-06-10", count: 3, byStatus: { confirmed: 2, pending_approval: 1 } });
      const kyoto = await daysOf(await get(token, "?from=2026-06-10&to=2026-06-10&storeId=kyoto"));
      expect(kyoto[0]).toEqual({ date: "2026-06-10", count: 2, byStatus: { confirmed: 2 } });
      const osaka = await daysOf(await get(token, "?from=2026-06-10&to=2026-06-10&storeId=osaka"));
      expect(osaka[0]).toEqual({ date: "2026-06-10", count: 1, byStatus: { pending_approval: 1 } });
    }
  });

  it("staff: own store only, never counting another store, and a storeId in the query does not widen it", async () => {
    const at = "2026-06-10T01:00:00.000Z";
    seedReservation({ id: "k1", store: "kyoto", startAt: at });
    seedReservation({ id: "o1", store: "osaka", startAt: at });
    seedReservation({ id: "o2", store: "osaka", startAt: at });
    const staffToken = seedActor("mc_staff", "staff", "kyoto");
    for (const query of ["", "&storeId=osaka", "&storeId=kyoto"]) {
      const [day] = await daysOf(await get(staffToken, `?from=2026-06-10&to=2026-06-10${query}`));
      expect(day).toEqual({ date: "2026-06-10", count: 1, byStatus: { confirmed: 1 } });
    }
  });

  it("staff: the store follows the current staff_members row, not what it was at sign-in", async () => {
    const at = "2026-06-10T01:00:00.000Z";
    seedReservation({ id: "k1", store: "kyoto", startAt: at });
    seedReservation({ id: "o1", store: "osaka", startAt: at });
    seedReservation({ id: "o2", store: "osaka", startAt: at });
    const staffToken = seedActor("mc_staff", "staff", "kyoto");
    db.sqlite.prepare("UPDATE staff_members SET store_id = 'osaka' WHERE id = 'mc_staff_member'").run();
    const [day] = await daysOf(await get(staffToken, "?from=2026-06-10&to=2026-06-10"));
    expect(day!.count).toBe(2);
  });

  it("staff with no store is refused with 403 forbidden and private headers", async () => {
    seedReservation({ id: "k1", startAt: "2026-06-10T01:00:00.000Z" });
    const noStoreToken = seedActor("mc_nostore", "staff", null);
    const response = await get(noStoreToken, "?from=2026-06-10&to=2026-06-10");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, reason: "forbidden" });
    expect(headersOf(response)).toEqual(PRIVATE);
  });

  it.each([
    ["no parameters", ""],
    ["from only", "?from=2026-06-01"],
    ["to only", "?to=2026-06-01"],
    ["a slashed date", "?from=2026/06/01&to=2026-06-02"],
    ["a date that does not exist", "?from=2026-02-30&to=2026-03-02"],
    ["a month 13", "?from=2026-13-01&to=2026-13-02"]
  ])("rejects %s with 400 invalid_date", async (_name, query) => {
    const response = await get(ownerToken, query);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, reason: "invalid_date" });
    expect(headersOf(response)).toEqual(PRIVATE);
  });

  it("rejects from after to with 400 invalid_range", async () => {
    const response = await get(ownerToken, "?from=2026-06-10&to=2026-06-09");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, reason: "invalid_range" });
    expect(headersOf(response)).toEqual(PRIVATE);
  });

  it("accepts 42 days (the 6-week grid) and rejects 43 with 400 range_too_large", async () => {
    const ok = await get(ownerToken, "?from=2026-05-25&to=2026-07-05");
    expect(ok.status).toBe(200);
    expect(await daysOf(ok)).toHaveLength(42);

    const tooLarge = await get(ownerToken, "?from=2026-05-25&to=2026-07-06");
    expect(tooLarge.status).toBe(400);
    expect(await tooLarge.json()).toEqual({ ok: false, reason: "range_too_large" });
    expect(headersOf(tooLarge)).toEqual(PRIVATE);
  });

  it("rejects a malformed storeId with 400 invalid_filter", async () => {
    const response = await get(ownerToken, "?from=2026-06-01&to=2026-06-02&storeId=a%20b");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, reason: "invalid_filter" });
    expect(headersOf(response)).toEqual(PRIVATE);
  });

  it("answers 403 for an unauthenticated request (private headers on the error too)", async () => {
    const response = await get(null, "?from=2026-06-01&to=2026-06-02");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, reason: "admin_auth_failed" });
    expect(headersOf(response)).toEqual(PRIVATE);
  });

  it.each([
    ["staging", "false"],
    ["staging", undefined],
    ["production", "false"],
    [undefined, "true"]
  ])("is 404 feature_disabled when the calendar switch is off (%s, %s), only after authentication, and reads nothing", async (environment, flag) => {
    seedReservation({ id: "k1", startAt: "2026-06-10T01:00:00.000Z" });
    const bindings = { ENVIRONMENT: environment, ADMIN_CALENDAR_V2_ENABLED: flag };
    const unauthenticated = await get(null, "?from=2026-06-10&to=2026-06-10", bindings);
    expect(unauthenticated.status).toBe(403);
    expect(await unauthenticated.json()).toEqual({ ok: false, reason: "admin_auth_failed" });

    const response = await get(ownerToken, "?from=2026-06-10&to=2026-06-10", bindings);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, reason: "feature_disabled" });
    expect(headersOf(response)).toEqual(PRIVATE);

    // Even a malformed query gets feature_disabled, not a validation answer.
    const malformed = await get(ownerToken, "?from=nope", bindings);
    expect(malformed.status).toBe(404);
  });

  it("allows production month-counts by default when ADMIN_CALENDAR_V2_ENABLED is unset", async () => {
    seedReservation({ id: "k1", startAt: "2026-06-10T01:00:00.000Z" });
    const response = await get(ownerToken, "?from=2026-06-10&to=2026-06-10", {
      ENVIRONMENT: "production",
      ADMIN_CALENDAR_V2_ENABLED: undefined
    });
    expect(response.status).toBe(200);
    expect(await daysOf(response)).toEqual([
      { date: "2026-06-10", count: 1, byStatus: { confirmed: 1 } }
    ]);
  });

  it("is registered before /:id (not read as a reservation id) and writes nothing", async () => {
    seedReservation({ id: "k1", startAt: "2026-06-10T01:00:00.000Z" });
    const before = snapshot();
    const response = await get(ownerToken, "?from=2026-06-10&to=2026-06-10");
    expect(response.status).toBe(200);
    expect(snapshot()).toEqual(before);
  });

  it("has a Sentry path template so the span name does not become the raw path", () => {
    const hit = ADMIN_PATH_TEMPLATES.find((entry) => entry.pattern.test("/api/admin/reservations/month-counts"));
    expect(hit?.template).toBe("/api/admin/reservations/month-counts");
  });
});
