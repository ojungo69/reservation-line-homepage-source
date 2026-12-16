import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AdminUser } from "../src/admin/access";
import {
  cancelAdminExternalBlock,
  createAdminExternalBlock
} from "../src/admin/external-blocks";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import { createMigratedSqliteD1 as createBaseD1 } from "./helpers/sqlite-d1";
import { createApp } from "../src/app";
import { CalendarLabels } from "../src/minimo/calendar-label";
import { createDevice, providerFor } from "../src/minimo/connector";
import { minimoConnectionHash } from "../src/minimo/state";
import { createMinimoFixture } from "./helpers/minimo";
import { createAccessJwksFetchMock, createAccessJwtFixture, createAccessSigningKey, insertAdminUser } from "./helpers/admin-access";

const OWNER_ADMIN: AdminUser = {
  id: "admin_owner_1",
  email: "owner@example.com",
  role: "owner",
  staff_member_id: null,
store_id: null
};

const STAFF_ADMIN: AdminUser = {
  id: "admin_staff_1",
  email: "staff@example.com",
  role: "staff",
  staff_member_id: null,
store_id: null
};

const SYSTEM_ADMIN: AdminUser = {
  id: "admin_system_1",
  email: "admin@example.com",
  role: "system_admin",
  staff_member_id: null,
store_id: null
};

const BASE_CREATE_REQUEST = {
  storeId: "kyoto",
  resourceId: "resource_kyoto_calendar",
  startAt: "2099-07-01T01:00:00.000Z",
  endAt: "2099-07-01T02:00:00.000Z",
  title: "店内作業"
};

