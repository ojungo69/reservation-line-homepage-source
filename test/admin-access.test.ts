import { describe, expect, it, vi } from "vitest";

import { authenticateAdmin, resolveHumanAdmin } from "../src/admin/access";
import { createAccessJwksFetchMock, createAccessJwtFixture } from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Cloudflare Access Service Token JWT shape, verified against Cloudflare docs on
// 2026-05-16 (Application token Authorization cookie reference):
//   - aud / iss / exp / nbf / iat / kid / sig: identical to human-IdP tokens.
//   - email: empty string.
//   - sub:   empty string.
//   - common_name: the Service Token Client ID (non-empty).
// If a future spec change moves the Client ID to a different claim, the
// classification logic in src/admin/access.ts and these fixtures must be
// updated together.

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "admin-access-aud";
const HUMAN_EMAIL = "owner@example.com";
const HUMAN_ACCESS_SUBJECT = "human-access-subject-1";
const SERVICE_TOKEN_CLIENT_ID = "abc123.access";
const SERVICE_TOKEN_PLACEHOLDER_EMAIL = `service-token+${SERVICE_TOKEN_CLIENT_ID}@internal.invalid`;

const SIGNING_KEY_ID = "test-access-key-1";

const humanFixture = (overrides: Record<string, unknown> = {}) =>
  createAccessJwtFixture({
    issuer: TEAM_DOMAIN,
    audience: ACCESS_AUD,
    keyId: SIGNING_KEY_ID,
    claims: { email: HUMAN_EMAIL, sub: HUMAN_ACCESS_SUBJECT, ...overrides }
  });

const serviceTokenFixture = (overrides: Record<string, unknown> = {}) =>
  createAccessJwtFixture({
    issuer: TEAM_DOMAIN,
    audience: ACCESS_AUD,
    keyId: SIGNING_KEY_ID,
    claims: { email: "", sub: "", common_name: SERVICE_TOKEN_CLIENT_ID, ...overrides }
  });

const insertHumanAdmin = (
  db: SqliteD1Database,
  options: { id?: string; email?: string; accessSubject?: string; role?: string; isServiceToken?: 0 | 1 } = {}
) => {
  const id = options.id ?? "admin_human_1";
  const email = options.email ?? HUMAN_EMAIL;
  const accessSubject = options.accessSubject ?? HUMAN_ACCESS_SUBJECT;
  const role = options.role ?? "owner";
  const isServiceToken = options.isServiceToken ?? 0;
  db.sqlite
    .prepare(
      `
        INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, '2026-05-16T00:00:00.000Z')
      `
    )
    .run(id, email, accessSubject, role, isServiceToken);
};

