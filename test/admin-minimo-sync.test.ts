import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import type { AdminUser } from "../src/admin/access";
import { getAdminMinimoStatus, recoverAdminMinimoSync } from "../src/admin/minimo-sync";
import { MINIMO_STORE_IDS } from "../src/minimo/config";
import { runMinimoSync } from "../src/minimo/sync";
import { claimStoreLease } from "../src/minimo/state";
import { createMinimoFixture } from "./helpers/minimo";
import { createAccessJwksFetchMock, createAccessJwtFixture, insertAdminUser } from "./helpers/admin-access";

const admin: AdminUser = { id: "minimo-operator", email: "operator@example.test", role: "system_admin",
  staff_member_id: null, store_id: null };

async function fixture() {
  const f = createMinimoFixture("apply");
  f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
  insertAdminUser(f.db, { id: admin.id, email: admin.email, accessSubject: "minimo-operator", role: admin.role });
  const input = { ...f, db: f.db as unknown as D1Database, admin };
  await runMinimoSync(input);
  return { f, input };
}

async function status(input: Parameters<typeof getAdminMinimoStatus>[0]) {
  const result = await getAdminMinimoStatus(input);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

describe("Minimo operator recovery", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("exposes status and confirmed recovery through the authenticated admin API", async () => {
    const { f } = await fixture();
    vi.spyOn(Date, "now").mockImplementation(f.now);
    const issuer = "https://minimo-test.cloudflareaccess.com";
    const auth = createAccessJwtFixture({ issuer, audience: "minimo-admin", keyId: "minimo-admin-key",
      claims: { email: admin.email, sub: "minimo-operator" } });
    vi.stubGlobal("fetch", createAccessJwksFetchMock(issuer, auth.jwk));
    f.db.sqlite.exec("UPDATE minimo_sync_state SET paused_reason = 'forbidden'");
    const app = createApp();
    const env = { ...f.env, DB: f.db, ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: "minimo-admin" };
    const headers = { "Cf-Access-Jwt-Assertion": auth.token, "Content-Type": "application/json" };
    const response = await app.request("/api/admin/sync/minimo", { headers }, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json() as { stores: { token: string }[] };
    const request = { action: "resume", storeId: "kyoto", expectedToken: body.stores[0].token, confirm: true };
    const recovered = await app.request("/api/admin/sync/minimo/recover", { method: "POST", headers, body: JSON.stringify(request) }, env);
    expect(recovered.status).toBe(200);
    for (const role of ["staff", "owner"]) {
      f.db.sqlite.prepare("UPDATE admin_users SET role = ? WHERE id = ?").run(role, admin.id);
      expect((await app.request("/api/admin/sync/minimo", { headers }, env)).status).toBe(403);
      expect((await app.request("/api/admin/sync/minimo/recover", { method: "POST", headers, body: JSON.stringify(request) }, env)).status).toBe(403);
    }
    f.db.sqlite.close();
  });

  it("reconciles an uncertain write only after cooldown and a matching read-back, without posting availability", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'pending'");
    const day = (await status(input)).stores[0].days[0];
    const request = { action: "reconcile", storeId: "kyoto", date: day.date, expectedToken: day.token, confirm: true };
    const count = f.requests.length;
    expect(await recoverAdminMinimoSync({ ...input, request })).toMatchObject({ ok: false, reason: "minimo_cooldown" });
    expect(f.requests).toHaveLength(count);
    f.advance(31 * 60_000);
    expect(await recoverAdminMinimoSync({ ...input, request })).toMatchObject({ ok: true });
    expect(f.requests.slice(count)).toEqual([
      { salon: "salon-kyoto", path: "/api/v1/salontool/accounts", method: "GET" },
      { salon: "salon-kyoto", path: "/api/v1/salontool/schedule", method: "GET" }
    ]);
    expect((await status(input)).stores[0].days).toEqual([]);
    expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get()).toEqual({ n: 1 });
    f.db.sqlite.close();
  });

  it("does not claim reopening rights from a matching manual closure after an uncertain POST", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec(`UPDATE minimo_schedule_state SET status='pending', pending_snapshot_json=snapshot_json,
      pending_owned_json=owned_json, owned_json='{}'`);
    f.advance(31 * 60_000);
    const day = (await status(input)).stores[0].days[0];
    expect(await recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
      expectedToken: day.token, confirm: true } })).toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT status, owned_json FROM minimo_schedule_state").get())
      .toEqual({ status: "verified", owned_json: "{}" });
    f.db.sqlite.close();
  });

  it("reconciles a pending write that never reached Minimo without discarding the ownership it kept", async () => {
    const { f, input } = await fixture();
    const owned = f.db.sqlite.prepare("SELECT owned_json FROM minimo_schedule_state").get();
    expect(owned).toEqual({ owned_json: JSON.stringify({ "artist-kyoto": ["2026-09-29T04:00:00.000Z"] }) });
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'");
    f.advance(31 * 60_000);
    // The store lease is lost right after the pending marker, so the reopening POST is never sent.
    let stolen = false;
    const db = { prepare: f.db.prepare.bind(f.db), batch: async (statements: D1PreparedStatement[]) => {
      const result = await f.db.batch(statements);
      if (!stolen && f.db.sqlite.prepare("SELECT 1 FROM minimo_schedule_state WHERE status = 'pending'").get()) {
        stolen = true;
        f.advance(91_000);
        await claimStoreLease(input.db, "kyoto", [f.accounts[0].staff[0].resourceId], f.now());
      }
      return result;
    } } as unknown as D1Database;
    expect((await runMinimoSync({ ...input, db })).stores[0].error).toBe("minimo_lease_lost");
    expect(f.db.sqlite.prepare("SELECT status, owned_json FROM minimo_schedule_state").get())
      .toEqual({ status: "pending", ...owned });
    f.advance(91_000);
    const day = (await status(input)).stores[0].days[0];
    expect(await recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
      expectedToken: day.token, confirm: true } })).toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT status, owned_json FROM minimo_schedule_state").get()).toEqual({ status: "verified", ...owned });
    // Kept ownership lets the next run reopen the slot it closed.
    f.advance(31 * 60_000);
    await runMinimoSync(input);
    expect(f.remote.get("salon-kyoto:2026-09-29")).toEqual(["2026-09-29 13:00:00", "2026-09-29 16:00:00"]);
    f.db.sqlite.close();
  });

  it("reconciles a write that never landed against the schedule before it, also on a day that owns nothing", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'");
    f.advance(31 * 60_000);
    await runMinimoSync(input);
    // A stylist opens 18:00, which no sweep has saved yet when the next close does not reach Minimo.
    f.remote.set("salon-kyoto:2026-09-29", ["2026-09-29 13:00:00", "2026-09-29 16:00:00", "2026-09-29 18:00:00"]);
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'active' WHERE source = 'admin_block'");
    f.answerPosts("200-not-applied");
    f.advance(31 * 60_000);
    expect((await runMinimoSync(input)).stores[0].error).toBe("minimo_write_unverified");
    f.advance(31 * 60_000);
    const day = (await status(input)).stores[0].days[0];
    expect(await recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
      expectedToken: day.token, confirm: true } })).toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT status, owned_json FROM minimo_schedule_state").get())
      .toEqual({ status: "verified", owned_json: "{}" });
    f.db.sqlite.close();
  });

  it.each(["verified", "blocked"])("adopts a %s day's write that landed although its read-back differed", async (kind) => {
    const { f, input } = await fixture();
    const before = f.db.sqlite.prepare("SELECT snapshot_json, owned_json FROM minimo_schedule_state").get() as Record<string, string>;
    if (kind === "verified") {
      // The owned 13:00 reopens once nothing local occupies it.
      f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'");
    } else {
      // A stylist opens 18:00 and a local booking takes 16:00: the blocked day closes 16:00 only.
      f.remote.set("salon-kyoto:2026-09-29", ["2026-09-29 16:00:00", "2026-09-29 18:00:00"]);
      f.db.sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
        VALUES ('later-kyoto', 'kyoto', ?, 'admin_block', '2026-09-29T07:00:00.000Z', '2026-09-29T08:00:00.000Z', 'active')`)
        .run(f.accounts[0].staff[0].resourceId);
    }
    // The POST applies, but the read-back shows one extra slot once.
    let posted = false;
    const fetchImpl: typeof fetch = async (url, init) => {
      const response = await f.fetchImpl(url, init);
      if (!new URL(String(url)).pathname.endsWith("/schedule")) return response;
      if (init?.method === "POST") posted = true;
      else if (posted) {
        posted = false;
        const body = await response.json() as { entries: { schedule: string[] }[] };
        body.entries[0].schedule.push("2026-09-29 19:00:00");
        return Response.json(body);
      }
      return response;
    };
    f.advance(31 * 60_000);
    expect((await runMinimoSync({ ...input, fetchImpl })).stores[0].error).toBe("minimo_write_unverified");
    f.advance(31 * 60_000);
    const day = (await status(input)).stores[0].days[0];
    expect(await recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
      expectedToken: day.token, confirm: true } })).toMatchObject({ ok: true });
    const row = f.db.sqlite.prepare("SELECT status, snapshot_json, owned_json FROM minimo_schedule_state").get();
    // The planned ownership applies to a verified day; a blocked day keeps its reviewed baseline for a later reconcile.
    expect(row).toEqual(kind === "verified" ? expect.objectContaining({ status: "verified", owned_json: "{}" })
      : { status: "blocked", ...before });
    f.db.sqlite.close();
  });

  it("verifies a pending day by its open slots when only a Minimo reservation changed", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'pending'");
    const owned = f.db.sqlite.prepare("SELECT owned_json FROM minimo_schedule_state").get();
    // The day's booking moves to negotiation: its reservation changes, the open slots do not.
    f.booking("10:00", 3);
    f.advance(31 * 60_000);
    const day = (await status(input)).stores[0].days[0];
    expect(await recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
      expectedToken: day.token, confirm: true } })).toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT status, owned_json FROM minimo_schedule_state").get()).toEqual({ status: "verified", ...owned });
    f.db.sqlite.close();
  });

  it("releases a held day with its rights although a start has begun and left the list since", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'blocked'");
    const owned = f.db.sqlite.prepare("SELECT owned_json FROM minimo_schedule_state").get();
    expect(owned).not.toEqual({ owned_json: "{}" });
    // 16:05 in Japan: the open 16:00 start has begun.
    f.advance(Date.parse("2026-09-29T07:05:00Z") - f.now());
    f.remote.set("salon-kyoto:2026-09-29", []);
    const day = (await status(input)).stores[0].days[0];
    expect(await recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
      expectedToken: day.token, confirm: true } })).toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT status, owned_json FROM minimo_schedule_state").get()).toEqual({ status: "verified", ...owned });
    f.db.sqlite.close();
  });

  it("lists unresolved days from today on, so stale past rows cannot push a current day past the cap", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'pending'");
    // 400 blocked days from 2025: the sweep never visits a past date again, so nothing resolves them.
    const stale = f.db.sqlite.prepare(`INSERT INTO minimo_schedule_state (store_id, date, snapshot_json, owned_json, status, updated_at)
      VALUES ('kyoto', ?, '{}', '{}', 'blocked', '2025-01-01T00:00:00.000Z')`);
    for (let day = 0; day < 400; day += 1) stale.run(new Date(Date.parse("2025-01-01T00:00:00Z") + day * 86_400_000).toISOString().slice(0, 10));
    const result = await status(input);
    expect(result.truncated).toBe(false);
    expect(result.stores[0].days.map((day) => day.date)).toEqual(["2026-09-29"]);
    f.db.sqlite.close();
  });

  it("reserves only the store's next outbound attempt, so inbound keeps its cadence after a reconcile", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'pending'");
    f.advance(31 * 60_000);
    const before = f.db.sqlite.prepare("SELECT next_attempt_at FROM minimo_sync_state").get();
    const day = (await status(input)).stores[0].days[0];
    expect(await recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
      expectedToken: day.token, confirm: true } })).toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT next_attempt_at, next_outbound_at FROM minimo_sync_state").get())
      .toEqual({ ...before, next_outbound_at: new Date(f.now() + 30 * 60_000).toISOString() });
    f.booking("11:00");
    f.advance(11 * 60_000);
    expect((await runMinimoSync(input)).stores[0]).toMatchObject({ updated: 1 });
    f.db.sqlite.close();
  });

  it("requires explicit ownership relinquishment for divergence and retains every remote closure", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'blocked'");
    const day = (await status(input)).stores[0].days[0];
    f.remote.set(`salon-kyoto:${day.date}`, []);
    f.db.sqlite.exec("UPDATE minimo_sync_state SET session_expires_at = '2000-01-01'");
    f.advance(31 * 60_000);
    const request = { action: "reconcile", storeId: "kyoto", date: day.date, expectedToken: day.token, confirm: true };
    expect(await recoverAdminMinimoSync({ ...input, request })).toMatchObject({ ok: false, reason: "minimo_remote_changed" });
    expect(await recoverAdminMinimoSync({ ...input, request })).toMatchObject({ ok: false, reason: "minimo_cooldown" });
    expect(await recoverAdminMinimoSync({ ...input, request: { ...request, discardOwnership: true } })).toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT owned_json FROM minimo_schedule_state WHERE date = ?").get(day.date)).toEqual({ owned_json: "{}" });
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'");
    const count = f.requests.length;
    f.advance(31 * 60_000);
    await runMinimoSync(input);
    expect(f.requests.slice(count).every((request) => request.method === "GET")).toBe(true);
    expect(f.remote.get(`salon-kyoto:${day.date}`)).toEqual([]);
    expect(f.requests.filter((request) => request.path === "/salontool/login" && request.method === "POST")).toHaveLength(2);
    f.db.sqlite.close();
  });

  it("accepts Minimo's schedule for one held day after another and leaves the sweep where it is", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec(`UPDATE minimo_schedule_state SET status = 'blocked';
      INSERT INTO minimo_schedule_state (store_id, date, snapshot_json, owned_json, status, updated_at)
      VALUES ('kyoto', '2026-09-30', '{"date":"2026-09-30","entries":[]}', '{}', 'blocked', '2026-09-29T00:00:00.000Z')`);
    // A sweep that stopped half way, with an earlier day's error.
    f.db.sqlite.exec("UPDATE minimo_sync_state SET next_date = '2026-09-30', sweep_error = 'minimo_staff_missing'");
    const sweep = () => f.db.sqlite.prepare("SELECT next_outbound_at, last_attempt_at, next_date, sweep_error FROM minimo_sync_state").get() as { next_outbound_at: string };
    const before = sweep();
    expect(Date.parse(before.next_outbound_at)).toBeGreaterThan(f.now());
    f.advance(60_000);
    const accept = async () => {
      const day = (await status(input)).stores[0].days[0];
      return recoverAdminMinimoSync({ ...input, request: { action: "reconcile", storeId: "kyoto", date: day.date,
        expectedToken: day.token, discardOwnership: true, confirm: true } });
    };
    expect(await accept()).toMatchObject({ ok: true });
    // Minimo's own waiting time still counts.
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET next_attempt_at = ?").run(new Date(f.now() + 1).toISOString());
    expect(await accept()).toMatchObject({ ok: false, reason: "minimo_cooldown" });
    f.advance(1);
    expect(await accept()).toMatchObject({ ok: true });
    expect((await status(input)).stores[0].days).toEqual([]);
    expect(sweep()).toEqual(before);
    f.db.sqlite.close();
  });

  it("shows safe state and explicitly resumes a provider hold without HTTP or shortening cooldown", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec(`UPDATE minimo_sync_state SET paused_reason = 'forbidden', last_error = 'forbidden',
      rate_limited_until = '2030-01-01T00:00:00.000Z'`);
    const before = await status(input);
    expect(JSON.stringify(before)).not.toMatch(/synthetic-|password|session_ciphertext|salon-kyoto/);
    expect(before.stores[0]).toMatchObject({ storeId: "kyoto", pausedReason: "forbidden" });
    const fetchImpl = vi.fn();
    const request = { action: "resume", storeId: "kyoto", expectedToken: before.stores[0].token, confirm: true };
    expect(await recoverAdminMinimoSync({ ...input, fetchImpl, request })).toMatchObject({ ok: true });
    expect(fetchImpl).not.toHaveBeenCalled();
    const after = await status(input);
    expect(after.stores[0]).toMatchObject({ pausedReason: null, nextAttemptAt: before.stores[0].nextAttemptAt,
      rateLimitedUntil: "2030-01-01T00:00:00.000Z" });
    expect(await recoverAdminMinimoSync({ ...input, fetchImpl, request })).toMatchObject({ ok: false });
    expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'minimo_sync_resume'").get()).toEqual({ n: 1 });
    f.db.sqlite.close();
  });

  it.each(["staff", "owner"] as const)("rejects %s at the service boundary before reading state or making requests", async (role) => {
    const db = {} as D1Database;
    const env = { MINIMO_SYNC_MODE: "off" };
    const fetchImpl = vi.fn();
    expect(await getAdminMinimoStatus({ db, env, admin: { ...admin, role } })).toEqual({ ok: false, reason: "forbidden" });
    expect(await recoverAdminMinimoSync({ db, env, admin: { ...admin, role }, request: {}, fetchImpl }))
      .toEqual({ ok: false, reason: "forbidden" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts a recovery request for every store the configuration supports", async () => {
    const { f, input } = await fixture();
    for (const storeId of MINIMO_STORE_IDS) {
      expect(await recoverAdminMinimoSync({ ...input, request: { action: "resume", storeId, expectedToken: "a".repeat(64), confirm: true } }))
        .not.toMatchObject({ reason: "invalid_request" });
    }
    f.db.sqlite.close();
  });

  it.each([{}, { action: "resume", storeId: "kyoto", expectedToken: "a".repeat(64), confirm: false },
    { action: "reconcile", storeId: "other", expectedToken: "a".repeat(64), confirm: true, date: "2026-09-29" },
    { action: "resume", storeId: "kyoto", expectedToken: "a".repeat(64), confirm: true, extra: true }])
  ("rejects invalid or unconfirmed recovery before database access: %j", async (request) => {
    expect(await recoverAdminMinimoSync({ db: {} as D1Database, admin, env: {}, request }))
      .toEqual({ ok: false, reason: "invalid_request" });
  });

  it.each(["revoked", "changed", "runner_lost", "inbound_changed", "rate_limit_changed", "cursor_changed"])("rolls back recovery and audit when %s before the write batch", async (race) => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_sync_state SET paused_reason = 'forbidden'");
    const before = (await status(input)).stores[0];
    const db = { prepare: f.db.prepare.bind(f.db), batch: async (statements: D1PreparedStatement[]) => {
      if (race === "revoked") f.db.sqlite.prepare("UPDATE admin_users SET active = 0 WHERE id = ?").run(admin.id);
      if (race === "changed") f.db.sqlite.exec("UPDATE minimo_sync_state SET paused_reason = 'challenge'");
      if (race === "runner_lost") f.db.sqlite.exec("UPDATE job_leases SET locked_by = 'replacement' WHERE lease_key = 'minimo:runner'");
      if (race === "inbound_changed") f.db.sqlite.exec("UPDATE minimo_sync_state SET last_inbound_success_at = '2030-01-01'");
      if (race === "rate_limit_changed") f.db.sqlite.exec("UPDATE minimo_sync_state SET rate_limited_until = '2030-01-01'");
      if (race === "cursor_changed") f.db.sqlite.exec("UPDATE minimo_sync_state SET next_inbound_id = 'changed'");
      return f.db.batch(statements);
    } } as unknown as D1Database;
    expect(await recoverAdminMinimoSync({ ...input, db, request: {
      action: "resume", storeId: "kyoto", expectedToken: before.token, confirm: true
    } })).toMatchObject({ ok: false, reason: race === "revoked" ? "forbidden" : "write_failed" });
    expect((await status(input)).stores[0].pausedReason).toBe(race === "changed" ? "challenge" : "forbidden");
    expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'minimo_sync_resume'").get()).toEqual({ n: 0 });
    f.db.sqlite.close();
  });

  it("keeps a committed resume and frees the runner lease when the store lease release fails", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_sync_state SET paused_reason = 'forbidden'");
    const before = (await status(input)).stores[0];
    const release = "UPDATE job_leases SET locked_until = ? WHERE lease_key = ? AND locked_by = ?";
    const db = { batch: f.db.batch.bind(f.db), prepare: (sql: string) => sql === release
      ? { bind: (...args: unknown[]) => ({ run: async () => {
        if (args[1] === "minimo:kyoto") throw new Error("D1_ERROR: Network connection lost.");
        return f.db.prepare(sql).bind(...args).run();
      } }) }
      : f.db.prepare(sql) } as unknown as D1Database;
    await expect(recoverAdminMinimoSync({ ...input, db,
      request: { action: "resume", storeId: "kyoto", expectedToken: before.token, confirm: true } })).resolves.toMatchObject({ ok: true });
    expect(f.db.sqlite.prepare("SELECT locked_until FROM job_leases WHERE lease_key = 'minimo:runner'").get())
      .toEqual({ locked_until: new Date(f.now()).toISOString() });
    f.db.sqlite.close();
  });

  it("refuses a competing recovery while the runner owns its lease", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_sync_state SET paused_reason = 'challenge'");
    const before = (await status(input)).stores[0];
    await claimStoreLease(input.db, "runner", [], f.now());
    expect(await recoverAdminMinimoSync({ ...input, request: {
      action: "resume", storeId: "kyoto", expectedToken: before.token, confirm: true
    } })).toMatchObject({ ok: false, reason: "minimo_busy" });
    f.db.sqlite.close();
  });

  it("rejects a changed day at commit and an inactive staff mapping before HTTP", async () => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'pending'");
    const day = (await status(input)).stores[0].days[0];
    f.advance(31 * 60_000);
    const request = { action: "reconcile", storeId: "kyoto", date: day.date, expectedToken: day.token, confirm: true };
    const fetchImpl: typeof fetch = async (url, init) => {
      const response = await f.fetchImpl(url, init);
      f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'blocked'");
      return response;
    };
    expect(await recoverAdminMinimoSync({ ...input, fetchImpl, request })).toMatchObject({ ok: false, reason: "write_failed" });
    expect((await status(input)).stores[0].days[0].status).toBe("blocked");
    expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'minimo_sync_reconcile'").get()).toEqual({ n: 0 });
    f.advance(31 * 60_000);
    f.db.sqlite.prepare("UPDATE store_resources SET active = 0 WHERE id = ?").run(f.accounts[0].staff[0].resourceId);
    const blockedFetch = vi.fn();
    const token = (await status(input)).stores[0].days[0].token;
    expect(await recoverAdminMinimoSync({ ...input, fetchImpl: blockedFetch, request: { ...request, expectedToken: token } }))
      .toMatchObject({ ok: false, reason: "write_failed" });
    expect(blockedFetch).not.toHaveBeenCalled();
    f.db.sqlite.close();
  });

  it.each(["forbidden", "rate_limited"])("persists a %s response during read-back and stops later runs", async (code) => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'pending'");
    const day = (await status(input)).stores[0].days[0];
    f.advance(31 * 60_000);
    const fetchImpl = vi.fn(async () => new Response(null, {
      status: code === "forbidden" ? 403 : 429, headers: { "Retry-After": "7200" }
    }));
    expect(await recoverAdminMinimoSync({ ...input, fetchImpl, request: {
      action: "reconcile", storeId: "kyoto", date: day.date, expectedToken: day.token, confirm: true
    } })).toMatchObject({ ok: false, reason: code === "rate_limited" ? "rate_limited" : "minimo_provider_error", providerReason: code });
    // The stop must come from the persisted state, not only from the next run's own request count.
    const stored = (await status(input)).stores[0];
    if (code === "rate_limited") expect(stored.rateLimitedUntil).toBe(new Date(f.now() + 7_200_000).toISOString());
    else expect(stored).toMatchObject({ rateLimitedUntil: null, pausedReason: "forbidden" });
    f.advance(31 * 60_000);
    await runMinimoSync({ ...input, fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await status(input)).stores[0].days[0].status).toBe("pending");
    f.db.sqlite.close();
  });

  it.each(["off", "preview"])("does not contact Minimo to reconcile when mode is %s", async (mode) => {
    const { f, input } = await fixture();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'pending'");
    const day = (await status(input)).stores[0].days[0];
    f.advance(31 * 60_000);
    const fetchImpl = vi.fn();
    expect(await recoverAdminMinimoSync({ ...input, fetchImpl, env: { ...f.env, MINIMO_SYNC_MODE: mode }, request: {
      action: "reconcile", storeId: "kyoto", date: day.date, expectedToken: day.token, confirm: true
    } })).toMatchObject({ ok: false, reason: "minimo_disabled" });
    expect(fetchImpl).not.toHaveBeenCalled();
    f.db.sqlite.close();
  });
});