describe("daily Minimo labels in the admin calendar", () => {
  const signingKey = createAccessSigningKey("calendar");
  const daily = "from=2026-09-29&to=2026-09-29&status=active";
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  async function calendar(role: AdminUser["role"] = "owner", assigned = true) {
    const f = createMinimoFixture("apply");
    const { db, accounts } = f;
    onTestFinished(() => db.sqlite.close());
    vi.spyOn(Date, "now").mockImplementation(f.now);
    const issuer = "https://calendar-labels.cloudflareaccess.com";
    const auth = createAccessJwtFixture({ issuer, audience: "calendar", keyId: "calendar", signingKey,
      claims: { email: "calendar@example.test", sub: "calendar" } });
    vi.stubGlobal("fetch", createAccessJwksFetchMock(issuer, auth.jwk));
    const member = role === "staff" && assigned ? "calendar-staff" : null;
    if (member) db.sqlite.prepare("INSERT INTO staff_members(id,store_id,display_name,role) VALUES (?,'kyoto','Staff','staff')").run(member);
    insertAdminUser(db, { id: "calendar", email: "calendar@example.test", accessSubject: "calendar", role, staffMemberId: member });

    const devices = new Map<string, ReturnType<typeof createDevice>>();
    const paired = accounts.slice(0, 2).map(({ password: _password, ...account }, index) => ({
      ...account, connectorKey: btoa(String.fromCharCode(56 + index).repeat(32))
    }));
    for (const [index, account] of paired.entries()) {
      const { storeId, connectorKey, staff } = account;
      const device = createDevice({
        account: accounts[index], connectorKey, calendarTitles: true, write: true, pace: f.pace,
        isHeld: () => false, checkpoint() {}, onFailure() {},
        fetchImpl: async (input, init) => {
          const response = await f.fetchImpl(input, init);
          if (!String(input).includes("/schedule?")) return response;
          const day = await response.json() as { entries: { reservation: Record<string, unknown>[] }[] };
          const row = day.entries[0].reservation[0];
          row.customer_profile = { new_entity: { last_name: "試験", first_name: index ? "太郎" : "花子" } };
          row.new_menu_entity = { time_required: 90, menu_name: index ? "店外メニュー" : "体験メニュー" };
          return Response.json(day);
        }
      });
      devices.set(storeId, device);
      await providerFor({ account }, { fetch: device }, "apply").getSchedule("2026-09-29");
      db.sqlite.prepare(`INSERT INTO minimo_sync_state(store_id,config_hash,next_attempt_at,sweep_mode)
        VALUES (?,?,'2026-09-29T00:00:00.000Z','apply')`).run(storeId, await minimoConnectionHash(account));
      db.sqlite.prepare(`INSERT INTO external_blocks(id,store_id,resource_id,source,title_snapshot,start_at,end_at,status,
        minimo_reservation_id,minimo_staff_id) VALUES (?,?,?,'minimo','minimo予約','2026-09-29T01:00:00.000Z',
        '2026-09-29T02:30:00.000Z','active','shared-booking',?)`).run(`auto-${storeId}`, storeId, staff[0].resourceId, staff[0].rimaUserId);
    }
    const deliver = (request: Request) => devices.get(request.headers.get("x-minimo-store")!)!(request);
    const fetch = vi.fn(deliver);
    const env = { ...f.env, MINIMO_SYNC_MODE: "apply", DB: db, ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: "calendar",
      MINIMO_ACCOUNTS_JSON: JSON.stringify(paired), MINIMO_CONNECTOR: { fetch } };
    const count = f.requests.length;
    const app = createApp();
    const get = async (query = `${daily}&minimoLabels=1`) => {
      const response = await app.request(`/api/admin/external-blocks?${query}`,
        { headers: { "Cf-Access-Jwt-Assertion": auth.token } }, env);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(f.requests).toHaveLength(count);
      const body = await response.json() as { externalBlocks: { id: string; source: string; minimoLabel?: unknown }[] };
      expect(JSON.stringify(body)).not.toMatch(/shared-booking|artist-|minimoStaffId|minimoReservationId|connectorKey/);
      return body.externalBlocks;
    };
    return { db, env, get, fetch, deliver };
  }

  it.each(["owner", "system_admin", "staff"] as const)("returns only %s's authorized cached labels", async role => {
    const { db, get, fetch } = await calendar(role);
    const blocks = await get();
    expect(blocks.find(b => b.id === "auto-kyoto")?.minimoLabel).toEqual({ name: "試験 花子", menu: "体験メニュー" });
    const second = blocks.find(b => b.id === "auto-osaka");
    if (role === "staff") expect(second).toBeUndefined();
    else expect(second?.minimoLabel).toEqual({ name: "試験 太郎", menu: "店外メニュー" });
    expect(fetch).toHaveBeenCalledTimes(role === "staff" ? 1 : 2);
    expect(blocks.filter(b => b.source !== "minimo").every(b => !("minimoLabel" in b))).toBe(true);
    for (const table of ["external_blocks", "minimo_sync_state", "audit_logs"]) {
      expect(JSON.stringify(db.sqlite.prepare(`SELECT * FROM ${table}`).all())).not.toMatch(/試験|体験メニュー|店外メニュー/);
    }
  });

  it("keeps ordinary daily reads anonymous unless the calendar explicitly requests labels", async () => {
    const { get, fetch } = await calendar("staff");
    for (const suffix of ["", "&minimoLabels=0", "&minimoLabels=true"]) {
      const blocks = await get(daily + suffix);
      expect(blocks.some(b => b.source === "minimo")).toBe(true);
      expect(blocks.every(b => !("minimoLabel" in b))).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("does not contact the device for unassigned staff or non-daily, cancelled and manual events", async () => {
    const { get, fetch, db } = await calendar("staff", false);
    expect(await get()).toEqual([]);
    db.sqlite.exec("UPDATE admin_users SET role='owner' WHERE id='calendar'");
    expect(await get("status=active&minimoLabels=1")).toHaveLength(6);
    expect(await get("from=2026-09-29&to=2026-09-30&status=active&minimoLabels=1")).toHaveLength(6);
    db.sqlite.exec("UPDATE external_blocks SET status='cancelled' WHERE source='minimo'");
    const cancelled = await get("from=2026-09-29&to=2026-09-29&status=cancelled&minimoLabels=1");
    expect(cancelled).toHaveLength(2);
    expect(cancelled.every(b => !("minimoLabel" in b))).toBe(true);
    expect(await get()).toHaveLength(4);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires a live connector with a matching store and no outstanding hold", async () => {
    const { get, fetch, db, env } = await calendar("staff");
    for (const mode of ["off", "preview"]) {
      env.MINIMO_SYNC_MODE = mode;
      expect(await get()).toHaveLength(2);
    }
    env.MINIMO_SYNC_MODE = "apply";
    db.sqlite.exec("UPDATE minimo_sync_state SET paused_reason='forbidden' WHERE store_id='osaka'");
    expect(await get()).toHaveLength(2);
    db.sqlite.exec("UPDATE minimo_sync_state SET paused_reason=NULL, rate_limited_until='2099-01-01T00:00:00.000Z'");
    expect(await get()).toHaveLength(2);
    db.sqlite.exec("UPDATE minimo_sync_state SET rate_limited_until=NULL, sweep_mode='preview'");
    expect(await get()).toHaveLength(2);
    db.sqlite.exec("UPDATE minimo_sync_state SET sweep_mode='apply', config_hash='changed'");
    expect(await get()).toHaveLength(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the anonymous block after a device failure, appointment mismatch or missing label", async () => {
    const { get, fetch, db } = await calendar("staff");
    fetch.mockRejectedValueOnce(new Error("device unavailable"));
    const anonymous = async () => expect((await get()).find(b => b.id === "auto-kyoto"))
      .not.toHaveProperty("minimoLabel");
    await anonymous();
    expect(fetch).toHaveBeenCalledOnce();
    db.sqlite.exec("UPDATE external_blocks SET end_at='2026-09-29T02:00:00.000Z' WHERE id='auto-kyoto'");
    await anonymous();
    db.sqlite.exec("UPDATE external_blocks SET end_at='2026-09-29T02:30:00.000Z', minimo_reservation_id='other' WHERE id='auto-kyoto'");
    await anonymous();
    db.sqlite.exec("UPDATE external_blocks SET minimo_reservation_id='shared-booking', minimo_staff_id='unmapped' WHERE id='auto-kyoto'");
    await anonymous();
  });

  it("returns ordinary results for invalid setup and a stalled label lookup", async () => {
    const { get, env, fetch } = await calendar("staff");
    const config = env.MINIMO_ACCOUNTS_JSON;
    env.MINIMO_ACCOUNTS_JSON = "[]";
    expect(await get()).toHaveLength(2);
    expect(fetch).not.toHaveBeenCalled();
    env.MINIMO_ACCOUNTS_JSON = config;
    const deadline = new AbortController();
    const timer = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 1500 ? deadline.signal : timer(ms));
    fetch.mockImplementationOnce(() => {
      deadline.abort();
      return new Promise<Response>(() => {});
    });
    const blocks = await get();
    expect(fetch).toHaveBeenCalledOnce();
    expect(blocks).toHaveLength(2);
    expect(blocks.every(b => !("minimoLabel" in b))).toBe(true);
  });

  it("serializes lookups in one store and caps the optional work without truncating the schedule", async () => {
    const { db, get, fetch, deliver } = await calendar("staff");
    const insert = db.sqlite.prepare(`INSERT INTO external_blocks(id,store_id,resource_id,source,start_at,end_at,status,
      minimo_reservation_id,minimo_staff_id)
      SELECT ?,store_id,resource_id,source,start_at,end_at,status,?,minimo_staff_id FROM external_blocks WHERE id='auto-kyoto'`);
    for (let i = 1; i <= 12; i++) insert.run(`extra-${i}`, `other-${i}`);
    let pending = 0;
    let peak = 0;
    fetch.mockImplementation(async request => {
      peak = Math.max(peak, ++pending);
      try { return await deliver(request); } finally { pending--; }
    });
    const blocks = await get();
    expect(blocks).toHaveLength(14);
    expect(fetch).toHaveBeenCalledTimes(12);
    expect(peak).toBe(1);
  });

  it.each([
    "UPDATE external_blocks SET status='cancelled' WHERE id='auto-kyoto'",
    "UPDATE external_blocks SET minimo_reservation_id='replacement' WHERE id='auto-kyoto'",
    "UPDATE external_blocks SET start_at='2026-09-29T01:15:00.000Z' WHERE id='auto-kyoto'",
    "UPDATE external_blocks SET minimo_staff_id='another' WHERE id='auto-kyoto'",
    "UPDATE minimo_sync_state SET config_hash='changed' WHERE store_id='kyoto'",
    "UPDATE staff_members SET store_id='osaka' WHERE id='calendar-staff'",
    "UPDATE admin_users SET active=0 WHERE id='calendar'",
    "UPDATE minimo_sync_state SET paused_reason='forbidden' WHERE store_id='osaka'"
  ])("does not expose a label if its authorization changes during lookup: %s", async change => {
    const { db, get, fetch, deliver } = await calendar("staff");
    fetch.mockImplementationOnce(async request => {
      const response = await deliver(request);
      db.sqlite.exec(change);
      return response;
    });
    expect((await get()).every(b => !("minimoLabel" in b))).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("projects only safe fields even from an authenticated device", async () => {
    const { get } = await calendar("staff");
    const lookup = vi.spyOn(CalendarLabels.prototype, "lookup");
    const label = async () => (await get()).find(b => b.id === "auto-kyoto")?.minimoLabel;
    lookup.mockReturnValueOnce({ menu: "体験", name: "090-1234-5678" });
    expect(await label()).toEqual({ menu: "体験" });
    lookup.mockReturnValueOnce({ menu: "example@example.test", name: "試験 花子" });
    expect(await label()).toEqual({ name: "試験 花子" });
    lookup.mockReturnValueOnce({ menu: "https://example.test", name: "氏名未登録" });
    expect(await label()).toBeUndefined();
  });
});

describe("createAdminExternalBlock staff gate", () => {
  it("rejects staff before idempotency lookup, returning forbidden", async () => {
    const db = createMigratedSqliteD1();
    try {
      const result = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: STAFF_ADMIN,
        request: { idempotencyKey: "ext-block-staff-create-1", ...BASE_CREATE_REQUEST }
      });
      expect(result).toEqual({ ok: false, reason: "forbidden" });

      const idempotencyCount = db.sqlite
        .prepare(
          `SELECT COUNT(*) AS count FROM idempotency_keys WHERE idempotency_key = 'ext-block-staff-create-1'`
        )
        .get() as { count: number };
      expect(idempotencyCount.count).toBe(0);

      const blockCount = db.sqlite
        .prepare(`SELECT COUNT(*) AS count FROM external_blocks`)
        .get() as { count: number };
      expect(blockCount.count).toBe(0);
    } finally {
      db.sqlite.close();
    }
  });

  it("allows system_admin to create external block", async () => {
    const db = createMigratedSqliteD1();
    try {
      const result = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: SYSTEM_ADMIN,
        request: { idempotencyKey: "ext-block-sysadmin-create-1", ...BASE_CREATE_REQUEST }
      });
      expect(result.ok).toBe(true);
      if (!result.ok) {
        throw new Error("test setup failed");
      }
      expect(result.status).toBe("active");
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects staff with forbidden even when reusing owner's successful idempotency key", async () => {
    const db = createMigratedSqliteD1();
    try {
      const sharedKey = "ext-block-shared-key-create-1";
      const ownerResult = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: sharedKey, ...BASE_CREATE_REQUEST }
      });
      expect(ownerResult.ok).toBe(true);
      if (!ownerResult.ok) {
        throw new Error("test setup failed");
      }
      const ownerBlockId = ownerResult.externalBlockId;

      const staffReuse = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: STAFF_ADMIN,
        request: { idempotencyKey: sharedKey, ...BASE_CREATE_REQUEST }
      });
      expect(staffReuse).toEqual({ ok: false, reason: "forbidden" });

      const blockCount = db.sqlite
        .prepare(`SELECT COUNT(*) AS count FROM external_blocks`)
        .get() as { count: number };
      expect(blockCount.count).toBe(1);

      const idempotencyRow = db.sqlite
        .prepare(
          `SELECT target_id FROM idempotency_keys WHERE idempotency_key = ?`
        )
        .get(sharedKey) as { target_id: string };
      expect(idempotencyRow.target_id).toBe(ownerBlockId);
    } finally {
      db.sqlite.close();
    }
  });
});