const insertServiceTokenAdmin = (
  db: SqliteD1Database,
  options: { id?: string; clientId?: string; email?: string; role?: string } = {}
) => {
  const id = options.id ?? "admin_svc_1";
  const clientId = options.clientId ?? SERVICE_TOKEN_CLIENT_ID;
  const email = options.email ?? SERVICE_TOKEN_PLACEHOLDER_EMAIL;
  const role = options.role ?? "staff";
  db.sqlite
    .prepare(
      `
        INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token, updated_at)
        VALUES (?, ?, ?, ?, 1, 1, '2026-05-16T00:00:00.000Z')
      `
    )
    .run(id, email, clientId, role);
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

describe("authenticateAdmin: Service Token path", () => {
  // Default scope is "machine": this case also pins that staging + the legacy
  // STAGING_SERVICE_TOKEN_AUTH flag alone still admits the machine endpoints.
  it("authenticates a Service Token in staging when flag, opt-in, and admin_users row all line up", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({
      ok: true,
      admin: { id: "admin_svc_1", email: SERVICE_TOKEN_PLACEHOLDER_EMAIL, role: "staff", staff_member_id: null, store_id: null }
    });
  });

  it("returns admin_not_registered when no Service Token row matches the common_name", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db, { clientId: "other-client.access" });
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({ ok: false, reason: "admin_not_registered" });
  });

  it("rejects the Service Token when the caller route does not opt in (default)", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin({
      token,
      env: baseEnv(db),
      fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
    });

    expect(result).toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("rejects the Service Token when STAGING_SERVICE_TOKEN_AUTH is not 'true'", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db, { STAGING_SERVICE_TOKEN_AUTH: "" }),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("rejects the Service Token in production when only the staging flag is set", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db, { ENVIRONMENT: "production" }),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("authenticates a Service Token in production when PRODUCTION_SERVICE_TOKEN_AUTH is 'true'", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db, { ENVIRONMENT: "production", PRODUCTION_SERVICE_TOKEN_AUTH: "true" }),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({
      ok: true,
      admin: { id: "admin_svc_1", email: SERVICE_TOKEN_PLACEHOLDER_EMAIL, role: "staff", staff_member_id: null, store_id: null }
    });
  });

  it("rejects the Service Token in production when PRODUCTION_SERVICE_TOKEN_AUTH is unset", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db, { ENVIRONMENT: "production", STAGING_SERVICE_TOKEN_AUTH: "" }),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("rejects the Service Token in staging when only the production flag is set", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db, { STAGING_SERVICE_TOKEN_AUTH: "", PRODUCTION_SERVICE_TOKEN_AUTH: "true" }),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("rejects the Service Token in local even when both flags are 'true'", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);
    const { token, jwk } = serviceTokenFixture();

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db, {
          ENVIRONMENT: "local",
          STAGING_SERVICE_TOKEN_AUTH: "true",
          PRODUCTION_SERVICE_TOKEN_AUTH: "true"
        }),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("does not let a human JWT match a Service Token row sharing the same access_subject", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db, { clientId: HUMAN_ACCESS_SUBJECT, email: SERVICE_TOKEN_PLACEHOLDER_EMAIL });
    const { token, jwk } = humanFixture();

    const result = await authenticateAdmin({
      token,
      env: baseEnv(db),
      fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
    });

    expect(result).toEqual({ ok: false, reason: "admin_not_registered" });
  });

  it("rejects a human JWT carrying an injected common_name claim as a mixed/invalid principal", async () => {
    const db = createMigratedSqliteD1();
    insertHumanAdmin(db);
    insertServiceTokenAdmin(db);
    const { token, jwk } = humanFixture({ common_name: SERVICE_TOKEN_CLIENT_ID });

    const result = await authenticateAdmin(
      {
        token,
        env: baseEnv(db),
        fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
      },
      { allowServiceToken: true }
    );

    expect(result).toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("authenticates even when the Service Token last-seen write hits a D1 export write lock", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertServiceTokenAdmin(db);
      const { token, jwk } = serviceTokenFixture();
      const prepare = db.prepare.bind(db);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.includes("UPDATE admin_users")) throw new Error("Currently processing a long-running export");
        return prepare(sql);
      });

      const result = await authenticateAdmin(
        { token, env: baseEnv(db), fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk) },
        { allowServiceToken: true }
      );

      expect(result).toMatchObject({ ok: true, admin: { id: "admin_svc_1" } });
      expect(warn).toHaveBeenCalledWith("[access] last-seen write failed", expect.anything());
      warn.mockRestore();
    } finally {
      db.sqlite.close();
    }
  });
});

describe("authenticateAdmin: Service Token scope", () => {
  const authenticateWithScope = (
    db: SqliteD1Database,
    overrides: EnvOverrides,
    serviceTokenScope: "machine" | "admin-api"
  ) => {
    const { token, jwk } = serviceTokenFixture();
    return authenticateAdmin(
      { token, env: baseEnv(db, overrides), fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk) },
      { allowServiceToken: true, serviceTokenScope }
    );
  };

  const SERVICE_TOKEN_OK = {
    ok: true,
    admin: { id: "admin_svc_1", email: SERVICE_TOKEN_PLACEHOLDER_EMAIL, role: "staff", staff_member_id: null, store_id: null }
  };

  it("rejects admin-api scope in staging when only STAGING_SERVICE_TOKEN_AUTH is set", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);

    await expect(authenticateWithScope(db, {}, "admin-api"))
      .resolves.toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("accepts admin-api scope in staging when STAGING_SERVICE_TOKEN_ADMIN_API_AUTH is also 'true'", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);

    await expect(authenticateWithScope(db, { STAGING_SERVICE_TOKEN_ADMIN_API_AUTH: "true" }, "admin-api"))
      .resolves.toEqual(SERVICE_TOKEN_OK);
  });

  it("rejects admin-api scope in staging when only STAGING_SERVICE_TOKEN_ADMIN_API_AUTH is set", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);

    await expect(authenticateWithScope(
      db,
      { STAGING_SERVICE_TOKEN_AUTH: "", STAGING_SERVICE_TOKEN_ADMIN_API_AUTH: "true" },
      "admin-api"
    )).resolves.toEqual({ ok: false, reason: "admin_auth_failed" });
  });

  it("accepts machine scope in staging with only STAGING_SERVICE_TOKEN_AUTH (legacy contract)", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);

    await expect(authenticateWithScope(db, {}, "machine")).resolves.toEqual(SERVICE_TOKEN_OK);
  });

  it("accepts admin-api scope in production with only PRODUCTION_SERVICE_TOKEN_AUTH", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);

    await expect(authenticateWithScope(
      db,
      { ENVIRONMENT: "production", STAGING_SERVICE_TOKEN_AUTH: "", PRODUCTION_SERVICE_TOKEN_AUTH: "true" },
      "admin-api"
    )).resolves.toEqual(SERVICE_TOKEN_OK);
  });

  it("rejects admin-api scope in production when only the staging flags are set", async () => {
    const db = createMigratedSqliteD1();
    insertServiceTokenAdmin(db);

    await expect(authenticateWithScope(
      db,
      { ENVIRONMENT: "production", STAGING_SERVICE_TOKEN_ADMIN_API_AUTH: "true" },
      "admin-api"
    )).resolves.toEqual({ ok: false, reason: "admin_auth_failed" });
  });
});

