import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { createAccessJwksFetchMock, createAccessJwtFixture, insertAdminUser } from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Service Token path through the real routes: one route per shared admin API chokepoint, plus
// the CSV export. test/staging-diagnostic-body.test.ts covers the gate of the two staging-only
// endpoints. Production ignores the scope, so only the staging case with the legacy flag alone can
// catch a shared chokepoint that stops passing serviceTokenScope: "admin-api".

const TEAM_DOMAIN = "https://team.example.invalid";
const ACCESS_AUD = "admin-access-aud";
const CLIENT_ID = "route-check.access";

const access = createAccessJwtFixture({
  issuer: TEAM_DOMAIN,
  audience: ACCESS_AUD,
  keyId: "test-access-key-1",
  claims: { email: "", sub: "", common_name: CLIENT_ID }
});

type Route = { name: string; path: string; status: number; method?: "POST" };

// `status` is the handler's own answer once authentication has passed.
const ADMIN_API_ROUTES: Route[] = [
  { name: "me", path: "/me", status: 200 },
  { name: "settings", path: "/settings/business-hours/store_unknown", status: 200 },
  { name: "list", path: "/reservations", status: 200 },
  { name: "period search", path: "/reservations/search?from=2026-06-01&to=2026-06-30", status: 200 },
  { name: "conflict mutation", path: "/sync/all-day-candidates/conflict_unknown/reject", status: 404, method: "POST" }
];
// Designated machine endpoint: asks for the default "machine" scope.
const CSV_EXPORT: Route = { name: "CSV export", path: "/reservations/export.csv?from=2026-06-01&to=2026-06-30", status: 200 };
const ROUTES = [...ADMIN_API_ROUTES, CSV_EXPORT];

const PRODUCTION_ON = { ENVIRONMENT: "production", PRODUCTION_SERVICE_TOKEN_AUTH: "true" };
const PRODUCTION_OFF = { ENVIRONMENT: "production" };
const STAGING_MACHINE_ONLY = { ENVIRONMENT: "staging", STAGING_SERVICE_TOKEN_AUTH: "true" };

describe("admin routes with a registered Service Token", () => {
  let db: SqliteD1Database;

  beforeEach(() => {
    db = createMigratedSqliteD1();
    insertAdminUser(db, {
      id: "admin_svc_routes",
      email: `service-token+${CLIENT_ID}@internal.invalid`,
      accessSubject: CLIENT_ID,
      role: "system_admin",
      isServiceToken: 1
    });
    vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, access.jwk));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    db.sqlite.close();
  });

  const call = async ({ path, method }: Route, env: Record<string, string>) => {
    const response = await createApp().request(
      `/api/admin${path}`,
      {
        method: method ?? "GET",
        headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": access.token },
        ...(method ? { body: JSON.stringify({ idempotencyKey: "route_check_key" }) } : {})
      },
      { DB: db, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, ...env }
    );
    return { status: response.status, body: await response.text() };
  };

  const expectDenied = async (route: Route, env: Record<string, string>) => {
    const { status, body } = await call(route, env);
    expect(status).toBe(403);
    // The settings helper answers "forbidden"; the others pass the auth reason through.
    expect(body).toContain(route.name === "settings" ? "forbidden" : "admin_auth_failed");
  };

  it.each(ROUTES)("$name: production accepts it when PRODUCTION_SERVICE_TOKEN_AUTH is true", async (route) => {
    expect((await call(route, PRODUCTION_ON)).status).toBe(route.status);
  });

  it.each(ROUTES)("$name: production rejects it without the flag", async (route) => {
    await expectDenied(route, PRODUCTION_OFF);
  });

  it.each(ADMIN_API_ROUTES)("$name: staging rejects it with only the machine-endpoint flag", async (route) => {
    await expectDenied(route, STAGING_MACHINE_ONLY);
  });

  it("CSV export: staging accepts it with only the machine-endpoint flag", async () => {
    expect((await call(CSV_EXPORT, STAGING_MACHINE_ONLY)).status).toBe(CSV_EXPORT.status);
  });
});