describe("createAdminExternalBlock expired pending locks", () => {
  it("reclaims an expired pending slot_lock before creating the external block", async () => {
    const db = createMigratedSqliteD1();
    try {
      // 0067: the lock's owner reservation must exist first.
      seedLockOwnerReservation(db.sqlite, {
        id: "expired_pending_reservation", customerId: "lock-owner-customer", status: "pending_approval",
        startAt: BASE_CREATE_REQUEST.startAt, endAt: BASE_CREATE_REQUEST.endAt
      });
      db.sqlite
        .prepare(
          `INSERT INTO slot_locks (
             id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status, expires_at
           ) VALUES (
             'expired_pending_external_block_test', 'kyoto', 'resource_kyoto_calendar', ?,
             'reservation', 'expired_pending_reservation', 'pending', '2099-06-29T00:00:00.000Z'
           )`
        )
        .run(BASE_CREATE_REQUEST.startAt);

      const result = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: "ext-block-expired-pending-1", ...BASE_CREATE_REQUEST },
        now: () => Date.parse("2099-06-30T00:00:00.000Z")
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(
        db.sqlite
          .prepare(
            `SELECT owner_type, owner_id, lock_status, expires_at
             FROM slot_locks
             WHERE store_id = 'kyoto'
               AND resource_id = 'resource_kyoto_calendar'
               AND slot_at = ?`
          )
          .get(BASE_CREATE_REQUEST.startAt)
      ).toEqual({
        owner_type: "external_block",
        owner_id: result.externalBlockId,
        lock_status: "confirmed",
        expires_at: null
      });
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects an unexpired pending slot_lock and preserves the lock", async () => {
    const db = createMigratedSqliteD1();
    try {
      // 0067: the lock's owner reservation must exist first.
      seedLockOwnerReservation(db.sqlite, {
        id: "unexpired_pending_reservation", customerId: "lock-owner-customer", status: "pending_approval",
        startAt: BASE_CREATE_REQUEST.startAt, endAt: BASE_CREATE_REQUEST.endAt
      });
      db.sqlite
        .prepare(
          `INSERT INTO slot_locks (
             id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status, expires_at
           ) VALUES (
             'unexpired_pending_external_block_test', 'kyoto', 'resource_kyoto_calendar', ?,
             'reservation', 'unexpired_pending_reservation', 'pending', '2099-07-02T00:00:00.000Z'
           )`
        )
        .run(BASE_CREATE_REQUEST.startAt);

      const result = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: "ext-block-unexpired-pending-1", ...BASE_CREATE_REQUEST },
        now: () => Date.parse("2099-06-30T00:00:00.000Z")
      });

      expect(result).toEqual({ ok: false, reason: "slot_unavailable" });
      expect(
        db.sqlite
          .prepare(
            `SELECT owner_type, owner_id, lock_status, expires_at
             FROM slot_locks
             WHERE id = 'unexpired_pending_external_block_test'`
          )
          .get()
      ).toEqual({
        owner_type: "reservation",
        owner_id: "unexpired_pending_reservation",
        lock_status: "pending",
        expires_at: "2099-07-02T00:00:00.000Z"
      });
    } finally {
      db.sqlite.close();
    }
  });
});

