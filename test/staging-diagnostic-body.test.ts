import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { createAccessJwksFetchMock, createAccessJwtFixture, insertAdminUser } from "./helpers/admin-access";
import { createMigratedSqliteD1 } from "./helpers/sqlite-d1";

const issuer = "https://diagnostic.example.cloudflareaccess.com";
const audience = "staging-diagnostic-body";

afterEach(() => vi.unstubAllGlobals());

describe.each(["drift-sweep", "sentry-test"])("staging %s JSON boundary", (endpoint) => {
  it.each([{ body: null }, { body: [] }, { body: "text" }, { body: 1 }, { body: false }])(
    "rejects non-object JSON $body after authenticating the system admin",
    async ({ body }) => {
      const db = createMigratedSqliteD1();
      const access = createAccessJwtFixture({
        issuer, audience, keyId: "diagnostic-body-key",
        claims: { email: "diagnostic@example.test", sub: "diagnostic-body-sub" }
      });
      vi.stubGlobal("fetch", createAccessJwksFetchMock(issuer, access.jwk));
      try {
        insertAdminUser(db, {
          id: "diagnostic-body-admin", email: "diagnostic@example.test",
          accessSubject: "diagnostic-body-sub", role: "system_admin"
        });
        const response = await createApp().request(`/api/admin/staging/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": access.token },
          body: JSON.stringify(body)
        }, { DB: db, ENVIRONMENT: "staging", ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ ok: false, reason: "invalid_request" });
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      } finally {
        db.sqlite.close();
      }
    }
  );
});

describe("staging diagnostics with a Service Token", () => {
  const SERVICE_TOKEN_CLIENT_ID = "diagnostic-runner.access";

  const requestWithServiceToken = async (
    endpoint: "drift-sweep" | "sentry-test",
    body: unknown,
    flags: Record<string, string>
  ) => {
    const db = createMigratedSqliteD1();
    const access = createAccessJwtFixture({
      issuer, audience, keyId: "diagnostic-service-token-key",
      claims: { email: "", sub: "", common_name: SERVICE_TOKEN_CLIENT_ID }
    });
    vi.stubGlobal("fetch", createAccessJwksFetchMock(issuer, access.jwk));
    try {
      db.sqlite.prepare(
        `INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token, updated_at)
         VALUES ('diagnostic-svc', ?, ?, 'system_admin', 1, 1, '2026-12-11T00:00:00.000Z')`
      ).run(`service-token+${SERVICE_TOKEN_CLIENT_ID}@internal.invalid`, SERVICE_TOKEN_CLIENT_ID);
      const response = await createApp().request(`/api/admin/staging/${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": access.token },
        body: JSON.stringify(body)
      }, { DB: db, ENVIRONMENT: "staging", ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience, ...flags });
      return { status: response.status, json: await response.json() };
    } finally {
      db.sqlite.close();
    }
  };

  it("accepts sentry-test with only STAGING_SERVICE_TOKEN_AUTH (machine scope, legacy contract)", async () => {
    const result = await requestWithServiceToken("sentry-test", {}, { STAGING_SERVICE_TOKEN_AUTH: "true" });
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ ok: true });
  });

  it("accepts sentry-test when STAGING_SERVICE_TOKEN_ADMIN_API_AUTH is also 'true'", async () => {
    const result = await requestWithServiceToken("sentry-test", {}, {
      STAGING_SERVICE_TOKEN_AUTH: "true",
      STAGING_SERVICE_TOKEN_ADMIN_API_AUTH: "true"
    });
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ ok: true });
  });

  it("still authenticates drift-sweep with only STAGING_SERVICE_TOKEN_AUTH (machine scope)", async () => {
    // A non-object body is rejected only after the auth gate, so 400 proves auth passed.
    const result = await requestWithServiceToken("drift-sweep", null, { STAGING_SERVICE_TOKEN_AUTH: "true" });
    expect(result.status).toBe(400);
    expect(result.json).toEqual({ ok: false, reason: "invalid_request" });
  });
});
