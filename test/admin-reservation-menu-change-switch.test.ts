import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { isReservationMenuChangeEnabled } from "../src/runtime-config";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
} from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// The menu change (specs/011) is decided by ENVIRONMENT alone, with no variable to
// forget: production (since PR-C, FR-018), staging and local turn it on. Any other
// value answers feature_disabled and writes nothing (SC-006).

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "admin-menu-change-switch-aud";
const OWNER_EMAIL = "owner@example.com";
const OWNER_SUBJECT = "access_sub_owner_menu_change";
const CONTRACT_VERSION = "reservation-menu-change-v1";
const RESERVATION_ID = "menu-switch-reservation";
const CUSTOMER_ID = "menu-switch-customer";
const SERVICE_IDS = ["service_kyoto_default_60"];
const FINGERPRINT = "a".repeat(64);
const idempotencyKey = (fingerprint: string) =>
  `menu-v1:11111111-2222-4333-8444-555555555555:${createHash("sha256").update(fingerprint).digest("hex")}`;
const NEW_KEY = idempotencyKey(FINGERPRINT);
const signingKey = createAccessSigningKey("menu-switch-key");

const expectFailure = async (response: Response, status: number, reason: string) => {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toEqual({ ok: false, reason });
};

describe("isReservationMenuChangeEnabled", () => {
  it.each([
    ["staging", true],
    ["local", true],
    ["production", true],
    [undefined, false],
    ["Staging", false],
    ["prod", false],
    ["", false],
  ])("ENVIRONMENT=%s answers %s", (environment, expected) => {
    expect(isReservationMenuChangeEnabled({ ENVIRONMENT: environment as never })).toBe(expected);
  });
});