describe("createAdminExternalBlock duration cap", () => {
  it("rejects external block longer than 2 days as invalid_time (DoS guard)", async () => {
    const db = createMigratedSqliteD1();
    try {
      const result = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: {
          idempotencyKey: "ext-block-duration-cap-1",
          storeId: BASE_CREATE_REQUEST.storeId,
          resourceId: BASE_CREATE_REQUEST.resourceId,
          startAt: "2099-07-01T01:00:00.000Z",
          endAt: "2099-07-05T01:00:00.000Z" // 4 days > 2 day cap
        }
      });
      expect(result).toEqual({ ok: false, reason: "invalid_time" });

      const blockCount = db.sqlite
        .prepare(`SELECT COUNT(*) AS count FROM external_blocks`)
        .get() as { count: number };
      expect(blockCount.count).toBe(0);
    } finally {
      db.sqlite.close();
    }
  });

  it("accepts external block exactly 2 days (boundary)", async () => {
    const db = createMigratedSqliteD1();
    try {
      const result = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: {
          idempotencyKey: "ext-block-duration-cap-2",
          storeId: BASE_CREATE_REQUEST.storeId,
          resourceId: BASE_CREATE_REQUEST.resourceId,
          startAt: "2099-07-01T01:00:00.000Z",
          endAt: "2099-07-03T01:00:00.000Z" // exactly 2 days
        }
      });
      expect(result.ok).toBe(true);
    } finally {
      db.sqlite.close();
    }
  });
});

