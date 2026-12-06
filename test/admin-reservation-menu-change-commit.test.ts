import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
} from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Commit of the menu change (specs/011, T018): what a successful save writes, and
// that nothing else changes. Refusals are T034, replay and recovery are T038.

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

  it("applies a confirmed 60 to 90 minute change and writes only what the data model lists", async () => {
    seedReservation();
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

    expect(rows("SELECT COUNT(*) AS count, MIN(slot_at) AS first, MAX(slot_at) AS last, MIN(lock_status) AS status FROM slot_locks WHERE owner_id = ?", RESERVATION))
      .toEqual([{ count: 19, first: START, last: "2026-12-21T02:30:00.000Z", status: "confirmed" }]);
    expect(rows("SELECT COUNT(*) AS count, MIN(slot_at) AS first, MAX(slot_at) AS last, MIN(phone_hash) AS hash FROM customer_time_locks WHERE owner_id = ?", RESERVATION))
      .toEqual([{ count: 19, first: START, last: "2026-12-21T02:30:00.000Z", hash: "menu-commit-phone" }]);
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
      expect(rows("SELECT COUNT(*) AS count, MIN(lock_status) AS status, MIN(expires_at) AS low, MAX(expires_at) AS high FROM slot_locks WHERE owner_id = ?", RESERVATION))
        .toEqual([{ count: 19, status: "pending", low: deadline, high: deadline }]);
      expect(rows("SELECT COUNT(*) AS count, MIN(lock_status) AS status, MIN(expires_at) AS low, MAX(expires_at) AS high FROM customer_time_locks WHERE owner_id = ?", RESERVATION))
        .toEqual([{ count: 19, status: "pending", low: deadline, high: deadline }]);
    });

    it("still saves after the deadline has passed but before the expiry job ran, leaving the deadline as read", async () => {
      const deadline = "2026-12-05T23:00:00.000Z"; // before the fixed "now" of 2026-12-06T00:00Z
      seedReservation({ status: "pending_approval", pendingExpiresAt: deadline });

      const result = await commit([COLOR]);

      expect(result).toMatchObject({ reservation: { status: "pending_approval", version: 4 } });
      expect(reservationRow()).toMatchObject({ status: "pending_approval", pending_expires_at: deadline, service_id: COLOR, duration_minutes: 95 });
      expect(rows("SELECT MIN(lock_status) AS status, MIN(expires_at) AS low, MAX(expires_at) AS high FROM slot_locks WHERE owner_id = ?", RESERVATION))
        .toEqual([{ status: "pending", low: deadline, high: deadline }]);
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

    expect(batches.length).toBeGreaterThan(0);
    // Three statements per slot alone are 144, so a smaller number means the test is not looking at the save.
    expect(Math.max(...batches.map((statements) => statements.length))).toBeGreaterThan(144);
    for (const statements of batches) {
      expect(statements.length).toBeLessThanOrEqual(167);
      for (const statement of statements) {
        // The test D1 statement keeps its bound values; the real D1 limit is 100 per statement.
        expect((statement as unknown as { values: unknown[] }).values.length).toBeLessThan(100);
      }
    }
  });
});
