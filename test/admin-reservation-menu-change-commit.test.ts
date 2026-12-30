import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as lineApi from "../src/auth/line";
import { processDueCalendarSyncJobs } from "../src/google/calendar-sync";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
} from "./helpers/admin-access";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Commit of the menu change (specs/011, T018): what a successful save writes, and
// that nothing else changes. Refusals are T034, replay and recovery are T038, what the rest of the
// system shows afterwards is T047.

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "admin-menu-change-commit-aud";
const CONTRACT = "reservation-menu-change-v1";
const RESERVATION = "menu-commit-reservation";
const CUSTOMER = "menu-commit-customer";
const RESOURCE = "resource_kyoto_calendar";
const START = "2026-12-21T01:00:00.000Z"; // Monday 10:00 in Asia/Tokyo
const OLD_END = "2026-12-21T02:05:00.000Z";
const KEY = createAccessSigningKey("menu-commit-key");
const OWNER = "menu-commit-owner";

const CUT = "svc_menu_cut_60";
const COLOR = "svc_menu_color_90";
const TRIM = "svc_menu_trim_60";
const SHORT = "svc_menu_short_30";
const MAX_SERVICES = [
  ...Array.from({ length: 11 }, (_, index) => `svc_menu_max_${String(index + 1).padStart(2, "0")}`),
  "svc_menu_max_12",
];

const CUSTOMER_PII = ["Menu Commit Customer", "0750000003", "menu-commit-phone", "menu-commit-line"];

const pause = () => {
  let release!: () => void;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, wait: async () => { enter(); await released; } };
};

const makeKey = (previewFingerprint: string) =>
  `menu-v1:${randomUUID()}:${createHash("sha256").update(previewFingerprint).digest("hex")}`;