describe("authenticateAdmin: human path regression", () => {
  it("authenticates an existing human admin row", async () => {
    const db = createMigratedSqliteD1();
    insertHumanAdmin(db);
    const { token, jwk } = humanFixture();

    const result = await authenticateAdmin({
      token,
      env: baseEnv(db),
      fetcher: createAccessJwksFetchMock(TEAM_DOMAIN, jwk)
    });

    expect(result).toEqual({
      ok: true,
      admin: { id: "admin_human_1", email: HUMAN_EMAIL, role: "owner", staff_member_id: null, store_id: null }
    });
  });
});

describe("human admin last-seen", () => {
  const principal = { email: HUMAN_EMAIL, sub: HUMAN_ACCESS_SUBJECT };
  const nowIso = "2026-08-01T10:00:00.000Z";

  it.each([
    [null, nowIso],
    ["2026-08-01 09:55:00", nowIso],
    ["2026-08-01 09:55:01", "2026-08-01 09:55:01"],
    ["invalid timestamp", nowIso]
  ])("refreshes last-seen only when needed (%s)", async (lastSeen, expectedLastSeen) => {
    const db = createMigratedSqliteD1();
    try {
      insertHumanAdmin(db);
      db.sqlite.prepare("UPDATE admin_users SET last_seen_at = ?").run(lastSeen);
      await expect(resolveHumanAdmin(db as unknown as D1Database, principal, nowIso)).resolves.toMatchObject({ ok: true });
      expect(db.sqlite.prepare("SELECT last_seen_at FROM admin_users").get()).toEqual({ last_seen_at: expectedLastSeen });
    } finally {
      db.sqlite.close();
    }
  });

  it("does not overwrite a timestamp refreshed by another request since the read", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertHumanAdmin(db);
      const newer = "2026-08-01T10:00:01.000Z";
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.includes("UPDATE admin_users")) {
          db.sqlite.prepare("UPDATE admin_users SET last_seen_at = ?, updated_at = ?").run(newer, newer);
        }
        return prepare(sql);
      });
      await expect(resolveHumanAdmin(db as unknown as D1Database, principal, nowIso)).resolves.toMatchObject({ ok: true });
      expect(db.sqlite.prepare("SELECT last_seen_at, updated_at FROM admin_users").get())
        .toEqual({ last_seen_at: newer, updated_at: newer });
    } finally {
      db.sqlite.close();
    }
  });

  it("authenticates a bound admin during a D1 export write lock", async () => {
    const db = createMigratedSqliteD1();
    try {
      insertHumanAdmin(db);
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.includes("UPDATE admin_users")) throw new Error("Currently processing a long-running export");
        return prepare(sql);
      });
      await expect(resolveHumanAdmin(db as unknown as D1Database, principal, nowIso)).resolves.toMatchObject({
        ok: true, admin: { id: "admin_human_1" }
      });
    } finally {
      db.sqlite.close();
    }
  });
});

describe("Access JWKS request bounds", () => {
  it.each(["AbortError", "TimeoutError"])("fails closed when JWKS is aborted (%s)", async (name) => {
    const db = createMigratedSqliteD1();
    const { token } = humanFixture();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new DOMException("JWKS request aborted", name);
    });
    try {
      await expect(authenticateAdmin({
        token, env: baseEnv(db), fetcher: fetcher as typeof fetch
      })).resolves.toMatchObject({ ok: false });
      expect(timeout).toHaveBeenCalledWith(5_000);
      expect(fetcher).toHaveBeenCalledWith(`${TEAM_DOMAIN}/cdn-cgi/access/certs`, { signal: expect.any(AbortSignal) });
    } finally {
      timeout.mockRestore();
      db.sqlite.close();
    }
  });

  it("cancels unread JWKS error bodies", async () => {
    const db = createMigratedSqliteD1();
    const { token } = humanFixture();
    const cancel = vi.fn();
    const fetcher = (async () => new Response(new ReadableStream({ cancel }), { status: 503 })) as typeof fetch;
    try {
      await expect(authenticateAdmin({ token, env: baseEnv(db), fetcher })).resolves.toMatchObject({ ok: false });
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      db.sqlite.close();
    }
  });
});
