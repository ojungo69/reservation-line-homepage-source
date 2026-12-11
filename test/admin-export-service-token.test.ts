import { afterEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessJwtFixture, createAccessJwksFetchMock } from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Regression tests pinning the Service Token contract for the admin API
// (owner decision 2026-12-11). Cloudflare Access Service Token JWTs are
// accepted only when the environment's flags for the caller's scope are "true":
//   - production, every admin route: PRODUCTION_SERVICE_TOKEN_AUTH === "true"
//   - staging, machine endpoints (export.csv, drift sweep):
//       STAGING_SERVICE_TOKEN_AUTH === "true" (legacy contract)
//   - staging, every other admin route via the shared chokepoints (e.g. /search):
//       STAGING_SERVICE_TOKEN_AUTH === "true" AND
//       STAGING_SERVICE_TOKEN_ADMIN_API_AUTH === "true"
// Neither environment's flags enable the other, and without its flag production
// rejects the Service Token path regardless of admin_users state.

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "admin-access-aud";
const SERVICE_TOKEN_CLIENT_ID = "smoke-runner.access";
const SERVICE_TOKEN_EMAIL = `service-token+${SERVICE_TOKEN_CLIENT_ID}@internal.invalid`;
const KEY_ID = "test-access-key-1";

const serviceTokenJwtFixture = () =>
  createAccessJwtFixture({
    issuer: TEAM_DOMAIN,
    audience: ACCESS_AUD,
    keyId: KEY_ID,
    claims: { email: "", sub: "", common_name: SERVICE_TOKEN_CLIENT_ID }
  });

const insertServiceTokenAdmin = (
  db: SqliteD1Database,
  role: "system_admin" | "owner" | "staff" = "system_admin"
) => {
  db.sqlite
    .prepare(
      `INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token, updated_at)
       VALUES (?, ?, ?, ?, 1, 1, '2026-05-16T00:00:00.000Z')`
    )
    .run("admin_svc_smoke", SERVICE_TOKEN_EMAIL, SERVICE_TOKEN_CLIENT_ID, role);
};

const insertCustomer = (db: SqliteD1Database, id: string) => {
  db.sqlite
    .prepare(
      `INSERT INTO customers (id, display_name, display_name_kana, phone_normalized, phone_hash, block_status, updated_at)
       VALUES (?, ?, NULL, NULL, NULL, 'active', '2026-05-16T00:00:00.000Z')`
    )
    .run(id, `cust ${id}`);
};

const insertReservation = (
  db: SqliteD1Database,
  args: { id: string; customerId: string; startAt: string; endAt: string }
) => {
  db.sqlite
    .prepare(
      `INSERT INTO reservations (
         id, store_id, service_id, customer_id, resource_id, line_identity_id,
         source, status, start_at, end_at, duration_minutes, pending_expires_at,
         created_by, updated_by, idempotency_key, google_sync_state, version, updated_at
       ) VALUES (
         ?, 'kyoto', 'service_kyoto_default_60', ?, 'resource_kyoto_calendar', NULL,
         'phone_admin', 'confirmed', ?, ?, 60, NULL,
         'test', 'test', ?, 'not_required', 1, '2026-05-16T00:00:00.000Z'
       )`
    )
    .run(args.id, args.customerId, args.startAt, args.endAt, `idem_${args.id}`);
};

type EnvOverrides = {
  ENVIRONMENT?: string;
  STAGING_SERVICE_TOKEN_AUTH?: string;
  STAGING_SERVICE_TOKEN_ADMIN_API_AUTH?: string;
  PRODUCTION_SERVICE_TOKEN_AUTH?: string;
};

const baseEnv = (db: SqliteD1Database, overrides: EnvOverrides = {}): Record<string, unknown> => ({
  ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
  ACCESS_AUD,
  ENVIRONMENT: "staging",
  STAGING_SERVICE_TOKEN_AUTH: "true",
  STAGING_SERVICE_TOKEN_ADMIN_API_AUTH: undefined,
  PRODUCTION_SERVICE_TOKEN_AUTH: undefined,
  DB: db,
  ...overrides
});

