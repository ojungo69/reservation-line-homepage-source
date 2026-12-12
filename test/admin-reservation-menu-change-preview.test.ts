import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
  type AdminRole,
} from "./helpers/admin-access";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Preview of a menu change (specs/011, contracts section 2). The reservation is
// Monday 2026-06-01 10:00 JST (01:00Z), cut 60 min + 5 min cleanup = 65 min.

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "admin-menu-change-preview-aud";
const CONTRACT_VERSION = "reservation-menu-change-v1";
const RESERVATION_ID = "menu-preview-reservation";
const CUSTOMER_ID = "menu-preview-customer";
const LINE_IDENTITY_ID = "menu-preview-line-identity";
const START_AT = "2026-06-01T01:00:00.000Z";
const END_AT = "2026-06-01T02:05:00.000Z";
const signingKey = createAccessSigningKey("menu-preview-key");

// Fictional menus: [id, name, treatment minutes].
const MENUS: [string, string, number][] = [
  ["menu_cut_60", "Cut", 60],
  ["menu_color_90", "Color", 90],
  ["menu_massage_60", "Massage", 60],
  ["menu_half_30_a", "Half A", 30],
  ["menu_half_30_b", "Half B", 30],
  ["menu_short_30", "Short", 30],
  ["menu_long_90_a", "Long A", 90],
  ["menu_long_90_b", "Long B", 90],
  ["menu_long_55", "Long C", 55],
  ["menu_a_100", "Large A", 100],
  ["menu_b_135", "Large B", 135],
];

const expectFailure = async (response: Response, status: number, reason: string) => {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toEqual({ ok: false, reason });
};