describe("menu change switch on the admin API", () => {
  let db: SqliteD1Database;
  let ownerToken: string;

  beforeEach(() => {
    db = createMigratedSqliteD1();
    insertAdminUser(db, { id: "admin_owner_menu_change", email: OWNER_EMAIL, accessSubject: OWNER_SUBJECT });
    ownerToken = createAccessJwtFixture({
      issuer: TEAM_DOMAIN,
      audience: ACCESS_AUD,
      keyId: "menu-switch-key",
      signingKey,
      claims: { email: OWNER_EMAIL, sub: OWNER_SUBJECT },
    }).token;
    vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, signingKey.jwk));

    db.sqlite.prepare(`
      INSERT INTO customers (id, display_name, phone_normalized, phone_hash, block_status)
      VALUES (?, 'Menu Switch Customer', '0750000002', 'menu-switch-phone-hash', 'active')
    `).run(CUSTOMER_ID);
    db.sqlite.prepare(`
      INSERT INTO reservations (
        id, store_id, service_id, customer_id, resource_id, source,
        status, start_at, end_at, duration_minutes, created_by, updated_by, idempotency_key, version
      ) VALUES (?, 'kyoto', 'service_kyoto_default_60', ?, 'resource_kyoto_calendar', 'admin',
        'confirmed', '2099-06-01T01:00:00.000Z', '2099-06-01T02:00:00.000Z', 60, 'fixture', 'fixture', 'menu-switch-fixture', 3)
    `).run(RESERVATION_ID, CUSTOMER_ID);
  });

  afterEach(() => {
    db.sqlite.close();
    vi.unstubAllGlobals();
  });

  const request = (path: string, init: RequestInit, environment: string | undefined, token: string | null = ownerToken) =>
    createApp().request(
      path,
      { ...init, headers: { "Content-Type": "application/json", ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}) } },
      { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, DB: db, ENVIRONMENT: environment },
    );

  const previewBody = { contractVersion: CONTRACT_VERSION, expectedVersion: 3, serviceIds: SERVICE_IDS };
  const commitBody = { ...previewBody, idempotencyKey: NEW_KEY, previewFingerprint: FINGERPRINT };

  const postPreview = (environment: string | undefined, body: unknown = previewBody, token: string | null = ownerToken) =>
    request(
      `/api/admin/reservations/${RESERVATION_ID}/menu-change/preview`,
      { method: "POST", body: JSON.stringify(body) },
      environment,
      token,
    );

  const postCommit = (environment: string | undefined, body: unknown = commitBody, query = "") =>
    request(
      `/api/admin/reservations/${RESERVATION_ID}/menu-change/commit${query}`,
      { method: "POST", body: JSON.stringify(body) },
      environment,
    );

  // Capture full rows so a refused change cannot alter fields without changing counts.
  const domainState = () => Object.fromEntries([
    ["reservations", "rowid"], ["reservation_services", "reservation_id, display_order"], ["slot_locks", "rowid"],
    ["customer_time_locks", "rowid"], ["slot_lock_history", "rowid"], ["audit_logs", "rowid"],
    ["calendar_sync_jobs", "rowid"], ["notification_jobs", "rowid"], ["idempotency_keys", "rowid"],
    ["reservation_menu_change_operations", "rowid"],
  ].map(([table, order]) => [table, db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()]));

  describe("GET /api/admin/me", () => {
    it.each([
      ["staging", true],
      ["production", true],
      [undefined, false],
      ["prod", false],
    ])("ENVIRONMENT=%s answers menuChange %s", async (environment, expected) => {
      const response = await request("/api/admin/me", { method: "GET" }, environment);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, menuChange: expected });
    });

    it("answers menuChange true in local development", async () => {
      const response = await request("/api/admin/me", { method: "GET" }, "local", null);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, menuChange: true });
    });
  });

  describe("when the switch is off", () => {
    it("preview answers feature_disabled after authorization and writes nothing", async () => {
      const before = domainState();
      await expectFailure(await postPreview(undefined), 404, "feature_disabled");
      expect(domainState()).toEqual(before);
    });

    it("preview with an unknown ENVIRONMENT value is closed too", async () => {
      const before = domainState();
      await expectFailure(await postPreview("prod"), 404, "feature_disabled");
      expect(domainState()).toEqual(before);
    });

    it("preview without a login is refused before the switch is read", async () => {
      const response = await postPreview(undefined, previewBody, null);
      expect([401, 403]).toContain(response.status);
      expect(await response.json()).not.toMatchObject({ reason: "feature_disabled" });
    });

    it("commit with a new key answers feature_disabled and writes nothing", async () => {
      const before = domainState();
      await expectFailure(await postCommit(undefined), 404, "feature_disabled");
      expect(domainState()).toEqual(before);
      expect(before).toMatchObject({ reservation_menu_change_operations: [], audit_logs: [], reservations: [{ version: 3 }] });
    });

    it("commit with ?mode=check and no row answers feature_disabled and writes no row", async () => {
      const before = domainState();
      await expectFailure(await postCommit(undefined, commitBody, "?mode=check"), 404, "feature_disabled");
      expect(domainState()).toEqual(before);
    });

    it("commit with a malformed body is refused for its shape, not hidden behind the switch", async () => {
      const before = domainState();
      await expectFailure(await postCommit(undefined, { ...commitBody, endAt: "2099-06-01T03:00:00.000Z" }), 400, "invalid_request");
      expect(domainState()).toEqual(before);
    });
  });

  // Rows written before the switch went off still answer by their own state (contracts §1, data-model §6).
  describe("when the switch is off and a row exists for the same key", () => {
    // sha256 of the commit's request (contract, reservation, expectedVersion 3, menus, fingerprint), written out as a literal.
    const REQUEST_HASH = "010c7ec37b880f2a385e0eea8e8ed71f335a4b633b2ebc57bd1876e2192b8e2c";
    const OTHER_HASH = "0bad8a3fbb19d03de87510694ba4b3aa5a9a221ce4b714614f9d134736797ba5";
    const MENU = { serviceId: "service_kyoto_default_60", name: "Default 60", durationMinutes: 60 };
    const SNAPSHOT = {
      services: [MENU],
      treatmentMinutes: 60,
      occupancyMinutes: 60,
      startAt: "2099-06-01T01:00:00.000Z",
      endAt: "2099-06-01T02:00:00.000Z",
    };
    const EFFECTS = {
      notification: { kind: "none", reason: "menu_change_not_notified" },
      calendar: { kind: "enqueue_upsert", jobId: "menu-switch-job" },
      locks: { kind: "unchanged" },
    };

    const insertOperation = (status: "started" | "succeeded" | "not_applied", requestHash = REQUEST_HASH) => {
      const done = status === "succeeded";
      db.sqlite.prepare(`
        INSERT INTO reservation_menu_change_operations (
          operation_id, reservation_id, actor_id, idempotency_key, request_hash, status, created_at, updated_at,
          before_version, applied_version, before_snapshot_json, after_snapshot_json, effects_json
        ) VALUES ('menu-switch-operation', ?, 'admin_owner_menu_change', ?, ?, ?, '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z',
          ?, ?, ?, ?, ?)
      `).run(
        RESERVATION_ID, NEW_KEY, requestHash, status,
        done ? 3 : null, done ? 4 : null,
        done ? JSON.stringify(SNAPSHOT) : null, done ? JSON.stringify(SNAPSHOT) : null, done ? JSON.stringify(EFFECTS) : null,
      );
      // The reservation sits at the version the succeeded operation applied.
      if (done) db.sqlite.prepare("UPDATE reservations SET version = 4 WHERE id = ?").run(RESERVATION_ID);
    };

    const operationStatus = () =>
      (db.sqlite.prepare("SELECT status FROM reservation_menu_change_operations WHERE idempotency_key = ?").get(NEW_KEY) as
        { status: string } | undefined)?.status;

    it.each(["", "?mode=check"])("a succeeded row is replayed (%s)", async (query) => {
      insertOperation("succeeded");
      const before = domainState();
      const response = await postCommit(undefined, commitBody, query);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        replayed: true,
        operationId: "menu-switch-operation",
        change: { beforeVersion: 3, appliedVersion: 4, before: SNAPSHOT, after: SNAPSHOT },
        reservation: { id: RESERVATION_ID, version: 4, serviceIds: SERVICE_IDS },
        effects: { notification: EFFECTS.notification, locks: EFFECTS.locks },
      });
      expect(domainState()).toEqual(before);
    });

    it.each(["", "?mode=check"])("a started row answers idempotency_in_progress and stays started (%s)", async (query) => {
      insertOperation("started");
      const before = domainState();
      await expectFailure(await postCommit(undefined, commitBody, query), 409, "idempotency_in_progress");
      expect(operationStatus()).toBe("started");
      expect(domainState()).toEqual(before);
    });

    it.each(["", "?mode=check"])("a not_applied row answers feature_disabled (%s)", async (query) => {
      insertOperation("not_applied");
      const before = domainState();
      await expectFailure(await postCommit(undefined, commitBody, query), 404, "feature_disabled");
      expect(operationStatus()).toBe("not_applied");
      expect(domainState()).toEqual(before);
    });

    it.each(["", "?mode=check"])("a row with another request hash answers idempotency_conflict (%s)", async (query) => {
      insertOperation("succeeded", OTHER_HASH);
      const before = domainState();
      await expectFailure(await postCommit(undefined, commitBody, query), 409, "idempotency_conflict");
      expect(domainState()).toEqual(before);
    });
  });

  describe("in staging", () => {
    it("is not closed by the switch", async () => {
      await expectFailure(await postPreview("staging"), 409, "no_change");
    });
  });

  describe("in production", () => {
    it("previews and saves a menu change", async () => {
      const serviceId = "service_kyoto_menu_switch_55";
      // Keep the original slot length after the five-minute cleanup.
      db.sqlite.prepare(
        "INSERT INTO services (id, store_id, name, duration_minutes) VALUES (?, 'kyoto', 'Menu Switch 55', 55)"
      ).run(serviceId);
      const body = { ...previewBody, serviceIds: [serviceId] };
      const preview = await postPreview("production", body);
      const result = await preview.json() as { previewFingerprint: string };
      expect(preview.status, JSON.stringify(result)).toBe(200);
      expect(result).toMatchObject({ ok: true, after: { services: [{ serviceId }] } });

      const response = await postCommit("production", {
        ...body,
        previewFingerprint: result.previewFingerprint,
        idempotencyKey: idempotencyKey(result.previewFingerprint),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ok: true, replayed: false });
      expect(domainState()).toMatchObject({ reservations: [{ version: 4 }], reservation_services: [{ service_id: serviceId }] });
    });
  });
});
