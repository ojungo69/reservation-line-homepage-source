import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
  type AccessJwtFixture,
} from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// The redesigned calendar (specs/008) is enabled in production unless
// ADMIN_CALENDAR_V2_ENABLED is explicitly "false" (or malformed); staging and
// local require "true". Direct manipulation defaults on with calendarV2 and can
// be stopped independently via ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED="false".

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "admin-calendar-v2-aud";
const OWNER_EMAIL = "owner@example.com";
const OWNER_SUBJECT = "access_sub_owner_calendar_v2";

describe("calendarV2 on /api/admin/me", () => {
  let db: SqliteD1Database;
  let fixture: AccessJwtFixture;

  beforeEach(() => {
    db = createMigratedSqliteD1();
    insertAdminUser(db, { id: "admin_owner_calendar_v2", email: OWNER_EMAIL, accessSubject: OWNER_SUBJECT });
    fixture = createAccessJwtFixture({
      issuer: TEAM_DOMAIN,
      audience: ACCESS_AUD,
      keyId: "calendar-v2-key-1",
      signingKey: createAccessSigningKey("calendar-v2-key-1"),
      claims: { email: OWNER_EMAIL, sub: OWNER_SUBJECT },
    });
    vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk));
  });

  afterEach(() => {
    db.sqlite.close();
    vi.unstubAllGlobals();
  });

  it.each([
    ["production", undefined, true],
    ["production", "true", true],
    ["production", "false", false],
    ["production", "FALSE", false],
    ["production", "", false],
    ["staging", "true", true],
    ["staging", "false", false],
    ["staging", undefined, false],
    ["staging", "TRUE", false],
    [undefined, "true", false],
  ])("ENVIRONMENT=%s with ADMIN_CALENDAR_V2_ENABLED=%s answers %s", async (environment, value, expected) => {
    const response = await createApp().request(
      "/api/admin/me",
      { headers: { "Cf-Access-Jwt-Assertion": fixture.token } },
      { ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, DB: db, ENVIRONMENT: environment, ADMIN_CALENDAR_V2_ENABLED: value }
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      calendarV2: expected,
      calendarV2DirectManipulation: expected,
    });
  });

  it.each([
    ["production", undefined, undefined, true],
    ["production", undefined, "true", true],
    ["production", undefined, "false", false],
    ["production", undefined, "FALSE", false],
    ["production", undefined, "", false],
    ["production", "false", "true", false],
    ["staging", "true", undefined, true],
    ["staging", "true", "true", true],
    ["staging", "true", "false", false],
    ["staging", "true", "FALSE", false],
    ["staging", "true", "", false],
    ["staging", "false", "true", false],
  ])(
    "ENVIRONMENT=%s with ADMIN_CALENDAR_V2_ENABLED=%s and DIRECT_MANIPULATION=%s answers calendarV2DirectManipulation=%s",
    async (environment, v2Flag, directFlag, expectedDirect) => {
      const response = await createApp().request(
        "/api/admin/me",
        { headers: { "Cf-Access-Jwt-Assertion": fixture.token } },
        {
          ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
          ACCESS_AUD,
          DB: db,
          ENVIRONMENT: environment,
          ADMIN_CALENDAR_V2_ENABLED: v2Flag,
          ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED: directFlag,
        }
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        calendarV2DirectManipulation: expectedDirect,
      });
    }
  );

  it.each([
    ["true", undefined, true, true],
    ["true", "false", true, false],
    [undefined, undefined, false, false],
    [undefined, "true", false, false],
  ])(
    "local development (V2=%s, DIRECT=%s) answers calendarV2=%s calendarV2DirectManipulation=%s",
    async (v2Flag, directFlag, expectedV2, expectedDirect) => {
      const response = await createApp().request(
        "/api/admin/me",
        {},
        {
          ENVIRONMENT: "local",
          DB: db,
          ADMIN_CALENDAR_V2_ENABLED: v2Flag,
          ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED: directFlag,
        }
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        calendarV2: expectedV2,
        calendarV2DirectManipulation: expectedDirect,
      });
    }
  );

  it.each([
    [undefined, true],
    ["true", true],
    ["false", false],
  ])("exposes calendarV2DirectManipulation=%s on GET /api/admin/settings (DIRECT=%s) for owner and staff", async (directFlag, expectedDirect) => {
    db.sqlite.prepare(
      `INSERT INTO staff_members (id, store_id, display_name, role, active, updated_at)
       VALUES ('staff_switch_member', 'kyoto', 'テストスタッフ', 'staff', 1, '2026-05-09T00:00:00.000Z')`
    ).run();
    insertAdminUser(db, {
      id: "admin_staff_calendar_v2",
      email: "staff@example.com",
      accessSubject: "access_sub_staff_calendar_v2",
      role: "staff",
      staffMemberId: "staff_switch_member",
    });
    const staffFixture = createAccessJwtFixture({
      issuer: TEAM_DOMAIN,
      audience: ACCESS_AUD,
      keyId: "calendar-v2-staff-key-1",
      signingKey: createAccessSigningKey("calendar-v2-staff-key-1"),
      claims: { email: "staff@example.com", sub: "access_sub_staff_calendar_v2" },
    });
    vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, fixture.jwk, staffFixture.jwk));

    for (const [token, isStaff] of [[fixture.token, false], [staffFixture.token, true]] as const) {
      const response = await createApp().request(
        "/api/admin/settings",
        { headers: { "Cf-Access-Jwt-Assertion": token } },
        {
          ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
          ACCESS_AUD,
          DB: db,
          ENVIRONMENT: "production",
          ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED: directFlag,
        }
      );
      expect(response.status).toBe(200);
      const body = await response.json() as { ok: boolean; calendarV2DirectManipulation?: boolean; settings: Record<string, unknown> };
      expect(body).toMatchObject({ ok: true, calendarV2DirectManipulation: expectedDirect });
      if (isStaff) expect(body.settings).not.toHaveProperty("staff");
    }
  });
});