describe("admin reservation menu change preview", () => {
  let db: SqliteD1Database;
  let ownerToken: string;

  const postPreview = (body: unknown, {
    token = ownerToken, reservationId = RESERVATION_ID,
  }: { token?: string | null; reservationId?: string } = {}) => createApp().request(
    `/api/admin/reservations/${reservationId}/menu-change/preview`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}) },
      body: JSON.stringify(body),
    },
    { DB: db, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, ENVIRONMENT: "staging" },
  );

  const preview = (serviceIds: string[], options?: Parameters<typeof postPreview>[1], expectedVersion = 3) =>
    postPreview({ contractVersion: CONTRACT_VERSION, expectedVersion, serviceIds }, options);

  const previewOk = async (serviceIds: string[], expectedVersion = 3) => {
    const response = await preview(serviceIds, undefined, expectedVersion);
    expect(response.status).toBe(200);
    return response.json() as Promise<Record<string, unknown> & { previewFingerprint: string }>;
  };

  const seedActor = (id: string, role: AdminRole = "owner", staffMemberId?: string) => {
    const email = `${id}@example.com`;
    const sub = `${id}-subject`;
    insertAdminUser(db, { id, email, accessSubject: sub, role, staffMemberId });
    return createAccessJwtFixture({
      issuer: TEAM_DOMAIN, audience: ACCESS_AUD, keyId: "menu-preview-key", signingKey,
      claims: { email, sub, exp: Date.parse("2026-06-02T00:00:00.000Z") / 1000 },
    }).token;
  };

  const setMenuRows = (rows: [string, string, number][]) => {
    db.sqlite.prepare("DELETE FROM reservation_services WHERE reservation_id = ?").run(RESERVATION_ID);
    rows.forEach(([serviceId, name, minutes], order) => {
      db.sqlite.prepare(`
        INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
        VALUES (?, ?, ?, ?, ?)
      `).run(RESERVATION_ID, serviceId, order, name, minutes);
    });
  };

  // 0067: a lock's owner reservation must exist first. Seeding is a no-op for an owner that exists.
  const seedOwner = (ownerId: string, customerId: string, startAt: string, endAt: string) =>
    seedLockOwnerReservation(db.sqlite, { id: ownerId, customerId, startAt, endAt });

  // One 5-minute lock per slot of [startAt, endAt), as a saved reservation holds.
  const insertLocks = (ownerId: string, startAt: string, endAt: string, lockStatus = "confirmed", expiresAt: string | null = null) => {
    seedOwner(ownerId, CUSTOMER_ID, startAt, endAt);
    for (let at = Date.parse(startAt); at < Date.parse(endAt); at += 5 * 60_000) {
      const slotAt = new Date(at).toISOString();
      db.sqlite.prepare(`
        INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status, expires_at)
        VALUES (?, 'kyoto', 'resource_kyoto_calendar', ?, 'reservation', ?, ?, ?)
      `).run(`slot-${ownerId}-${slotAt}`, slotAt, ownerId, lockStatus, expiresAt);
      db.sqlite.prepare(`
        INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status, phone_hash)
        VALUES (?, ?, ?, 'reservation', ?, ?, 'menu-preview-phone-hash')
      `).run(`customer-lock-${ownerId}-${slotAt}`, CUSTOMER_ID, slotAt, ownerId, lockStatus);
    }
  };

  const shape = (
    services: { serviceId: string; name: string; durationMinutes: number }[],
    treatmentMinutes: number,
    occupancyMinutes: number,
    endAt: string,
  ) => ({ services, treatmentMinutes, occupancyMinutes, startAt: START_AT, endAt });

  const CUT = { serviceId: "menu_cut_60", name: "Cut", durationMinutes: 60 };
  const COLOR = { serviceId: "menu_color_90", name: "Color", durationMinutes: 90 };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    db = createMigratedSqliteD1();
    ownerToken = seedActor("menu-preview-owner");
    vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, signingKey.jwk));

    for (const [id, name, minutes] of MENUS) {
      db.sqlite.prepare(`
        INSERT INTO services (id, store_id, name, duration_minutes, active)
        VALUES (?, 'kyoto', ?, ?, 1)
      `).run(id, name, minutes);
    }
    db.sqlite.prepare(`
      INSERT INTO customers (id, display_name, phone_normalized, phone_hash, block_status)
      VALUES (?, 'Menu Preview Customer', '0750000003', 'menu-preview-phone-hash', 'active')
    `).run(CUSTOMER_ID);
    db.sqlite.prepare(`
      INSERT INTO line_identities (id, customer_id, channel_id, line_user_id)
      VALUES (?, ?, 'menu-preview-channel', 'menu-preview-line-user')
    `).run(LINE_IDENTITY_ID, CUSTOMER_ID);
    db.sqlite.prepare(`
      INSERT INTO reservations (
        id, store_id, service_id, customer_id, resource_id, line_identity_id, source,
        status, start_at, end_at, duration_minutes, created_by, updated_by, idempotency_key, version
      ) VALUES (?, 'kyoto', 'menu_cut_60', ?, 'resource_kyoto_calendar', ?, 'admin',
        'confirmed', ?, ?, 65, 'fixture', 'fixture', 'menu-preview-fixture', 3)
    `).run(RESERVATION_ID, CUSTOMER_ID, LINE_IDENTITY_ID, START_AT, END_AT);
    setMenuRows([["menu_cut_60", "Cut", 60]]);
    insertLocks(RESERVATION_ID, START_AT, END_AT);
  });

  afterEach(() => {
    db.sqlite.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("previews cut 60 -> color 90 as a 95-minute reservation ending 11:35 JST", async () => {
    const response = await preview(["menu_color_90"]);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      contractVersion: CONTRACT_VERSION,
      reservationId: RESERVATION_ID,
      version: 3,
      status: "confirmed",
      before: shape([CUT], 60, 65, END_AT),
      after: shape([COLOR], 90, 95, "2026-06-01T02:35:00.000Z"),
      lockPlan: "rewrite",
      notificationPlan: { kind: "none", reason: "menu_change_not_notified" },
      calendarPlan: "enqueue_upsert",
      previewFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("counts the 5-minute cleanup once for the longest allowed total of 235 minutes", async () => {
    // 90 + 90 + 55 = 235 treatment minutes -> 240 minutes held, ending 14:00 JST.
    const body = await previewOk(["menu_long_90_a", "menu_long_90_b", "menu_long_55"]);

    expect(body).toMatchObject({
      lockPlan: "rewrite",
      after: {
        treatmentMinutes: 235,
        occupancyMinutes: 240,
        startAt: START_AT,
        endAt: "2026-06-01T05:00:00.000Z",
        services: [
          { serviceId: "menu_long_90_a", name: "Long A", durationMinutes: 90 },
          { serviceId: "menu_long_90_b", name: "Long B", durationMinutes: 90 },
          { serviceId: "menu_long_55", name: "Long C", durationMinutes: 55 },
        ],
      },
    });
  });

  it("plans unchanged locks when another menu keeps the same length", async () => {
    const body = await previewOk(["menu_massage_60"]);

    expect(body).toMatchObject({
      lockPlan: "unchanged",
      before: { occupancyMinutes: 65, endAt: END_AT },
      after: {
        services: [{ serviceId: "menu_massage_60", name: "Massage", durationMinutes: 60 }],
        occupancyMinutes: 65,
        treatmentMinutes: 60,
        endAt: END_AT,
      },
    });
    expect((await previewOk(["menu_half_30_a", "menu_half_30_b"]))).toMatchObject({
      lockPlan: "unchanged",
      after: { occupancyMinutes: 65, endAt: END_AT },
    });
  });

  it("treats a reordering as a change and the same order as no_change", async () => {
    db.sqlite.prepare("UPDATE reservations SET service_id = 'menu_half_30_a' WHERE id = ?").run(RESERVATION_ID);
    setMenuRows([["menu_half_30_a", "Half A", 30], ["menu_half_30_b", "Half B", 30]]);

    const reordered = await previewOk(["menu_half_30_b", "menu_half_30_a"]);
    expect(reordered).toMatchObject({
      lockPlan: "unchanged",
      before: { services: [
        { serviceId: "menu_half_30_a", name: "Half A", durationMinutes: 30 },
        { serviceId: "menu_half_30_b", name: "Half B", durationMinutes: 30 },
      ] },
      after: { services: [
        { serviceId: "menu_half_30_b", name: "Half B", durationMinutes: 30 },
        { serviceId: "menu_half_30_a", name: "Half A", durationMinutes: 30 },
      ] },
    });
    await expectFailure(await preview(["menu_half_30_a", "menu_half_30_b"]), 409, "no_change");
  });

  it("returns no_change for the current menu of a reservation without a saved menu list", async () => {
    db.sqlite.prepare("DELETE FROM reservation_services WHERE reservation_id = ?").run(RESERVATION_ID);

    await expectFailure(await preview(["menu_cut_60"]), 409, "no_change");
  });

  it("reads the previous menus of an old reservation from service_id alone, with the current name and length", async () => {
    db.sqlite.prepare("DELETE FROM reservation_services WHERE reservation_id = ?").run(RESERVATION_ID);
    db.sqlite.prepare("UPDATE services SET name = 'Cut (renamed)' WHERE id = 'menu_cut_60'").run();

    const body = await previewOk(["menu_color_90"]);
    expect(body).toMatchObject({
      before: { services: [{ serviceId: "menu_cut_60", name: "Cut (renamed)", durationMinutes: 60 }], occupancyMinutes: 65 },
    });
  });

  it("shows the saved snapshot of a menu, not today's name or length, and keeps a hand-set length", async () => {
    setMenuRows([["menu_cut_60", "Cut (old name)", 55]]);
    db.sqlite.prepare("UPDATE reservations SET duration_minutes = 100, end_at = '2026-06-01T02:40:00.000Z' WHERE id = ?")
      .run(RESERVATION_ID);

    const body = await previewOk(["menu_color_90"]);
    expect(body).toMatchObject({
      before: {
        services: [{ serviceId: "menu_cut_60", name: "Cut (old name)", durationMinutes: 55 }],
        treatmentMinutes: 95,
        occupancyMinutes: 100,
        endAt: "2026-06-01T02:40:00.000Z",
      },
      after: { occupancyMinutes: 95, endAt: "2026-06-01T02:35:00.000Z" },
      lockPlan: "rewrite",
    });
  });

  it("never shows a negative treatment length for a 5-minute legacy reservation", async () => {
    db.sqlite.prepare("UPDATE reservations SET duration_minutes = 5, end_at = '2026-06-01T01:05:00.000Z' WHERE id = ?")
      .run(RESERVATION_ID);

    expect(await previewOk(["menu_color_90"])).toMatchObject({
      before: { treatmentMinutes: 0, occupancyMinutes: 5, endAt: "2026-06-01T01:05:00.000Z" },
    });
  });

  it("works for a pending_approval reservation", async () => {
    db.sqlite.prepare("UPDATE reservations SET status = 'pending_approval', pending_expires_at = '2026-06-01T12:00:00.000Z' WHERE id = ?")
      .run(RESERVATION_ID);
    db.sqlite.prepare("UPDATE slot_locks SET lock_status = 'pending', expires_at = '2026-06-01T12:00:00.000Z'").run();

    expect(await previewOk(["menu_color_90"])).toMatchObject({ status: "pending_approval", lockPlan: "rewrite" });
  });

  it("works for a pending_approval reservation whose deadline passed before the expiry job ran", async () => {
    vi.setSystemTime(new Date("2026-06-01T00:30:00.000Z"));
    db.sqlite.prepare("UPDATE reservations SET status = 'pending_approval', pending_expires_at = '2026-06-01T00:10:00.000Z' WHERE id = ?")
      .run(RESERVATION_ID);
    db.sqlite.prepare("UPDATE slot_locks SET lock_status = 'pending', expires_at = '2026-06-01T00:10:00.000Z'").run();

    expect(await previewOk(["menu_color_90"])).toMatchObject({ status: "pending_approval", lockPlan: "rewrite" });
  });

  it("answers checked_in for a checked-in reservation", async () => {
    db.sqlite.prepare("UPDATE reservations SET checked_in_at = '2026-06-01T00:55:00.000Z' WHERE id = ?").run(RESERVATION_ID);

    expect(await previewOk(["menu_color_90"])).toMatchObject({ status: "checked_in", lockPlan: "rewrite" });
  });

  it("allows a checked-in reservation to be shortened after both its start and its new end have passed", async () => {
    vi.setSystemTime(new Date("2026-06-01T03:00:00.000Z"));
    db.sqlite.prepare("UPDATE reservations SET checked_in_at = '2026-06-01T00:55:00.000Z' WHERE id = ?").run(RESERVATION_ID);

    expect(await previewOk(["menu_short_30"])).toMatchObject({
      status: "checked_in",
      lockPlan: "rewrite",
      after: { treatmentMinutes: 30, occupancyMinutes: 35, startAt: START_AT, endAt: "2026-06-01T01:35:00.000Z" },
    });
  });

  // Holds the menu read of the next request just before it runs (a batch that holds it waits as a whole).
  const holdMenuRead = () => {
    let release!: () => void;
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const held = new Set<D1PreparedStatement>();
    const batch = db.batch.bind(db);
    db.batch = async (statements) => {
      if (statements.some((statement) => held.has(statement))) { enter(); await released; }
      return batch(statements);
    };
    const prepare = db.prepare.bind(db);
    let intercepted = false;
    db.prepare = (sql) => {
      const statement = prepare(sql);
      if (intercepted || !sql.includes("FROM reservation_services WHERE reservation_id")) return statement;
      intercepted = true;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        const bound = bind(...values);
        const all = bound.all.bind(bound);
        bound.all = async <T>() => { enter(); await released; return all<T>(); };
        held.add(bound);
        return bound;
      };
      return statement;
    };
    return { entered, release };
  };

  it("answers version_conflict, not a table of mixed versions, when another save lands between the reservation and the menu read", async () => {
    const held = holdMenuRead();
    const pending = preview(["menu_massage_60"]);
    try {
      await held.entered;
      // Another save: version 4, color 90, as a committed change leaves it.
      db.sqlite.prepare(`
        UPDATE reservations SET service_id = 'menu_color_90', duration_minutes = 95, end_at = '2026-06-01T02:35:00.000Z', version = 4
        WHERE id = ?
      `).run(RESERVATION_ID);
      setMenuRows([["menu_color_90", "Color", 90]]);
    } finally {
      held.release();
    }

    await expect((await pending).json()).resolves.toEqual({ ok: false, reason: "version_conflict", version: 4, status: "confirmed" });
  });

  it("writes nothing, and keeps the customer out of the answer", async () => {
    const tables = [
      "reservations", "reservation_services", "slot_locks", "customer_time_locks", "slot_lock_history",
      "audit_logs", "idempotency_keys", "notification_jobs", "calendar_sync_jobs", "reservation_menu_change_operations",
    ];
    const snapshot = () => tables.map((table) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
    const before = snapshot();

    const response = await preview(["menu_color_90"]);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("Menu Preview Customer");
    expect(text).not.toContain("0750000003");
    expect(text).not.toContain("menu-preview-phone-hash");
    expect(text).not.toContain("menu-preview-line-user");
    expect(snapshot()).toEqual(before);
  });

  it("binds the fingerprint to the menu order, actor and version, not to the time or deadline", async () => {
    const first = (await previewOk(["menu_color_90"])).previewFingerprint;

    vi.setSystemTime(new Date("2026-06-01T00:05:00.000Z"));
    expect((await previewOk(["menu_color_90"])).previewFingerprint).toBe(first);
    expect((await previewOk(["menu_massage_60"])).previewFingerprint).not.toBe(first);

    const token = seedActor("menu-preview-system-admin", "system_admin");
    const otherActor = await preview(["menu_color_90"], { token });
    // A refused request has no fingerprint, which would pass `not.toBe` for the wrong reason.
    expect(otherActor.status).toBe(200);
    const otherFingerprint = ((await otherActor.json()) as { previewFingerprint: string }).previewFingerprint;
    expect(otherFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(otherFingerprint).not.toBe(first);

    const pair = (await previewOk(["menu_half_30_a", "menu_half_30_b"])).previewFingerprint;
    expect((await previewOk(["menu_half_30_b", "menu_half_30_a"])).previewFingerprint).not.toBe(pair);

    db.sqlite.prepare("UPDATE reservations SET version = 4 WHERE id = ?").run(RESERVATION_ID);
    expect((await previewOk(["menu_color_90"], 4)).previewFingerprint).not.toBe(first);
  });

  it("keeps the fingerprint when only the pending deadline moves", async () => {
    db.sqlite.prepare("UPDATE reservations SET status = 'pending_approval', pending_expires_at = '2026-06-01T12:00:00.000Z' WHERE id = ?")
      .run(RESERVATION_ID);
    const first = (await previewOk(["menu_color_90"])).previewFingerprint;
    db.sqlite.prepare("UPDATE reservations SET pending_expires_at = '2026-06-01T13:00:00.000Z' WHERE id = ?").run(RESERVATION_ID);

    expect((await previewOk(["menu_color_90"])).previewFingerprint).toBe(first);
  });

  it("allows staff at their own store and rejects the same reservation after reassignment", async () => {
    const token = seedActor("menu-preview-staff", "staff", "staff_owner_kyoto");
    expect((await preview(["menu_color_90"], { token })).status).toBe(200);

    db.sqlite.prepare("UPDATE admin_users SET staff_member_id = 'staff_owner_osaka' WHERE id = 'menu-preview-staff'").run();
    await expectFailure(await preview(["menu_color_90"], { token }), 403, "forbidden");
  });

  it("refuses a missing reservation and a missing login", async () => {
    await expectFailure(await preview(["menu_color_90"], { reservationId: "missing" }), 404, "not_found");
    await expectFailure(await preview(["menu_color_90"], { token: null }), 403, "admin_auth_failed");
  });
  it("answers 429 rate_limited on preview, commit and check once the admin is over the mutation limit", async () => {
    const key = createHash("sha256").update("admin_mutation:menu-preview-owner").digest("hex");
    db.sqlite.prepare(`
      WITH RECURSIVE attempts(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM attempts WHERE n < 300)
      INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at)
      SELECT 'admin-attempt-' || n, 'admin_mutation', ?, '2026-05-31T23:59:00.000Z' FROM attempts
    `).run(key);
    const commitBody = {
      contractVersion: CONTRACT_VERSION, expectedVersion: 3, serviceIds: ["menu_color_90"],
      idempotencyKey: `menu-v1:00000000-0000-4000-8000-000000000001:${"a".repeat(64)}`,
      previewFingerprint: "a".repeat(64),
    };
    const postCommit = (query: string) => createApp().request(
      `/api/admin/reservations/${RESERVATION_ID}/menu-change/commit${query}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": ownerToken },
        body: JSON.stringify(commitBody),
      },
      { DB: db, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, ENVIRONMENT: "staging" },
    );

    await expectFailure(await preview(["menu_color_90"]), 429, "rate_limited");
    await expectFailure(await postCommit(""), 429, "rate_limited");
    await expectFailure(await postCommit("?mode=check"), 429, "rate_limited");
  });

  describe("refusals", () => {
    // Right after the reservation: 11:05-12:00 JST.
    const NEXT_START = END_AT;
    const NEXT_END = "2026-06-01T03:00:00.000Z";

    const insertOtherCustomer = (id: string, phoneHash: string) => {
      db.sqlite.prepare(`
        INSERT INTO customers (id, display_name, phone_normalized, phone_hash, block_status)
        VALUES (?, 'Other Fictional Customer', ?, ?, 'active')
      `).run(id, `0750000${id.length}9`, phoneHash);
    };

    const insertCustomerLocks = (ownerId: string, customerId: string, phoneHash: string, startAt: string, endAt: string) => {
      seedOwner(ownerId, customerId, startAt, endAt);
      for (let at = Date.parse(startAt); at < Date.parse(endAt); at += 5 * 60_000) {
        const slotAt = new Date(at).toISOString();
        db.sqlite.prepare(`
          INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status, phone_hash)
          VALUES (?, ?, ?, 'reservation', ?, 'confirmed', ?)
        `).run(`customer-lock-${ownerId}-${slotAt}`, customerId, slotAt, ownerId, phoneHash);
      }
    };

    const insertBlock = (startAt: string, endAt: string, status = "active") => {
      db.sqlite.prepare(`
        INSERT INTO external_blocks (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status)
        VALUES (?, 'kyoto', 'resource_kyoto_calendar', 'admin_block', 'Fictional block', ?, ?, ?)
      `).run(`block-${startAt}-${status}`, startAt, endAt, status);
    };

    // A trigger refuses a closure over an active reservation. One added after the booking (a closure
    // synced from Google, say) is simulated with the guard dropped for this test's database.
    const insertClosure = (startAt: string, endAt: string) => {
      db.sqlite.exec("DROP TRIGGER IF EXISTS trg_store_closures_reject_active_reservation_insert");
      db.sqlite.prepare(`
        INSERT INTO store_closures (id, store_id, starts_at, ends_at, source)
        VALUES (?, 'kyoto', ?, ?, 'admin')
      `).run(`closure-${startAt}`, startAt, endAt);
    };

    // Moves the reservation to [startAt, startAt + minutes) with its locks.
    const moveReservation = (startAt: string, minutes: number) => {
      const endAt = new Date(Date.parse(startAt) + minutes * 60_000).toISOString();
      db.sqlite.prepare("DELETE FROM slot_locks WHERE owner_id = ?").run(RESERVATION_ID);
      db.sqlite.prepare("DELETE FROM customer_time_locks WHERE owner_id = ?").run(RESERVATION_ID);
      db.sqlite.prepare("UPDATE reservations SET start_at = ?, end_at = ?, duration_minutes = ? WHERE id = ?")
        .run(startAt, endAt, minutes, RESERVATION_ID);
      insertLocks(RESERVATION_ID, startAt, endAt);
    };

    it("refuses a longer menu that runs into another reservation, with the reason alone", async () => {
      insertOtherCustomer("menu-preview-other-customer", "menu-preview-other-hash");
      db.sqlite.prepare(`
        INSERT INTO reservations (
          id, store_id, service_id, customer_id, resource_id, source,
          status, start_at, end_at, duration_minutes, created_by, updated_by, idempotency_key, version
        ) VALUES ('menu-preview-next', 'kyoto', 'menu_cut_60', 'menu-preview-other-customer', 'resource_kyoto_calendar',
          'admin', 'confirmed', ?, ?, 55, 'fixture', 'fixture', 'menu-preview-next-fixture', 1)
      `).run(NEXT_START, NEXT_END);
      db.sqlite.prepare(`
        INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
        VALUES ('slot-menu-preview-next', 'kyoto', 'resource_kyoto_calendar', ?, 'reservation', 'menu-preview-next', 'confirmed')
      `).run(NEXT_START);
      insertCustomerLocks("menu-preview-next", "menu-preview-other-customer", "menu-preview-other-hash", NEXT_START, NEXT_END);

      const response = await preview(["menu_color_90"]);
      expect(response.status).toBe(409);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ ok: false, reason: "slot_unavailable" });
      expect(text).not.toContain("Other Fictional Customer");
      expect(text).not.toContain("menu-preview-next");
      expect(text).not.toContain("menu-preview-other");
    });

    it("lets a longer menu end exactly where the next reservation starts", async () => {
      // 95 minutes from 10:00 JST ends 11:35 JST; the next lock starts at 11:35 JST.
      insertLocks("menu-preview-next", "2026-06-01T02:35:00.000Z", NEXT_END);

      expect(await previewOk(["menu_color_90"])).toMatchObject({ lockPlan: "rewrite" });
    });

    it("refuses a longer menu that overlaps another reservation of the same customer", async () => {
      // No slot lock of the same resource: only the customer's own time is taken.
      insertCustomerLocks("menu-preview-same-customer", CUSTOMER_ID, "menu-preview-phone-hash", NEXT_START, NEXT_END);

      await expectFailure(await preview(["menu_color_90"]), 409, "customer_time_conflict");
    });

    it("refuses a longer menu that overlaps another customer record with the same phone hash", async () => {
      insertOtherCustomer("menu-preview-same-phone", "menu-preview-phone-hash");
      insertCustomerLocks("menu-preview-same-phone-reservation", "menu-preview-same-phone", "menu-preview-phone-hash", NEXT_START, NEXT_END);

      await expectFailure(await preview(["menu_color_90"]), 409, "customer_time_conflict");
    });

    it("refuses a longer menu that runs into an active external block, and ignores a cancelled one", async () => {
      insertBlock(NEXT_START, NEXT_END, "cancelled");
      expect(await previewOk(["menu_color_90"])).toMatchObject({ lockPlan: "rewrite" });

      insertBlock(NEXT_START, NEXT_END);
      await expectFailure(await preview(["menu_color_90"]), 409, "slot_unavailable");
    });

    it("refuses a longer menu that ends after closing time, and accepts one that ends at closing time", async () => {
      // Closing time is 20:00 JST. 18:30 JST + 95 minutes ends 20:05 JST.
      moveReservation("2026-06-01T09:30:00.000Z", 65);
      await expectFailure(await preview(["menu_color_90"]), 400, "outside_business_hours");

      // 18:25 JST + 95 minutes ends at 20:00 JST.
      moveReservation("2026-06-01T09:25:00.000Z", 65);
      expect(await previewOk(["menu_color_90"])).toMatchObject({
        after: { endAt: "2026-06-01T11:00:00.000Z" },
      });
    });

    it("refuses a longer menu that runs into a store closure", async () => {
      insertClosure(NEXT_START, NEXT_END);

      await expectFailure(await preview(["menu_color_90"]), 400, "store_closed");
    });

    it("does not apply the men's menu hours to the new length", async () => {
      // The store's men's window has no Monday (weekday 1); the check must still use the store's own hours.
      db.sqlite.prepare(`
        INSERT INTO services (id, store_id, name, duration_minutes, active, mens_menu)
        VALUES ('menu_mens_90', 'kyoto', 'Mens Fictional', 90, 1, 1)
      `).run();

      expect(await previewOk(["menu_mens_90"])).toMatchObject({
        lockPlan: "rewrite",
        after: { occupancyMinutes: 95, endAt: "2026-06-01T02:35:00.000Z" },
      });
    });

    it("passes a same-length change even when the reservation overlaps an external block or closure now", async () => {
      insertBlock("2026-06-01T01:30:00.000Z", "2026-06-01T01:45:00.000Z");
      insertClosure("2026-06-01T01:50:00.000Z", "2026-06-01T02:00:00.000Z");

      expect(await previewOk(["menu_massage_60"])).toMatchObject({ lockPlan: "unchanged" });
    });

    it("passes a same-length change even after closing time or on a day the store is closed", async () => {
      // 19:30 JST + 65 minutes ends 20:35 JST, past closing; the stored reservation is not re-judged.
      moveReservation("2026-06-01T10:30:00.000Z", 65);
      expect(await previewOk(["menu_massage_60"])).toMatchObject({ lockPlan: "unchanged" });

      // Friday 2026-06-05 has no business hours at all.
      moveReservation("2026-06-05T03:00:00.000Z", 65);
      expect(await previewOk(["menu_massage_60"])).toMatchObject({ lockPlan: "unchanged" });
    });

    it("passes a shorter menu with no other reservation, and an external block or closure outside the new range", async () => {
      // The new range is 10:00-10:35 JST; 10:40-11:00 JST stays inside the old range only.
      insertBlock("2026-06-01T01:40:00.000Z", "2026-06-01T02:00:00.000Z");
      insertClosure("2026-06-01T01:45:00.000Z", "2026-06-01T01:55:00.000Z");

      expect(await previewOk(["menu_short_30"])).toMatchObject({
        lockPlan: "rewrite",
        after: { occupancyMinutes: 35, endAt: "2026-06-01T01:35:00.000Z" },
      });
    });

    it("refuses a shorter menu only when an external block entered the new range after the booking", async () => {
      insertBlock("2026-06-01T01:20:00.000Z", "2026-06-01T01:50:00.000Z");

      await expectFailure(await preview(["menu_short_30"]), 409, "slot_unavailable");
    });

    it("refuses a shorter menu only when a closure entered the new range after the booking", async () => {
      insertClosure("2026-06-01T01:10:00.000Z", "2026-06-01T01:20:00.000Z");

      await expectFailure(await preview(["menu_short_30"]), 400, "store_closed");
    });

    it("answers version_conflict before the status, with the current version and status only", async () => {
      db.sqlite.prepare("UPDATE reservations SET status = 'completed' WHERE id = ?").run(RESERVATION_ID);

      const stale = await preview(["menu_color_90"], undefined, 2);
      expect(stale.status).toBe(409);
      await expect(stale.json()).resolves.toEqual({ ok: false, reason: "version_conflict", version: 3, status: "completed" });
    });

    it("answers version_conflict with checked_in for a checked-in reservation read at an old version", async () => {
      db.sqlite.prepare("UPDATE reservations SET checked_in_at = '2026-06-01T00:55:00.000Z' WHERE id = ?").run(RESERVATION_ID);

      const stale = await preview(["menu_color_90"], undefined, 2);
      expect(stale.status).toBe(409);
      await expect(stale.json()).resolves.toEqual({ ok: false, reason: "version_conflict", version: 3, status: "checked_in" });
    });

    it.each(["completed", "cancelled_by_admin", "cancelled_by_customer", "no_show", "rejected", "expired"])(
      "answers invalid_transition for a %s reservation read at the current version",
      async (status) => {
        db.sqlite.prepare("UPDATE reservations SET status = ? WHERE id = ?").run(status, RESERVATION_ID);

        await expectFailure(await preview(["menu_color_90"]), 409, "invalid_transition");
      },
    );

    it("refuses a menu that is turned off, of another store or not a multiple of 5 minutes", async () => {
      db.sqlite.prepare("UPDATE services SET active = 0 WHERE id = 'menu_color_90'").run();
      await expectFailure(await preview(["menu_color_90"]), 400, "service_not_available");

      db.sqlite.prepare(`
        INSERT INTO services (id, store_id, name, duration_minutes, active)
        VALUES ('menu_osaka_60', 'osaka', 'Osaka Fictional', 60, 1)
      `).run();
      await expectFailure(await preview(["menu_osaka_60"]), 400, "service_not_available");

      db.sqlite.prepare("INSERT INTO services (id, store_id, name, duration_minutes, active) VALUES ('menu_odd_33', 'kyoto', 'Odd', 33, 1)").run();
      await expectFailure(await preview(["menu_odd_33"]), 400, "service_not_available");
      await expectFailure(await preview(["menu_massage_60", "menu_odd_33"]), 400, "service_not_available");
    });

    it("keeps a menu the reservation already has even if it was turned off since", async () => {
      db.sqlite.prepare("UPDATE services SET active = 0 WHERE id = 'menu_cut_60'").run();

      expect(await previewOk(["menu_cut_60", "menu_half_30_a"])).toMatchObject({
        after: { services: [
          { serviceId: "menu_cut_60", name: "Cut", durationMinutes: 60 },
          { serviceId: "menu_half_30_a", name: "Half A", durationMinutes: 30 },
        ] },
      });
    });

    it("answers invalid_request for menus whose treatment adds up to 240 minutes", async () => {
      // 90 + 90 + 60 = 240 treatment minutes, over the 235-minute limit.
      await expectFailure(await preview(["menu_long_90_a", "menu_long_90_b", "menu_massage_60"]), 400, "invalid_request");
    });
  });
});