describe("cancelAdminExternalBlock staff gate", () => {
  it("rejects staff before idempotency lookup, returning forbidden", async () => {
    const db = createMigratedSqliteD1();
    try {
      const created = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: "ext-block-owner-create-cancel-1", ...BASE_CREATE_REQUEST }
      });
      expect(created.ok).toBe(true);
      if (!created.ok) {
        throw new Error("test setup failed");
      }

      const result = await cancelAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: STAFF_ADMIN,
        externalBlockId: created.externalBlockId,
        request: {
          idempotencyKey: "ext-block-staff-cancel-1",
          reason: "テスト"
        }
      });
      expect(result).toEqual({ ok: false, reason: "forbidden" });

      const blockStatus = db.sqlite
        .prepare(`SELECT status FROM external_blocks WHERE id = ?`)
        .get(created.externalBlockId) as { status: string };
      expect(blockStatus.status).toBe("active");
    } finally {
      db.sqlite.close();
    }
  });

  it("rejects staff with forbidden when reusing owner's successful cancel idempotency key", async () => {
    const db = createMigratedSqliteD1();
    try {
      const created = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: "ext-block-create-share-cancel-1", ...BASE_CREATE_REQUEST }
      });
      expect(created.ok).toBe(true);
      if (!created.ok) {
        throw new Error("test setup failed");
      }

      const sharedCancelKey = "ext-block-shared-cancel-key-1";
      const ownerCancel = await cancelAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        externalBlockId: created.externalBlockId,
        request: { idempotencyKey: sharedCancelKey, reason: "予定変更" }
      });
      expect(ownerCancel.ok).toBe(true);

      const staffReuse = await cancelAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: STAFF_ADMIN,
        externalBlockId: created.externalBlockId,
        request: { idempotencyKey: sharedCancelKey, reason: "予定変更" }
      });
      expect(staffReuse).toEqual({ ok: false, reason: "forbidden" });
    } finally {
      db.sqlite.close();
    }
  });
});