const fetchWithServiceToken = (
  db: SqliteD1Database,
  url: string,
  token: string,
  envOverrides: EnvOverrides = {}
) => {
  const app = createApp();
  return app.request(
    url,
    { headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/csv" } },
    baseEnv(db, envOverrides)
  );
};

describe("GET /api/admin/reservations/export.csv (Service Token)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts a staging Service Token JWT when fully gated and returns CSV", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      insertCustomer(db, "cust_smoke_1");
      insertReservation(db, {
        id: "rsv_smoke_1",
        customerId: "cust_smoke_1",
        startAt: "2026-06-01T01:00:00.000Z",
        endAt: "2026-06-01T02:00:00.000Z"
      });
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/export.csv?from=2026-06-01&to=2026-06-30",
        fixture.token
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("text/csv");
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        new Uint8Array(await response.arrayBuffer())
      );
      const lines = text.replace(/^﻿/, "").split("\n").filter((l) => l.length > 0);
      expect(lines).toHaveLength(2);
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects the Service Token when STAGING_SERVICE_TOKEN_AUTH is not 'true'", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/export.csv?from=2026-06-01&to=2026-06-30",
        fixture.token,
        { STAGING_SERVICE_TOKEN_AUTH: "" }
      );
      expect(response.status).toBe(403);
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects the Service Token in production when PRODUCTION_SERVICE_TOKEN_AUTH is not set", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/export.csv?from=2026-06-01&to=2026-06-30",
        fixture.token,
        { ENVIRONMENT: "production" }
      );
      expect(response.status).toBe(403);
    } finally {
      db.sqlite.close();
    }
  });

  it("accepts a production Service Token JWT when PRODUCTION_SERVICE_TOKEN_AUTH is 'true' and returns CSV", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      insertCustomer(db, "cust_smoke_1");
      insertReservation(db, {
        id: "rsv_smoke_1",
        customerId: "cust_smoke_1",
        startAt: "2026-06-01T01:00:00.000Z",
        endAt: "2026-06-01T02:00:00.000Z"
      });
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/export.csv?from=2026-06-01&to=2026-06-30",
        fixture.token,
        { ENVIRONMENT: "production", STAGING_SERVICE_TOKEN_AUTH: "", PRODUCTION_SERVICE_TOKEN_AUTH: "true" }
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("text/csv");
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        new Uint8Array(await response.arrayBuffer())
      );
      const lines = text.replace(/^﻿/, "").split("\n").filter((l) => l.length > 0);
      expect(lines).toHaveLength(2);
    } finally {
      db.sqlite.close();
    }
  });

  it("denies a Service Token row with role 'staff' via the owner+ gate (403)", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db, "staff");
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/export.csv?from=2026-06-01&to=2026-06-30",
        fixture.token
      );
      expect(response.status).toBe(403);
    } finally {
      db.sqlite.close();
    }
  });
});

describe("GET /api/admin/reservations/search (Service Token)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts a fully-gated staging Service Token (200)", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/search?from=2026-06-01&to=2026-06-30",
        fixture.token,
        { STAGING_SERVICE_TOKEN_ADMIN_API_AUTH: "true" }
      );
      expect(response.status).toBe(200);
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects a staging Service Token with only STAGING_SERVICE_TOKEN_AUTH (403, legacy contract)", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/search?from=2026-06-01&to=2026-06-30",
        fixture.token
      );
      expect(response.status).toBe(403);
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects the Service Token in production when PRODUCTION_SERVICE_TOKEN_AUTH is not set (403)", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await fetchWithServiceToken(
        db,
        "/api/admin/reservations/search?from=2026-06-01&to=2026-06-30",
        fixture.token,
        { ENVIRONMENT: "production" }
      );
      expect(response.status).toBe(403);
    } finally {
      db.sqlite.close();
    }
  });
});

describe("POST /api/admin/sync/conflicts/:conflictId/reject-delete (Service Token via guardConflictAction)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const CONFLICT_ID = "conflict_svc_1";

  const seedDeletedEventConflict = (db: SqliteD1Database) => {
    db.sqlite.exec("UPDATE stores SET google_calendar_id = 'calendar@example.invalid' WHERE id = 'kyoto'");
    insertCustomer(db, "cust_svc_conflict");
    insertReservation(db, {
      id: "rsv_svc_conflict",
      customerId: "cust_svc_conflict",
      startAt: "2027-06-15T01:00:00.000Z",
      endAt: "2027-06-15T02:00:00.000Z"
    });
    db.sqlite.prepare(`
      INSERT INTO google_calendar_conflicts (
        id, store_id, calendar_id, google_event_id, reservation_id,
        conflict_type, google_safe_snapshot_json, resolution_status
      ) VALUES (?, 'kyoto', 'calendar@example.invalid', 'svc_event', 'rsv_svc_conflict',
        'reservation_event_deleted', ?, 'open')
    `).run(
      CONFLICT_ID,
      JSON.stringify({ start_at: "2027-06-15T00:00:00.000Z", end_at: "2027-06-16T00:00:00.000Z" })
    );
  };

  const conflictStatus = (db: SqliteD1Database) =>
    (db.sqlite.prepare("SELECT resolution_status FROM google_calendar_conflicts WHERE id = ?").get(CONFLICT_ID) as {
      resolution_status: string;
    }).resolution_status;

  const postRejectDelete = (db: SqliteD1Database, token: string, envOverrides: EnvOverrides) =>
    createApp().request(
      `/api/admin/sync/conflicts/${CONFLICT_ID}/reject-delete`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": token },
        body: JSON.stringify({ idempotencyKey: "svc_reject_delete_key" })
      },
      baseEnv(db, envOverrides)
    );

  it("accepts a production Service Token when PRODUCTION_SERVICE_TOKEN_AUTH is 'true'", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db, "owner");
      seedDeletedEventConflict(db);
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await postRejectDelete(db, fixture.token, {
        ENVIRONMENT: "production",
        STAGING_SERVICE_TOKEN_AUTH: "",
        PRODUCTION_SERVICE_TOKEN_AUTH: "true"
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ok: true });
      expect(conflictStatus(db)).not.toBe("open");
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects the Service Token in production when PRODUCTION_SERVICE_TOKEN_AUTH is not set (403)", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db, "owner");
      seedDeletedEventConflict(db);
      const fixture = serviceTokenJwtFixture();
      vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
      const response = await postRejectDelete(db, fixture.token, { ENVIRONMENT: "production" });
      expect(response.status).toBe(403);
      expect(conflictStatus(db)).toBe("open");
    } finally {
      db.sqlite.close();
    }
  });
});