describe("admin reservation menu change commit", () => {
  let db: SqliteD1Database;
  let ownerToken: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
    db = createMigratedSqliteD1();
    const email = `${OWNER}@example.com`;
    const sub = `${OWNER}-subject`;
    insertAdminUser(db, { id: OWNER, email, accessSubject: sub });
    ownerToken = createAccessJwtFixture({
      issuer: TEAM_DOMAIN, audience: ACCESS_AUD, keyId: KEY.jwk.kid, signingKey: KEY,
      claims: { email, sub, exp: Date.parse("2026-12-10T00:00:00Z") / 1000 },
    }).token;
    vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, KEY.jwk));

    const insertService = db.sqlite.prepare(
      "INSERT INTO services (id, store_id, name, duration_minutes) VALUES (?, 'kyoto', ?, ?)"
    );
    insertService.run(CUT, "カット", 60);
    insertService.run(COLOR, "カラー", 90);
    insertService.run(TRIM, "トリム", 60);
    insertService.run(SHORT, "ショート", 30);
    MAX_SERVICES.forEach((id, index) => insertService.run(id, `長い組${index + 1}`, index === 11 ? 15 : 20));

    db.sqlite.exec(`
      INSERT INTO customers (id, display_name, phone_normalized, phone_hash, block_status)
        VALUES ('${CUSTOMER}', 'Menu Commit Customer', '0750000003', 'menu-commit-phone', 'active');
      INSERT INTO line_identities (id, customer_id, channel_id, line_user_id)
        VALUES ('menu-commit-line', '${CUSTOMER}', 'menu-commit-channel', 'menu-commit-line-user');
    `);
  });

  afterEach(() => {
    db.sqlite.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // A 65-minute reservation (60-minute menu plus the 5-minute turnover): 13 five-minute slots from 10:00.
  const seedReservation = ({
    status = "confirmed", pendingExpiresAt = null, serviceId = CUT, durationMinutes = 65, endAt = OLD_END,
  }: { status?: string; pendingExpiresAt?: string | null; serviceId?: string; durationMinutes?: number; endAt?: string } = {}) => {
    const lockStatus = status === "pending_approval" ? "pending" : "confirmed";
    db.sqlite.prepare(`
      INSERT INTO reservations (
        id, store_id, service_id, customer_id, resource_id, line_identity_id, source, status,
        start_at, end_at, duration_minutes, pending_expires_at, created_by, updated_by,
        idempotency_key, google_sync_state, version, updated_at
      ) VALUES (?, 'kyoto', ?, ?, ?, 'menu-commit-line', 'admin', ?, ?, ?, ?, ?, 'fixture', 'fixture',
        'menu-commit-fixture', 'synced', 3, '2026-12-01 00:00:00')
    `).run(RESERVATION, serviceId, CUSTOMER, RESOURCE, status, START, endAt, durationMinutes, pendingExpiresAt);
    db.sqlite.prepare(`
      INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
      VALUES (?, ?, 0, 'カット', 60)
    `).run(RESERVATION, serviceId);
    const startMs = Date.parse(START);
    for (let slot = 0; slot < durationMinutes / 5; slot += 1) {
      const slotAt = new Date(startMs + slot * 5 * 60_000).toISOString();
      db.sqlite.prepare(`
        INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status, expires_at)
        VALUES (?, 'kyoto', ?, ?, 'reservation', ?, ?, ?)
      `).run(`old-slot-${slot}`, RESOURCE, slotAt, RESERVATION, lockStatus, pendingExpiresAt);
      db.sqlite.prepare(`
        INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status, expires_at, phone_hash)
        VALUES (?, ?, ?, 'reservation', ?, ?, ?, 'menu-commit-phone')
      `).run(`old-customer-slot-${slot}`, CUSTOMER, slotAt, RESERVATION, lockStatus, pendingExpiresAt);
    }
  };

  const post = (endpoint: "preview" | "commit", body: unknown) => createApp().request(
    `/api/admin/reservations/${RESERVATION}/menu-change/${endpoint}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": ownerToken },
      body: JSON.stringify(body),
    },
    { DB: db, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, ENVIRONMENT: "staging" },
  );

  const confirm = async (serviceIds: string[], expectedVersion = 3) => {
    const preview = await post("preview", { contractVersion: CONTRACT, expectedVersion, serviceIds });
    expect(preview.status).toBe(200);
    const { previewFingerprint } = await preview.json() as { previewFingerprint: string };
    return {
      contractVersion: CONTRACT, expectedVersion, serviceIds, previewFingerprint,
      idempotencyKey: makeKey(previewFingerprint),
    };
  };

  const commit = async (serviceIds: string[]) => {
    const response = await post("commit", await confirm(serviceIds));
    expect(response.status).toBe(200);
    return await response.json() as {
      operationId: string;
      change: unknown;
      effects: { calendar: { jobId: string } };
    };
  };

  const reservationRow = () => db.sqlite.prepare("SELECT * FROM reservations WHERE id = ?").get(RESERVATION) as Record<string, unknown>;
  const count = (sql: string, ...values: string[]) =>
    (db.sqlite.prepare(`SELECT COUNT(*) AS count FROM (${sql})`).get(...values) as { count: number }).count;
  const rows = (sql: string, ...values: string[]) => db.sqlite.prepare(sql).all(...values);

  // The columns the menu change never writes (data-model.md §2 "変えないもの").
  const untouchedColumns = (row: Record<string, unknown>) => {
    const {
      service_id: _s, duration_minutes: _d, end_at: _e, google_sync_state: _g, version: _v, updated_by: _u, updated_at: _a,
      ...rest
    } = row;
    return rest;
  };

  // 0067: a lock's owner must exist. Another customer's booking owns the competing locks below.
  const seedOtherReservation = (startAt: string) => seedLockOwnerReservation(db.sqlite, {
    id: "other-reservation", customerId: "other-owner-customer", startAt, endAt: new Date(Date.parse(startAt) + 3_600_000).toISOString()
  });

  it("applies a confirmed 60 to 90 minute change and writes only what the data model lists", async () => {
    seedReservation();
    seedOtherReservation("2026-12-21T05:00:00.000Z");
    db.sqlite.prepare(`
      INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
      VALUES ('other-slot', 'kyoto', ?, '2026-12-21T05:00:00.000Z', 'reservation', 'other-reservation', 'confirmed')
    `).run(RESOURCE);
    const before = reservationRow();
    const otherLocksBefore = rows("SELECT * FROM slot_locks WHERE owner_id <> ? ORDER BY id", RESERVATION);

    const result = await commit([COLOR]);

    const beforeSnapshot = {
      services: [{ serviceId: CUT, name: "カット", durationMinutes: 60 }],
      treatmentMinutes: 60, occupancyMinutes: 65, startAt: START, endAt: OLD_END,
    };
    const afterSnapshot = {
      services: [{ serviceId: COLOR, name: "カラー", durationMinutes: 90 }],
      treatmentMinutes: 90, occupancyMinutes: 95, startAt: START, endAt: "2026-12-21T02:35:00.000Z",
    };
    expect(result).toMatchObject({
      ok: true, contractVersion: CONTRACT, replayed: false, operationId: expect.any(String),
      change: { beforeVersion: 3, appliedVersion: 4, before: beforeSnapshot, after: afterSnapshot },
      reservation: {
        id: RESERVATION, version: 4, status: "confirmed", storeId: "kyoto", resourceId: RESOURCE,
        startAt: START, endAt: "2026-12-21T02:35:00.000Z", occupancyMinutes: 95,
      },
      effects: {
        notification: { kind: "none", reason: "menu_change_not_notified" },
        calendar: { kind: "enqueue_upsert", jobId: expect.any(String) },
        locks: { kind: "rewritten" },
      },
    });

    const after = reservationRow();
    expect(after).toMatchObject({
      service_id: COLOR, duration_minutes: 95, end_at: "2026-12-21T02:35:00.000Z",
      google_sync_state: "pending", version: 4, updated_by: OWNER,
    });
    expect(after.updated_at).not.toBe("2026-12-01 00:00:00");
    expect(untouchedColumns(after)).toEqual(untouchedColumns(before));

    expect(rows("SELECT service_id, display_order, name_snapshot, duration_minutes FROM reservation_services WHERE reservation_id = ?", RESERVATION))
      .toEqual([{ service_id: COLOR, display_order: 0, name_snapshot: "カラー", duration_minutes: 90 }]);

    expect(rows("SELECT COUNT(*) AS count, MIN(slot_at) AS first, MAX(slot_at) AS last, SUM(lock_status = 'confirmed') AS confirmedCount FROM slot_locks WHERE owner_id = ?", RESERVATION))
      .toEqual([{ count: 19, first: START, last: "2026-12-21T02:30:00.000Z", confirmedCount: 19 }]);
    expect(rows("SELECT COUNT(*) AS count, MIN(slot_at) AS first, MAX(slot_at) AS last, SUM(phone_hash IS 'menu-commit-phone') AS matchingHashCount FROM customer_time_locks WHERE owner_id = ?", RESERVATION))
      .toEqual([{ count: 19, first: START, last: "2026-12-21T02:30:00.000Z", matchingHashCount: 19 }]);
    expect(count("SELECT 1 FROM slot_locks WHERE owner_id = ? AND id LIKE 'old-slot-%'", RESERVATION)).toBe(0);
    expect(rows("SELECT * FROM slot_locks WHERE owner_id <> ? ORDER BY id", RESERVATION)).toEqual(otherLocksBefore);
    expect(rows("SELECT action, COUNT(*) AS count FROM slot_lock_history WHERE reason = 'admin_menu_change' GROUP BY action ORDER BY action"))
      .toEqual([{ action: "created", count: 19 }, { action: "released", count: 13 }]);
    expect(rows("SELECT DISTINCT actor_type, actor_id FROM slot_lock_history WHERE reason = 'admin_menu_change'"))
      .toEqual([{ actor_type: "staff", actor_id: OWNER }]);

    expect(rows("SELECT id, dedupe_key, owner_type, owner_id, google_action, status FROM calendar_sync_jobs")).toEqual([{
      id: result.effects.calendar.jobId,
      dedupe_key: `reservation:${RESERVATION}:google:upsert:revision:4`,
      owner_type: "reservation", owner_id: RESERVATION, google_action: "upsert", status: "queued",
    }]);
    expect(count("SELECT 1 FROM notification_jobs")).toBe(0);

    expect(rows("SELECT id, actor_type, actor_id, action, target_type, target_id FROM audit_logs WHERE action = 'admin_reservation_menu_changed'"))
      .toEqual([{
        id: result.operationId, actor_type: "staff", actor_id: OWNER,
        action: "admin_reservation_menu_changed", target_type: "reservation", target_id: RESERVATION,
      }]);
    const audit = db.sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE id = ?").get(result.operationId) as { metadata_json: string };
    expect(JSON.parse(audit.metadata_json)).toEqual({
      previousServices: beforeSnapshot.services,
      nextServices: afterSnapshot.services,
      previousDurationMinutes: 65,
      nextDurationMinutes: 95,
      previousEndAt: OLD_END,
      nextEndAt: "2026-12-21T02:35:00.000Z",
    });

    const operation = db.sqlite.prepare("SELECT * FROM reservation_menu_change_operations").all() as Array<Record<string, string | number>>;
    expect(operation).toHaveLength(1);
    expect(operation[0]).toMatchObject({
      operation_id: result.operationId, reservation_id: RESERVATION, actor_id: OWNER,
      status: "succeeded", before_version: 3, applied_version: 4,
    });
    expect(JSON.parse(operation[0].before_snapshot_json as string)).toEqual(beforeSnapshot);
    expect(JSON.parse(operation[0].after_snapshot_json as string)).toEqual(afterSnapshot);
    expect(JSON.parse(operation[0].effects_json as string)).toEqual({
      notification: { kind: "none", reason: "menu_change_not_notified" },
      calendar: { kind: "enqueue_upsert", jobId: result.effects.calendar.jobId },
      locks: { kind: "rewritten" },
    });

    // The audit row and the operation row stay for as long as the reservation does: no customer data in them.
    const stored = JSON.stringify([audit, operation]);
    for (const personal of CUSTOMER_PII) expect(stored).not.toContain(personal);
  });

  it("rewrites the menu list in the chosen order and keeps the first menu as the representative one", async () => {
    seedReservation();

    await commit([COLOR, SHORT, CUT]);

    expect(reservationRow()).toMatchObject({ service_id: COLOR, duration_minutes: 185, version: 4 });
    expect(rows("SELECT service_id, display_order, name_snapshot, duration_minutes FROM reservation_services WHERE reservation_id = ? ORDER BY display_order", RESERVATION))
      .toEqual([
        { service_id: COLOR, display_order: 0, name_snapshot: "カラー", duration_minutes: 90 },
        { service_id: SHORT, display_order: 1, name_snapshot: "ショート", duration_minutes: 30 },
        { service_id: CUT, display_order: 2, name_snapshot: "カット", duration_minutes: 60 },
      ]);
  });

  it("shortens a reservation: the surplus locks go and a released history is kept", async () => {
    seedReservation();

    const result = await commit([SHORT]);

    expect(result).toMatchObject({
      change: { after: { treatmentMinutes: 30, occupancyMinutes: 35, endAt: "2026-12-21T01:35:00.000Z" } },
      effects: { locks: { kind: "rewritten" } },
    });
    expect(reservationRow()).toMatchObject({ duration_minutes: 35, end_at: "2026-12-21T01:35:00.000Z", version: 4 });
    expect(rows("SELECT COUNT(*) AS count, MAX(slot_at) AS last FROM slot_locks WHERE owner_id = ?", RESERVATION))
      .toEqual([{ count: 7, last: "2026-12-21T01:30:00.000Z" }]);
    expect(count("SELECT 1 FROM customer_time_locks WHERE owner_id = ?", RESERVATION)).toBe(7);
    expect(count("SELECT 1 FROM slot_lock_history WHERE action = 'released' AND reason = 'admin_menu_change'")).toBe(13);
  });

  it("leaves every lock and the length alone when the reservation length does not change", async () => {
    seedReservation();
    const locksBefore = rows("SELECT * FROM slot_locks WHERE owner_id = ? ORDER BY id", RESERVATION);
    const customerLocksBefore = rows("SELECT * FROM customer_time_locks WHERE owner_id = ? ORDER BY id", RESERVATION);
    const before = reservationRow();

    const result = await commit([TRIM]);

    expect(result).toMatchObject({
      change: { before: { occupancyMinutes: 65 }, after: { occupancyMinutes: 65, endAt: OLD_END } },
      effects: { locks: { kind: "unchanged" } },
    });
    const after = reservationRow();
    expect(after).toMatchObject({ service_id: TRIM, google_sync_state: "pending", version: 4, updated_by: OWNER });
    expect(after).toMatchObject({ duration_minutes: before.duration_minutes, end_at: before.end_at });
    expect(rows("SELECT * FROM slot_locks WHERE owner_id = ? ORDER BY id", RESERVATION)).toEqual(locksBefore);
    expect(rows("SELECT * FROM customer_time_locks WHERE owner_id = ? ORDER BY id", RESERVATION)).toEqual(customerLocksBefore);
    expect(count("SELECT 1 FROM slot_lock_history")).toBe(0);
    expect(rows("SELECT service_id, name_snapshot, duration_minutes FROM reservation_services WHERE reservation_id = ?", RESERVATION))
      .toEqual([{ service_id: TRIM, name_snapshot: "トリム", duration_minutes: 60 }]);
    expect(count("SELECT 1 FROM calendar_sync_jobs")).toBe(1);
    expect(count("SELECT 1 FROM audit_logs WHERE action = 'admin_reservation_menu_changed'")).toBe(1);
    expect(count("SELECT 1 FROM notification_jobs")).toBe(0);
  });

  describe("a pending approval", () => {
    it("keeps pending status and its deadline on the reservation and on every new lock", async () => {
      const deadline = "2026-12-06T06:00:00.000Z";
      seedReservation({ status: "pending_approval", pendingExpiresAt: deadline });

      await commit([COLOR]);

      expect(reservationRow()).toMatchObject({ status: "pending_approval", pending_expires_at: deadline, duration_minutes: 95, version: 4 });
      for (const table of ["slot_locks", "customer_time_locks"]) {
        expect(rows(`SELECT COUNT(*) AS count, COUNT(expires_at) AS deadlines FROM ${table} WHERE owner_id = ?`, RESERVATION))
          .toEqual([{ count: 19, deadlines: 19 }]);
        expect(rows(`SELECT lock_status, expires_at FROM ${table} WHERE owner_id = ?`, RESERVATION))
          .toEqual(Array.from({ length: 19 }, () => ({ lock_status: "pending", expires_at: deadline })));
      }
    });

    it("still saves after the deadline has passed but before the expiry job ran, leaving the deadline as read", async () => {
      const deadline = "2026-12-05T23:00:00.000Z"; // before the fixed "now" of 2026-12-06T00:00Z
      seedReservation({ status: "pending_approval", pendingExpiresAt: deadline });

      const result = await commit([COLOR]);

      expect(result).toMatchObject({ reservation: { status: "pending_approval", version: 4 } });
      expect(reservationRow()).toMatchObject({ status: "pending_approval", pending_expires_at: deadline, service_id: COLOR, duration_minutes: 95 });
      for (const table of ["slot_locks", "customer_time_locks"]) {
        expect(rows(`SELECT COUNT(*) AS count, COUNT(expires_at) AS deadlines FROM ${table} WHERE owner_id = ?`, RESERVATION))
          .toEqual([{ count: 19, deadlines: 19 }]);
        expect(rows(`SELECT lock_status, expires_at FROM ${table} WHERE owner_id = ?`, RESERVATION))
          .toEqual(Array.from({ length: 19 }, () => ({ lock_status: "pending", expires_at: deadline })));
      }
    });
  });

  it("saves the largest change (12 menus, 235 minutes, 48 slots) in one batch of at most 167 statements with under 100 binds each", async () => {
    seedReservation();
    const body = await confirm(MAX_SERVICES);
    const batches: D1PreparedStatement[][] = [];
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      batches.push([...statements]);
      return batch(statements);
    });

    const response = await post("commit", body);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      change: { after: { treatmentMinutes: 235, occupancyMinutes: 240, endAt: "2026-12-21T05:00:00.000Z" } },
    });
    expect(reservationRow()).toMatchObject({ duration_minutes: 240, end_at: "2026-12-21T05:00:00.000Z", version: 4 });
    expect(count("SELECT 1 FROM slot_locks WHERE owner_id = ?", RESERVATION)).toBe(48);
    expect(count("SELECT 1 FROM customer_time_locks WHERE owner_id = ?", RESERVATION)).toBe(48);
    expect(rows("SELECT display_order FROM reservation_services WHERE reservation_id = ? ORDER BY display_order", RESERVATION))
      .toEqual(Array.from({ length: 12 }, (_, index) => ({ display_order: index })));

    // The save is one batch: a split would leave part of it committed if a later statement failed.
    const saves = batches.filter((statements) =>
      statements.some((statement) => /UPDATE reservations\b/.test((statement as unknown as { sql: string }).sql)));
    expect(saves).toHaveLength(1);
    // Three statements per slot alone are 144, so a smaller number means the test is not looking at the save.
    expect(saves[0].length).toBeGreaterThan(144);
    for (const statements of batches) {
      expect(statements.length).toBeLessThanOrEqual(167);
      for (const statement of statements) {
        // The test D1 statement keeps its bound values; the real D1 limit is 100 per statement.
        expect((statement as unknown as { values: unknown[] }).values.length).toBeLessThan(100);
      }
    }
  });

  const domainState = () => Object.fromEntries([
    "reservations", "reservation_services", "slot_locks", "customer_time_locks", "slot_lock_history",
    "audit_logs", "notification_jobs", "calendar_sync_jobs",
  ].map((table) => [table, db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));

  const operations = () => db.sqlite.prepare("SELECT * FROM reservation_menu_change_operations ORDER BY rowid").all();

  // Holds the save between the checks and the batch: the one place a change can still slip in (research D13).
  const holdNextBatch = () => {
    const batch = db.batch.bind(db);
    const held = pause();
    let waited = false;
    // The read batches of the checks pass; the save's batch is the one with the audit mark (it follows the claim).
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      const writes = statements.some((statement) => (statement as unknown as { sql: string }).sql.includes("INSERT INTO audit_logs"));
      if (writes && !waited) { waited = true; await held.wait(); }
      return batch(statements);
    });
    return held;
  };

  const expectRefusal = async (response: Response, status: number, body: Record<string, unknown>) => {
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ ok: false, ...body });
  };

  // A batch the save lost rolls back everything it wrote, and the claim made before it stays exactly as it was.
  const expectClaimUntouched = (claimed: ReturnType<typeof operations> | undefined) => {
    expect(claimed).toEqual([expect.objectContaining({ status: "started", reservation_id: RESERVATION })]);
    expect(operations()).toEqual(claimed);
  };

  const setActive = (serviceId: string, active: 0 | 1) =>
    db.sqlite.prepare("UPDATE services SET active = ? WHERE id = ?").run(active, serviceId);

  // The change goes in while the commit waits for its batch; the commit then runs on the state it checked before.
  const commitWhileHeld = async (serviceIds: string[], interfere: () => void) => {
    const body = await confirm(serviceIds);
    const held = holdNextBatch();
    const pending = post("commit", body);
    await held.entered;
    try { interfere(); } finally { held.release(); }
    return pending;
  };

  describe("refusals at commit (T034)", () => {
    it("answers version_conflict with the current version when the reservation moved on after the preview", async () => {
      seedReservation();
      const body = await confirm([COLOR]);
      db.sqlite.prepare("UPDATE reservations SET version = 4 WHERE id = ?").run(RESERVATION);
      const before = domainState();

      await expectRefusal(await post("commit", body), 409, { reason: "version_conflict", version: 4, status: "confirmed" });

      expect(domainState()).toEqual(before);
      expect(count("SELECT 1 FROM reservation_menu_change_operations")).toBe(0);
    });

    it("answers no_change at the commit for the menus the reservation already has, and writes nothing", async () => {
      seedReservation();
      const previewFingerprint = "a".repeat(64);
      const body = {
        contractVersion: CONTRACT, expectedVersion: 3, serviceIds: [CUT], previewFingerprint,
        idempotencyKey: makeKey(previewFingerprint),
      };
      const before = domainState();

      await expectRefusal(await post("commit", body), 409, { reason: "no_change" });

      expect(domainState()).toEqual(before);
      expect(count("SELECT 1 FROM reservation_menu_change_operations")).toBe(0);
    });

    it("answers preview_stale when a chosen menu changed length after the preview", async () => {
      seedReservation();
      const body = await confirm([COLOR]);
      db.sqlite.prepare("UPDATE services SET duration_minutes = 120 WHERE id = ?").run(COLOR);
      const before = domainState();

      await expectRefusal(await post("commit", body), 409, { reason: "preview_stale" });

      expect(domainState()).toEqual(before);
      expect(count("SELECT 1 FROM reservation_menu_change_operations")).toBe(0);
    });

    it("answers service_not_available before the fingerprint when a menu to be added was turned off after the preview", async () => {
      seedReservation();
      const body = await confirm([COLOR]);
      setActive(COLOR, 0);
      const before = domainState();

      await expectRefusal(await post("commit", body), 400, { reason: "service_not_available" });

      expect(domainState()).toEqual(before);
      expect(count("SELECT 1 FROM reservation_menu_change_operations")).toBe(0);
    });

    it("answers preview_stale when a menu the reservation already has and keeps was turned off after the preview", async () => {
      seedReservation();
      const body = await confirm([CUT, SHORT]);
      setActive(CUT, 0);
      const before = domainState();

      await expectRefusal(await post("commit", body), 409, { reason: "preview_stale" });

      expect(domainState()).toEqual(before);
      expect(count("SELECT 1 FROM reservation_menu_change_operations")).toBe(0);
    });

    it.each([
      ["a menu to be added", [COLOR], COLOR],
      ["a menu the reservation already has and keeps", [CUT, SHORT], CUT],
    ] as const)("rolls the whole batch back with service_not_available when %s is turned off between the checks and the batch", async (_label, serviceIds, turnedOff) => {
      seedReservation();
      let before: ReturnType<typeof domainState> | undefined;
      let claimed: ReturnType<typeof operations> | undefined;

      const response = await commitWhileHeld([...serviceIds], () => {
        setActive(turnedOff, 0);
        before = domainState();
        claimed = operations();
      });

      await expectRefusal(response, 400, { reason: "service_not_available" });
      expect(domainState()).toEqual(before);
      expectClaimUntouched(claimed);
      expect(reservationRow()).toMatchObject({ service_id: CUT, duration_minutes: 65, version: 3 });
    });

    it("saves a change that keeps a menu already turned off and adds one more", async () => {
      seedReservation();
      setActive(CUT, 0);

      const result = await commit([CUT, SHORT]);

      expect(result).toMatchObject({ change: { after: { occupancyMinutes: 95 } } });
      expect(reservationRow()).toMatchObject({ service_id: CUT, duration_minutes: 95, version: 4 });
      expect(rows("SELECT service_id, display_order FROM reservation_services WHERE reservation_id = ? ORDER BY display_order", RESERVATION))
        .toEqual([{ service_id: CUT, display_order: 0 }, { service_id: SHORT, display_order: 1 }]);
    });

    it.each([
      ["slot_unavailable", "slot_locks", `INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
        VALUES ('taken-slot', 'kyoto', '${RESOURCE}', '2026-12-21T02:10:00.000Z', 'reservation', 'other-reservation', 'confirmed')`],
      ["customer_time_conflict", "customer_time_locks", `INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status, phone_hash)
        VALUES ('taken-customer-slot', '${CUSTOMER}', '2026-12-21T02:10:00.000Z', 'reservation', 'other-reservation', 'confirmed', 'menu-commit-phone')`],
    ])("rolls the whole batch back with %s when another booking takes a new slot between the checks and the batch", async (reason, _table, insert) => {
      seedReservation();
      let before: ReturnType<typeof domainState> | undefined;
      let claimed: ReturnType<typeof operations> | undefined;

      const response = await commitWhileHeld([COLOR], () => {
        seedOtherReservation("2026-12-21T02:10:00.000Z");
        db.sqlite.exec(insert);
        before = domainState();
        claimed = operations();
      });

      await expectRefusal(response, 409, { reason });
      expect(domainState()).toEqual(before);
      expectClaimUntouched(claimed);
      expect(reservationRow()).toMatchObject({ service_id: CUT, duration_minutes: 65, version: 3 });
    });

    it("keeps the original time when a same-length menu change falls outside current hours", async () => {
      seedReservation();
      db.sqlite.exec("UPDATE store_business_hours SET active = 0 WHERE weekday = 1");
      expect(await commit([TRIM])).toMatchObject({ effects: { locks: { kind: "unchanged" } } });
      expect(reservationRow()).toMatchObject({ service_id: TRIM, end_at: OLD_END, version: 4 });
    });

    it("refuses a longer menu when shorter hours exclude cleanup between the checks and the batch", async () => {
      seedReservation();
      const before = domainState();
      const response = await commitWhileHeld([COLOR], () => {
        db.sqlite.exec("UPDATE store_business_hours SET closes_at = '11:30' WHERE weekday = 1");
      });

      await expectRefusal(response, 409, { reason: "operation_not_applied" });
      expect(operations()).toEqual([expect.objectContaining({ status: "not_applied", applied_version: null })]);
      expect(domainState()).toEqual(before);
    });

    it("rolls the whole batch back with store_closed when a closure covers the new end between the checks and the batch", async () => {
      seedReservation();
      let before: ReturnType<typeof domainState> | undefined;
      let claimed: ReturnType<typeof operations> | undefined;

      // After the old end (02:05Z), so the closure insert itself is allowed while the reservation exists.
      const response = await commitWhileHeld([COLOR], () => {
        db.sqlite.exec(`
          INSERT INTO store_closures (id, store_id, starts_at, ends_at, source)
          VALUES ('menu-commit-closure', 'kyoto', '2026-12-21T02:20:00.000Z', '2026-12-21T03:00:00.000Z', 'admin')
        `);
        before = domainState();
        claimed = operations();
      });

      await expectRefusal(response, 400, { reason: "store_closed" });
      expect(domainState()).toEqual(before);
      expectClaimUntouched(claimed);
      expect(reservationRow()).toMatchObject({ service_id: CUT, duration_minutes: 65, version: 3 });
    });

    describe("an external block", () => {
      const insertBlock = (startAt: string, endAt: string) => db.sqlite.prepare(`
        INSERT INTO external_blocks (id, store_id, resource_id, source, status, start_at, end_at, title_snapshot)
        VALUES ('menu-commit-block', 'kyoto', ?, 'admin_block', 'active', ?, ?, 'Private appointment')
      `).run(RESOURCE, startAt, endAt);

      it("does not stop a change that keeps the reservation length, even when the block overlaps the reservation", async () => {
        seedReservation();
        insertBlock("2026-12-21T01:30:00.000Z", "2026-12-21T01:50:00.000Z");

        const result = await commit([TRIM]);

        expect(result).toMatchObject({ effects: { locks: { kind: "unchanged" } } });
        expect(reservationRow()).toMatchObject({ service_id: TRIM, duration_minutes: 65, version: 4 });
      });

      it("refuses a change that lengthens the reservation into the block, at the preview and at the commit", async () => {
        seedReservation();
        const confirmed = await confirm([COLOR]);
        insertBlock("2026-12-21T02:10:00.000Z", "2026-12-21T02:20:00.000Z");
        const before = domainState();

        await expectRefusal(
          await post("preview", { contractVersion: CONTRACT, expectedVersion: 3, serviceIds: [COLOR] }),
          409, { reason: "slot_unavailable" },
        );
        await expectRefusal(await post("commit", confirmed), 409, { reason: "slot_unavailable" });

        expect(domainState()).toEqual(before);
        expect(count("SELECT 1 FROM reservation_menu_change_operations")).toBe(0);
      });
    });
  });

  describe("what the rest of the system shows after a change (T047)", () => {
    const GOOGLE_ENV = { GOOGLE_SERVICE_ACCOUNT_EMAIL: "calendar-sync@example.iam.gserviceaccount.com", GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "unused" };

    // Runs the current sync on the queued job and returns the event it would write to Google.
    const syncedEvent = async () => {
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        (init?.method ?? "GET") === "GET"
          ? Response.json({ items: [] })
          : Response.json({ id: "google_event_menu", etag: "etag", updated: "2026-12-06T00:00:00.000Z" })) as unknown as typeof fetch;
      const outcome = await processDueCalendarSyncJobs({
        db: db as unknown as D1Database, env: GOOGLE_ENV, fetcher,
        accessTokenProvider: async () => "google_access_token", now: () => Date.parse("2026-12-06T00:10:00.000Z"),
      });
      expect(outcome).toEqual({ processed: 1, succeeded: 1, failed: 0 });
      const write = vi.mocked(fetcher).mock.calls.find(([, init]) => (init?.method ?? "GET") !== "GET");
      return await new Response(write?.[1]?.body).json() as { summary: string; end: { dateTime: string } };
    };

    const adminGet = (path: string) => createApp().request(
      path,
      { headers: { "Cf-Access-Jwt-Assertion": ownerToken } },
      { DB: db, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, ENVIRONMENT: "staging" },
    );

    it("builds the Google title from the new menus in order and the end from the new end time", async () => {
      seedReservation();

      await commit([COLOR, SHORT]);

      const event = await syncedEvent();
      expect(event.summary).toMatch(/^新規予約 \| カラー \/ ショート \| /);
      expect(event.summary).not.toContain("カット");
      expect(event.end.dateTime).toBe("2026-12-21T03:05:00.000Z");
    });

    it("gives a reservation made before the menu list existed a list, and a real title, after a change", async () => {
      seedReservation();
      db.sqlite.prepare("DELETE FROM reservation_services WHERE reservation_id = ?").run(RESERVATION);

      await commit([COLOR]);

      expect(rows("SELECT service_id, display_order, name_snapshot, duration_minutes FROM reservation_services WHERE reservation_id = ?", RESERVATION))
        .toEqual([{ service_id: COLOR, display_order: 0, name_snapshot: "カラー", duration_minutes: 90 }]);
      expect((await syncedEvent()).summary).toMatch(/^新規予約 \| カラー \| /);
    });

    it("returns the new menus from the reservation detail API", async () => {
      seedReservation();
      await commit([COLOR, SHORT]);

      const response = await adminGet(`/api/admin/reservations/${RESERVATION}`);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        reservation: { id: RESERVATION, serviceIds: [COLOR, SHORT], serviceName: "カラー / ショート", endAt: "2026-12-21T03:05:00.000Z" },
      });
    });

    it("returns the new menus in the customer's visit list (karte)", async () => {
      seedReservation();
      db.sqlite.prepare(`
        INSERT INTO customer_visits (id, customer_id, reservation_id, store_id, visited_at, visit_source, status, recorded_by)
        VALUES ('menu-commit-visit', ?, ?, 'kyoto', '2026-12-21', 'reservation_completed', 'valid', ?)
      `).run(CUSTOMER, RESERVATION, OWNER);
      await commit([COLOR, SHORT]);

      const response = await adminGet(`/api/admin/customers/${CUSTOMER}/visits`);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        visits: [{ id: "menu-commit-visit", serviceName: "カラー / ショート", serviceNameSource: "snapshot" }],
      });
    });

    it("returns the new menus, length and end in the customer's own reservation list", async () => {
      seedReservation();
      await commit([COLOR, SHORT]);
      vi.spyOn(lineApi, "verifyLineIdToken").mockResolvedValue({
        ok: true, payload: { sub: "menu-commit-line-user", aud: "menu-commit-channel", exp: 9_999_999_999, iat: 1, nonce: "n" },
      } as never);
      vi.spyOn(lineApi, "verifyLineAccessTokenUser").mockResolvedValue({ ok: true } as never);
      vi.spyOn(lineApi, "verifyLineFriendship").mockResolvedValue({ ok: true, friendFlag: true } as never);

      const response = await createApp().request(
        new Request("https://reservation.test/api/public/my-reservations", {
          headers: {
            "Sec-Fetch-Site": "same-origin", "CF-Connecting-IP": "203.0.113.10",
            "X-LINE-IdToken": "id", "X-LINE-AccessToken": "access", "X-LINE-Nonce": "n",
          },
        }),
        {},
        { DB: db as unknown as D1Database, LINE_CHANNEL_ID: "menu-commit-channel" },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        reservations: [{
          id: RESERVATION, serviceName: "カラー / ショート", durationMinutes: 125, endAt: "2026-12-21T03:05:00.000Z",
        }],
      });
    });
  });
});