describe("cancelAdminExternalBlock source ownership", () => {
  it.each([
    ["google_calendar", false], ["system_revert", false], ["minimo", false], ["minimo", true]
  ] as const)("rejects managed %s blocks (source changes during batch: %s) without cancellation effects", async (source, race) => {
    const db = createMigratedSqliteD1();
    try {
      const created = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: `source-create-${source}`, ...BASE_CREATE_REQUEST }
      });
      if (!created.ok) throw new Error("test setup failed");
      const changeSource = () => db.sqlite.prepare(`UPDATE external_blocks SET source=?,google_event_id='managed_event',minimo_reservation_id=?,minimo_staff_id=? WHERE id=?`)
        .run(source, source === "minimo" ? "booking" : null, source === "minimo" ? "staff" : null, created.externalBlockId);
      if (!race) changeSource();
      const cancelDb = race ? {
        prepare: (sql: string) => db.prepare(sql),
        batch: (statements: D1PreparedStatement[]) => {
          changeSource();
          return db.batch(statements);
        }
      } : db;

      const result = await cancelAdminExternalBlock({
        db: cancelDb as unknown as D1Database,
        admin: OWNER_ADMIN,
        externalBlockId: created.externalBlockId,
        request: { idempotencyKey: `source-cancel-${source}` }
      });
      expect(result).toEqual({ ok: false, reason: "invalid_transition" });
      expect(db.sqlite.prepare(`SELECT
        (SELECT status FROM external_blocks WHERE id=?) AS status,
        (SELECT COUNT(*) FROM slot_locks WHERE owner_id=?) AS locks,
        (SELECT COUNT(*) FROM slot_lock_history WHERE old_owner_id=? AND action='released') AS history,
        (SELECT COUNT(*) FROM calendar_sync_jobs WHERE owner_id=? AND google_action='delete') AS jobs,
        (SELECT COUNT(*) FROM audit_logs WHERE target_id=? AND action='admin_external_block_cancelled') AS audits,
        (SELECT COUNT(*) FROM idempotency_keys WHERE idempotency_key=?) AS idempotency`)
        .get(created.externalBlockId, created.externalBlockId, created.externalBlockId, created.externalBlockId, created.externalBlockId, `source-cancel-${source}`))
        .toEqual({ status: "active", locks: 12, history: 0, jobs: 0, audits: 0, idempotency: 0 });
    } finally {
      db.sqlite.close();
    }
  });
});

describe("external block idempotency batch failure (expired TTL)", () => {
  it("returns write_failed (not idempotency_in_progress) when an expired row collides on create", async () => {
    const db = createMigratedSqliteD1();
    try {
      // A crashed request's "started" row, already past its TTL relative to the clock below.
      db.sqlite
        .prepare(
          `
            INSERT INTO idempotency_keys (
              id, scope, idempotency_key, status, request_hash, expires_at
            ) VALUES (
              'ext_block_create_expired_1', 'admin_action',
              'ext-block-create-expired-1', 'started', 'stale-request-hash',
              '2099-06-29T00:00:00.000Z'
            )
          `
        )
        .run();

      const result = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: "ext-block-create-expired-1", ...BASE_CREATE_REQUEST },
        now: () => Date.parse("2099-06-30T00:00:00.000Z")
      });

      expect(result).toEqual({ ok: false, reason: "write_failed" });
      const counts = db.sqlite
        .prepare(
          `
            SELECT
              (SELECT COUNT(*) FROM external_blocks) AS blockCount,
              (SELECT COUNT(*) FROM idempotency_keys WHERE idempotency_key = 'ext-block-create-expired-1') AS idempotencyCount
          `
        )
        .get() as { blockCount: number; idempotencyCount: number };
      // Atomic rollback: no block written, only the pre-existing expired row remains.
      expect(counts).toEqual({ blockCount: 0, idempotencyCount: 1 });
    } finally {
      db.sqlite.close();
    }
  });

  it("returns write_failed (not idempotency_in_progress) when an expired row collides on cancel", async () => {
    const db = createMigratedSqliteD1();
    try {
      const created = await createAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        request: { idempotencyKey: "ext-block-cancel-setup-1", ...BASE_CREATE_REQUEST }
      });
      expect(created.ok).toBe(true);
      if (!created.ok) {
        throw new Error("test setup failed");
      }

      db.sqlite
        .prepare(
          `
            INSERT INTO idempotency_keys (
              id, scope, idempotency_key, status, request_hash, expires_at
            ) VALUES (
              'ext_block_cancel_expired_1', 'admin_action',
              'ext-block-cancel-expired-1', 'started', 'stale-request-hash',
              '2099-06-29T00:00:00.000Z'
            )
          `
        )
        .run();

      const result = await cancelAdminExternalBlock({
        db: db as unknown as D1Database,
        admin: OWNER_ADMIN,
        externalBlockId: created.externalBlockId,
        request: { idempotencyKey: "ext-block-cancel-expired-1", reason: "TTL期限切れ" },
        now: () => Date.parse("2099-06-30T00:00:00.000Z")
      });

      expect(result).toEqual({ ok: false, reason: "write_failed" });
      const state = db.sqlite
        .prepare(
          `
            SELECT
              (SELECT status FROM external_blocks WHERE id = ?) AS status,
              (SELECT COUNT(*) FROM idempotency_keys WHERE idempotency_key = 'ext-block-cancel-expired-1') AS idempotencyCount
          `
        )
        .get(created.externalBlockId) as { status: string; idempotencyCount: number };
      // Atomic rollback: block still active, only the pre-existing expired row remains.
      expect(state).toEqual({ status: "active", idempotencyCount: 1 });
    } finally {
      db.sqlite.close();
    }
  });
});

// Domain calls use the same persisted actor snapshot as authenticated routes.
const createMigratedSqliteD1 = () => {
  const db = createBaseD1();
  db.sqlite.exec("INSERT INTO admin_users(id,email,access_subject,role) VALUES ('admin_owner_1','admin_owner_1@example.test','admin_owner_1','owner'), ('admin_system_1','admin_system_1@example.test','admin_system_1','system_admin')");
  return db;
};
