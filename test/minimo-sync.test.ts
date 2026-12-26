import { describe, expect, it, vi } from "vitest";
import { getAdminMinimoStatus } from "../src/admin/minimo-sync";
import { runMinimoSync } from "../src/minimo/sync";
import { minimoConnectionHash } from "../src/minimo/state";
import { claimStoreLease, recordMinimoLocalFailure } from "../src/minimo/state";
import { addMemo, createMinimoFixture as fixture } from "./helpers/minimo";

/** The run's results for all four configured stores, so a check over each one cannot pass on a short or empty list. */
function allStores<T extends { storeId: string }>(result: { stores: T[] }): T[] {
  expect(result.stores.map((store) => store.storeId)).toEqual(["kyoto", "osaka", "nagoya", "wakayama"]);
  return result.stores;
}

/** How many writes (POSTs to the API) the fixture's salon for kyoto has received. */
function kyotoPosts(f: ReturnType<typeof fixture>): number {
  return f.requests.filter((request) => request.salon === "salon-kyoto" && request.method === "POST" && request.path.includes("/api/")).length;
}

/** How many menu reads the fixture's salons have received: an outbound pass reads one per stylist. */
function menuReads(f: ReturnType<typeof fixture>): number {
  return f.requests.filter((request) => request.path.endsWith("/recruitment/menus")).length;
}

function slowDatabase(f: ReturnType<typeof fixture>): D1Database {
  let previousCursor: string | null = null;
  return {
    prepare: f.db.prepare.bind(f.db),
    batch: async (statements: D1PreparedStatement[]) => {
      const result = await f.db.batch(statements);
      const row = f.db.sqlite.prepare("SELECT next_date FROM minimo_sync_state WHERE store_id = 'kyoto'")
        .get() as { next_date: string | null } | undefined;
      if (row?.next_date && row.next_date !== previousCursor) {
        previousCursor = row.next_date;
        f.advance(6000);
      }
      return result;
    }
  } as unknown as D1Database;
}

/**
 * Kyoto with three mapped stylists, outbound every 10 minutes and inbound every 20, so a second run is outbound alone with the
 * store's whole 180 seconds. `serve` answers as the salon would for all three.
 */
function threeStylists(f: ReturnType<typeof fixture>) {
  f.db.sqlite.exec(`INSERT INTO store_resources (id, store_id, name, resource_type) VALUES
    ('resource_kyoto_second', 'kyoto', 'Second calendar', 'staff_calendar'),
    ('resource_kyoto_third', 'kyoto', 'Third calendar', 'staff_calendar')`);
  const staff = [f.accounts[0].staff[0], ...["second", "third"].map((name) =>
    ({ rimaUserId: `artist-kyoto-${name}`, resourceId: `resource_kyoto_${name}`, maxDurationMinutes: 90 }))];
  f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([{ ...f.accounts[0], staff, intervalMinutes: 10, inboundIntervalMinutes: 20 }]);
  const serve: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/staffs")) return Response.json({ staffs: staff.map((item) => ({ staff_id: item.rimaUserId })) });
    const response = await f.fetchImpl(input, init);
    if (!url.pathname.endsWith("/schedule") || init?.method !== "GET") return response;
    const body = await response.json() as { entries: unknown[] };
    for (const item of staff.slice(1)) body.entries.push({ staff: { rima_user_id: item.rimaUserId }, schedule: [], reservation: [] });
    return Response.json(body);
  };
  return { staff, serve };
}

describe("Minimo four-store synchronization", () => {
  it("imports a change on the ten-minute inbound cadence and confirms missing daily cancellations through detail", async () => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    f.advance(11 * 60_000);
    f.booking("11:00");
    const changed = await runMinimoSync({ ...f, db });
    expect(allStores(changed).every(store => store.updated === 1)).toBe(true);
    f.advance(11 * 60_000);
    f.booking("11:00", 12, false);
    const cancelled = await runMinimoSync({ ...f, db });
    expect(allStores(cancelled).every(store => store.cancelled === 1)).toBe(true);
    expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM slot_locks").get()).toEqual({ n: 0 });
    f.db.sqlite.close();
  });

  it("keeps each phase's interval on the ten-minute cron although runs take time and a tick starts late", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    const start = f.now();
    // Every request takes two seconds, so each phase sets its next due time some seconds after its tick.
    const fetchImpl: typeof fetch = async (input, init) => {
      f.advance(2000);
      return f.fetchImpl(input, init);
    };
    // The first tick starts five seconds late; the next three start on time, ten minutes apart.
    for (const offset of [5000, 10 * 60_000, 20 * 60_000, 30 * 60_000]) {
      f.advance(start + offset - f.now());
      await runMinimoSync({ ...f, db, fetchImpl });
    }
    const count = (suffix: string) => f.requests.filter((request) => request.path.endsWith(suffix)).length;
    // Inbound (every 10 minutes) ran on every tick, and outbound (every 30 minutes) on the first and the last.
    expect(count("/staffs")).toBe(4);
    expect(count("/recruitment/menus")).toBe(2);
    f.db.sqlite.close();
  });

  it("measures a phase's due allowance from the tick, so a store checked late in it does not run early", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify(f.accounts.slice(0, 2));
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    f.advance(10 * 60_000);
    // Osaka's inbound falls due ten seconds after this tick's run length; kyoto, checked first, takes 20 seconds.
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET next_inbound_at = ? WHERE store_id = 'osaka'")
      .run(new Date(f.now() + 190_000).toISOString());
    const fetchImpl: typeof fetch = async (input, init) => {
      f.advance(5000);
      return f.fetchImpl(input, init);
    };
    const osaka = () => f.requests.filter((request) => request.salon === "salon-osaka").length;
    const before = osaka();
    const tick = f.now();
    await runMinimoSync({ ...f, db, fetchImpl });
    // The premise: kyoto took longer than the ten seconds osaka's due time lies beyond the run length.
    expect(f.now() - tick).toBeGreaterThan(10_000);
    expect(osaka()).toBe(before);
    // The next tick runs it.
    f.advance(10 * 60_000);
    await runMinimoSync({ ...f, db });
    expect(osaka()).toBeGreaterThan(before);
    f.db.sqlite.close();
  });

  it.each([[0, true], [1000, false]])("handles an inbound phase due the run's three-minute allowance plus %i ms", async (late, runs) => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    f.advance(10 * 60_000);
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET next_inbound_at = ?")
      .run(new Date(f.now() + 180_000 + late).toISOString());
    const staffRequests = () => f.requests.filter((request) => request.path.endsWith("/staffs")).length;
    const before = staffRequests();
    await runMinimoSync({ ...f, db });
    expect(staffRequests() - before).toBe(runs ? 1 : 0);
    f.db.sqlite.close();
  });

  it.each([[0, true], [1000, false]])("handles an outbound phase due the run's three-minute allowance plus %i ms although inbound took time", async (late, runs) => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    f.advance(10 * 60_000);
    // The allowance is measured from the tick, not from when the outbound phase starts after the slower inbound one.
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET next_outbound_at = ?")
      .run(new Date(f.now() + 180_000 + late).toISOString());
    const slow: typeof fetch = async (input, init) => {
      f.advance(2000);
      return f.fetchImpl(input, init);
    };
    const before = menuReads(f);
    const tick = f.now();
    await runMinimoSync({ ...f, db, fetchImpl: slow });
    expect(f.now() - tick).toBeGreaterThan(late);
    expect(menuReads(f) - before).toBe(runs ? 1 : 0);
    f.db.sqlite.close();
  });

  it("counts an inbound local failure's retry from the run's start, not from when the run stopped", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.db.sqlite.prepare("UPDATE store_resources SET active = 0 WHERE id = ?").run(f.accounts[0].staff[0].resourceId);
    // Every statement takes a second, so the run stops well after it started.
    const db = { prepare: (sql: string) => { f.advance(1000); return f.db.prepare(sql); }, batch: f.db.batch.bind(f.db) } as unknown as D1Database;
    const start = f.now();
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ outcome: "attention", error: "minimo_resource_invalid" });
    expect(f.now()).toBeGreaterThan(start);
    // The fixture's inbound interval is ten minutes.
    expect(f.db.sqlite.prepare("SELECT next_inbound_at FROM minimo_sync_state WHERE store_id = 'kyoto'").get())
      .toEqual({ next_inbound_at: new Date(start + 10 * 60_000).toISOString() });
    f.db.sqlite.close();
  });

  it.each(["completes its sweep", "stops on a local error"])(
    "counts the outbound interval from the run's start when a late, long run %s, so the next tick still runs it", async (ending) => {
      const f = fixture("apply");
      f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([{ ...f.accounts[0], intervalMinutes: 10 }]);
      f.db.sqlite.exec("UPDATE store_settings SET booking_window_days = 77 WHERE store_id = 'kyoto'");
      const db = f.db as unknown as D1Database;
      // A first run writes the whole window, so a later sweep reads each of its 78 days once.
      await runMinimoSync({ ...f, db });
      const tick = f.now() + 10 * 60_000;
      const slow: typeof fetch = async (input, init) => {
        f.advance(2000);
        // The sweep's last day no longer lists the mapped stylist: a local error.
        if (ending !== "completes its sweep" && new URL(String(input)).searchParams.get("date") === "2026-12-15") {
          return Response.json({ entries: [] });
        }
        return f.fetchImpl(input, init);
      };
      // The next run starts 15 seconds after its tick and, at two seconds a request, ends 168 seconds later.
      f.advance(tick + 15_000 - f.now());
      expect((await runMinimoSync({ ...f, db, fetchImpl: slow })).stores[0]).toMatchObject(ending === "completes its sweep"
        ? { outcome: "complete" } : { outcome: "attention", error: "minimo_staff_missing" });
      expect(f.now() - tick).toBe(183_000);
      const due = f.db.sqlite.prepare("SELECT next_inbound_at, next_outbound_at FROM minimo_sync_state").get();
      // The tick after it starts on time, one interval later.
      f.advance(tick + 10 * 60_000 - f.now());
      await runMinimoSync({ ...f, db });
      expect(menuReads(f)).toBe(3);
      // Both phases count their interval from the late run's start.
      const next = new Date(tick + 15_000 + 10 * 60_000).toISOString();
      expect(due).toEqual({ next_inbound_at: next, next_outbound_at: next });
      f.db.sqlite.close();
    });

  it.each([403, 429])("stops this run on HTTP %i even if restriction persistence fails", async status => {
    const f = fixture("apply");
    f.db.sqlite.exec(`CREATE TRIGGER reject_minimo_failure BEFORE UPDATE OF consecutive_failures ON minimo_sync_state
      WHEN NEW.consecutive_failures > OLD.consecutive_failures BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
    const apiRequests: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).includes("/api/")) {
        apiRequests.push(String(input));
        return new Response(null, { status, headers: { "Retry-After": "3600" } });
      }
      return f.fetchImpl(input, init);
    };
    const result = await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(result.stores[0]).toMatchObject({ outcome: "failed", error: status === 403 ? "forbidden" : "rate_limited" });
    expect(apiRequests).toHaveLength(1);
    f.db.sqlite.close();
  });

  it("retains restriction evidence when staff mapping becomes inactive during an HTTP request", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).includes("/api/")) {
        f.db.sqlite.prepare("UPDATE store_resources SET active = 0 WHERE id = ?").run(f.accounts[0].staff[0].resourceId);
        return new Response(null, { status: 403 });
      }
      return f.fetchImpl(input, init);
    };
    await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(f.db.sqlite.prepare("SELECT paused_reason FROM minimo_sync_state").get()).toEqual({ paused_reason: "forbidden" });
    f.db.sqlite.exec("UPDATE store_resources SET active = 1");
    f.advance(7 * 60 * 60_000);
    const forbiddenFetch = vi.fn();
    await runMinimoSync({ ...f, fetchImpl: forbiddenFetch, db: f.db as unknown as D1Database });
    expect(forbiddenFetch).not.toHaveBeenCalled();
    f.db.sqlite.close();
  });

  // Each restriction the account check can end in, with the first API answer that causes it and the requests the run then sent.
  // (invalid_session needs a damaged saved cookie, which a fresh login does not have.)
  const restrictions: [string, () => Response, number][] = [
    ["forbidden", () => new Response(null, { status: 403 }), 3],
    ["challenge", () => new Response("<html>captcha</html>"), 3],
    ["invalid_response", () => new Response("broken-json"), 3],
    ["redirect", () => new Response(null, { status: 302, headers: { Location: "/elsewhere" } }), 3],
    ["body_too_large", () => new Response("x".repeat(1_048_577)), 3],
    ["account_unavailable", () => new Response(null, { status: 404 }), 3],
    ["account_mismatch", () => Response.json({ current_account: { salon_id: "salon-other" } }), 3],
    // A 401 on the read makes the one re-login (two more requests) and its repeat ends the run.
    ["auth_failed", () => new Response(null, { status: 401 }), 6]
  ];
  it.each(restrictions)("persists %s across runs and mode changes and stops other salons", async (code, answer, sent) => {
    const f = fixture("apply");
    let requests = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      requests += 1;
      return String(input).includes("/api/") ? answer() : f.fetchImpl(input, init);
    };
    const first = await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(first.stores[0]).toMatchObject({ outcome: "failed", error: code });
    expect(requests).toBe(sent);
    // The session the login just made is not kept past a restriction.
    expect(f.db.sqlite.prepare("SELECT session_ciphertext FROM minimo_sync_state WHERE store_id = 'kyoto'").get())
      .toEqual({ session_ciphertext: null });
    f.advance(7 * 60 * 60_000);
    const second = await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database,
      env: { ...f.env, MINIMO_SYNC_MODE: "preview" } });
    expect(allStores(second).every((store) => store.outcome === "attention" && store.error === "provider_paused")).toBe(true);
    expect(requests).toBe(sent);
    f.db.sqlite.close();
  });

  it("keeps a fresh login's session when inbound stops on a missing stylist, so the next attempt does not log in again", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    // The salon's staff list no longer names the mapped stylist.
    const fetchImpl: typeof fetch = async (input, init) => new URL(String(input)).pathname.endsWith("/staffs")
      ? Response.json({ staffs: [{ staff_id: "artist-elsewhere" }] }) : f.fetchImpl(input, init);
    const run = async () => expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0])
      .toMatchObject({ outcome: "attention", error: "minimo_staff_missing" });
    await run();
    f.advance(10 * 60_000);
    await run();
    expect(f.requests.filter((request) => request.path === "/salontool/login" && request.method === "POST")).toHaveLength(1);
    f.db.sqlite.close();
  });

  it("keeps a fresh login's session when an outbound request then fails without restricting the account", async () => {
    const f = fixture("apply");
    // Outbound every 10 minutes and inbound every 20, so the second run is outbound alone.
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([{ ...f.accounts[0], intervalMinutes: 10, inboundIntervalMinutes: 20 }]);
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    f.advance(10 * 60_000);
    // Without a saved session, outbound logs in afresh and then meets a server error on the menu read.
    f.db.sqlite.exec("UPDATE minimo_sync_state SET session_ciphertext = NULL, session_expires_at = NULL");
    const fetchImpl: typeof fetch = async (input, init) => new URL(String(input)).pathname.endsWith("/recruitment/menus")
      ? new Response("maintenance", { status: 503 }) : f.fetchImpl(input, init);
    expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0]).toMatchObject({ outcome: "failed", error: "server_error" });
    expect(f.requests.filter((request) => request.path === "/salontool/login" && request.method === "POST")).toHaveLength(2);
    expect(f.db.sqlite.prepare("SELECT session_ciphertext IS NOT NULL AS kept FROM minimo_sync_state").get()).toEqual({ kept: 1 });
    f.db.sqlite.close();
  });

  it("keeps the committed counts and other stores running when releasing a store lease fails", async () => {
    const f = fixture("apply");
    f.db.sqlite.exec(`CREATE TRIGGER reject_release BEFORE UPDATE OF locked_until ON job_leases
      WHEN OLD.lease_key='minimo:kyoto' AND NEW.locked_until < OLD.locked_until
      BEGIN SELECT RAISE(ABORT, 'release failed'); END`);
    const result = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(result.stores[0]).toMatchObject({ outcome: "failed", imported: 1, error: "minimo_lease_release_failed" });
    expect(result.stores.slice(1).map(store => store.outcome)).toEqual(["complete", "complete", "complete"]);
    f.db.sqlite.close();
  });

  it("takes a Minimo server error as the store's cooldown without a hold on every account", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify(f.accounts.slice(0, 2));
    let calls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (!new Headers(init?.headers).get("cookie")?.includes("salon-kyoto")) return f.fetchImpl(input, init);
      calls += 1;
      return String(input).includes("/api/") ? new Response("maintenance", { status: 503 }) : f.fetchImpl(input, init);
    };
    const first = await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(first.stores[1]).toMatchObject({ outcome: "complete" });
    expect(first.stores[0])
      .toMatchObject({ outcome: "failed", error: "server_error" });
    expect(f.db.sqlite.prepare("SELECT paused_reason, consecutive_failures, next_attempt_at FROM minimo_sync_state WHERE store_id='kyoto'").get())
      .toEqual({ paused_reason: null, consecutive_failures: 1, next_attempt_at: new Date(f.now() + 30 * 60_000).toISOString() });
    // A tick one minute before the cooldown ends sends nothing: only a phase's due time allows for a run's length.
    const sent = calls;
    f.advance(29 * 60_000);
    await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(calls).toBe(sent);
    // The cooldown is exact: a second before its end still sends nothing, and at its end the store runs again.
    f.advance(59_000);
    await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(calls).toBe(sent);
    f.advance(1000);
    await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(calls).toBeGreaterThan(sent);
    f.db.sqlite.close();
  });

  it("uses the store interval and increasing backoff as lower bounds for repeated short Retry-After responses", async () => {
    const f = fixture("apply");
    f.throttle("1");
    for (const delayMinutes of [30, 30, 40]) {
      await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
      const row = f.db.sqlite.prepare("SELECT next_attempt_at FROM minimo_sync_state WHERE inbound_error = 'rate_limited' ORDER BY last_inbound_attempt_at DESC LIMIT 1")
        .get() as { next_attempt_at: string };
      expect(Date.parse(row.next_attempt_at) - f.now()).toBe(delayMinutes * 60_000);
      f.advance(delayMinutes * 60_000);
      // Keep the same salon first so failures accumulate for that connection.
      f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    }
    f.db.sqlite.close();
  });

  it("retains earlier unresolved errors and applied health when a partial sweep resumes", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    const appliedAt = f.db.sqlite.prepare("SELECT last_success_at FROM minimo_sync_state").get();
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'blocked'; UPDATE store_settings SET booking_window_days = 30");
    f.advance(31 * 60_000);
    const partial = await runMinimoSync({ ...f, db: slowDatabase(f) });
    expect(partial.stores[0]).toMatchObject({ outcome: "partial", error: "minimo_write_review_required" });
    expect(partial.stores[0].availabilityReview).toMatchObject({ days: 1, matchingDays: 1 });
    f.advance(5 * 60_000);
    const resumed = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(resumed.stores[0]).toMatchObject({ outcome: "attention", error: "minimo_write_review_required" });
    expect(resumed.stores[0]).not.toHaveProperty("availabilityReview");
    expect(f.db.sqlite.prepare("SELECT last_success_at FROM minimo_sync_state").get()).toEqual(appliedAt);
    expect(f.db.sqlite.prepare("SELECT last_error FROM minimo_sync_state").get())
      .toEqual({ last_error: "minimo_write_review_required" });
    f.db.sqlite.close();
  });

  it("starts apply at today after an interrupted preview without reporting preview as applied success", async () => {
    const f = fixture("preview");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.db.sqlite.exec("UPDATE store_settings SET booking_window_days = 30");
    const db = slowDatabase(f);
    expect((await runMinimoSync({ ...f, db })).stores[0].outcome).toBe("partial");
    f.advance(5 * 60_000);
    const applied = await runMinimoSync({ ...f, db: f.db as unknown as D1Database,
      env: { ...f.env, MINIMO_SYNC_MODE: "apply" } });
    expect(applied.stores[0]).toMatchObject({ outcome: "complete", imported: 1, dates: 31 });
    f.advance(31 * 60_000);
    const appliedAt = f.db.sqlite.prepare("SELECT last_success_at FROM minimo_sync_state").get();
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(f.db.sqlite.prepare("SELECT last_success_at FROM minimo_sync_state").get()).toEqual(appliedAt);
    f.db.sqlite.close();
  });

  it("does nothing when disabled, even with unusable database and credentials", async () => {
    const db = {} as D1Database;
    const fetchImpl = vi.fn();
    expect(await runMinimoSync({ db, env: { MINIMO_ACCOUNTS_JSON: "invalid" }, fetchImpl })).toEqual({ mode: "off", stores: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("previews all four stores without business writes or schedule POSTs", async () => {
    const f = fixture("preview");
    const result = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(result.stores).toHaveLength(4);
    for (const store of result.stores) expect(store).toMatchObject({ outcome: "complete", imported: 1, closed: 1 });
    expect(f.requests.filter((request) => request.method === "POST" && request.path.includes("/api/"))).toHaveLength(0);
    for (const table of ["slot_locks", "calendar_sync_jobs", "minimo_schedule_state"]) {
      expect((f.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(0);
    }
    expect((f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get() as { n: number }).n).toBe(0);
    f.db.sqlite.close();
  });

  it("imports four isolated salons, reuses sessions and reopens verified owned closures", async () => {
    const f = fixture("apply");
    const first = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    for (const store of allStores(first)) expect(store).toMatchObject({ outcome: "complete", imported: 1, closed: 1 });
    const blocks = f.db.sqlite.prepare("SELECT store_id, title_snapshot FROM external_blocks WHERE source = 'minimo' ORDER BY store_id").all();
    expect(blocks).toHaveLength(4);
    expect(JSON.stringify(blocks)).not.toContain("must-not-be-stored");
    expect(f.requests.filter((request) => request.path === "/salontool/login" && request.method === "POST")).toHaveLength(4);
    const before = f.requests.length;
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(f.requests).toHaveLength(before);
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'");
    f.advance(31 * 60_000);
    const second = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(allStores(second).every((store) => store.imported === 0 && store.reopened === 1)).toBe(true);
    expect(f.requests.filter((request) => request.path === "/salontool/login" && request.method === "POST")).toHaveLength(4);
    f.db.sqlite.close();
  });

  it("stops other stores after rate limiting and keeps cooldown across runs", async () => {
    const f = fixture("apply");
    f.throttle();
    const first = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(first.stores[0].error).toBe("rate_limited");
    expect(f.requests.filter((request) => request.path === "/salontool/login" && request.method === "POST")).toHaveLength(1);
    const count = f.requests.length;
    f.advance(11 * 60_000);
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(f.requests).toHaveLength(count);
    f.db.sqlite.close();
  });

  it("verifies a schedule POST answered with 200 and JSON through the read-back", async () => {
    const f = fixture("apply");
    f.answerPosts("200");
    const first = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    for (const store of allStores(first)) expect(store).toMatchObject({ outcome: "complete", closed: 1 });
    expect(allStores(first).every((store) => store.error === undefined || store.error === null)).toBe(true);
    expect((f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_schedule_state WHERE status = 'pending'").get() as { n: number }).n).toBe(0);
    expect((f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_schedule_state WHERE status = 'verified'").get() as { n: number }).n).toBeGreaterThan(0);
    f.db.sqlite.close();
  });

  it("keeps a day pending, without holding the other stores, when a 200 POST did not apply, and plans it again on the next run", async () => {
    const f = fixture("apply");
    f.answerPosts("200-not-applied");
    const first = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    // Every store wrote, saw the read-back differ and kept going: no restriction holds the others.
    expect(first.stores).toHaveLength(4);
    for (const store of first.stores) expect(store.error).toBe("minimo_write_unverified");
    expect((f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_schedule_state WHERE status = 'pending'").get() as { n: number }).n).toBeGreaterThan(0);
    const posts = f.requests.filter((request) => request.path.includes("/api/") && request.method === "POST").length;
    expect(posts).toBe(4);
    // The next run reads that nothing landed and closes the start with a write of its own.
    f.answerPosts("204");
    f.advance(61 * 60_000);
    const next = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    for (const store of allStores(next)) expect(store).toMatchObject({ outcome: "complete", closed: 1 });
    expect(f.requests.filter((request) => request.path.includes("/api/") && request.method === "POST")).toHaveLength(posts + 4);
    f.db.sqlite.close();
  });

  it("counts only fresh availability comparisons without clearing a hold or exposing the schedule", async () => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    const remoteKey = "salon-kyoto:2026-09-29";
    const first = await runMinimoSync({ ...f, db });
    expect(first.stores[0]).not.toHaveProperty("availabilityReview");
    const saved = f.remote.get(remoteKey)!;
    const writes = kyotoPosts(f);
    f.remote.set(remoteKey, []);
    f.advance(31 * 60_000);
    const changed = await runMinimoSync({ ...f, db });
    expect(changed.stores[0]).toMatchObject({ error: "minimo_remote_changed", reopened: 0 });
    expect(changed.stores[0].availabilityReview).toEqual({
      days: 1, matchingDays: 0, staffChangedDays: 0, emptyDays: 1,
      addedSlots: 0, removedSlots: 1, pastRemovedSlots: 0, ownedOpenSlots: 0
    });
    for (const store of allStores(changed).slice(1)) expect(store).not.toHaveProperty("availabilityReview");

    f.remote.set(remoteKey, saved);
    f.advance(31 * 60_000);
    const matched = await runMinimoSync({ ...f, db });
    expect(matched.stores[0]).toMatchObject({ error: "minimo_write_review_required", reopened: 0 });
    expect(matched.stores[0].availabilityReview).toEqual({
      days: 1, matchingDays: 1, staffChangedDays: 0, emptyDays: 0,
      addedSlots: 0, removedSlots: 0, pastRemovedSlots: 0, ownedOpenSlots: 0
    });
    expect(kyotoPosts(f)).toBe(writes);
    expect(f.db.sqlite.prepare("SELECT status FROM minimo_schedule_state WHERE store_id = 'kyoto' AND date = '2026-09-29'").get())
      .toEqual({ status: "blocked" });
    f.db.sqlite.close();
  });

  it("combines days within a run without issuing extra schedule reads or writes", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    f.db.sqlite.prepare(`INSERT INTO external_blocks
      (id, store_id, resource_id, source, start_at, end_at, status)
      VALUES ('local-next', 'kyoto', ?, 'admin_block', '2026-09-30T05:00:00.000Z', '2026-09-30T06:00:00.000Z', 'active')`)
      .run(f.accounts[0].staff[0].resourceId);
    await runMinimoSync({ ...f, db });
    expect(kyotoPosts(f)).toBe(2);
    const compare = async () => {
      f.advance(31 * 60_000);
      const start = f.requests.length;
      const result = await runMinimoSync({ ...f, db });
      const reads = f.requests.slice(start).filter(req => req.method === "GET" && req.path.endsWith("/schedule")).length;
      return { store: result.stores[0], reads };
    };
    const unchanged = await compare();
    expect(unchanged.store).not.toHaveProperty("availabilityReview");
    expect(unchanged.reads).toBeGreaterThan(0);
    f.remote.set("salon-kyoto:2026-09-29", []);
    f.remote.set("salon-kyoto:2026-09-30", []);
    const changed = await compare();
    expect(changed.reads).toBe(unchanged.reads);
    expect(changed.store.availabilityReview).toMatchObject({ days: 2, matchingDays: 0, emptyDays: 2, removedSlots: 2 });
    f.remote.set("salon-kyoto:2026-09-29", ["2026-09-29 16:00:00"]);
    const partialMatch = await compare();
    expect(partialMatch.reads).toBe(unchanged.reads);
    expect(partialMatch.store.availabilityReview).toMatchObject({ days: 2, matchingDays: 1, emptyDays: 1, removedSlots: 1 });
    expect(kyotoPosts(f)).toBe(2);
    f.db.sqlite.close();
  });

  it("closes the time of a plan the calendar import left out, and reopens only that once the plan is gone", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    const day = "2026-09-30";
    f.remote.set(`salon-kyoto:${day}`, [`${day} 10:00:00`, `${day} 13:00:00`, `${day} 16:00:00`]);
    addMemo(f.db.sqlite, "memo", "kyoto", `${day}T05:00:00.000Z`, `${day}T06:00:00.000Z`);
    // Another store's plan at 16:00 says nothing about this one.
    addMemo(f.db.sqlite, "elsewhere", "osaka", `${day}T07:00:00.000Z`, `${day}T08:00:00.000Z`);
    await runMinimoSync({ ...f, db });
    expect(f.remote.get(`salon-kyoto:${day}`)).toEqual([`${day} 10:00:00`, `${day} 16:00:00`]);
    // The plan is taken in as a block of the same time: nothing to write.
    f.db.sqlite.exec("UPDATE google_calendar_events SET status = 'active' WHERE id = 'memo'");
    f.db.sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status, google_event_id)
      VALUES ('taken-in', 'kyoto', ?, 'google_calendar', ?, ?, 'active', 'memo')`)
      .run(f.accounts[0].staff[0].resourceId, `${day}T05:00:00.000Z`, `${day}T06:00:00.000Z`);
    f.advance(31 * 60_000);
    const posts = kyotoPosts(f);
    await runMinimoSync({ ...f, db });
    expect(kyotoPosts(f)).toBe(posts);
    // The plan is deleted. 11:00 was never open on Minimo, so it stays closed.
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE id = 'taken-in'");
    f.advance(31 * 60_000);
    await runMinimoSync({ ...f, db });
    expect(f.remote.get(`salon-kyoto:${day}`)).toEqual([`${day} 10:00:00`, `${day} 13:00:00`, `${day} 16:00:00`]);
    f.db.sqlite.close();
  });

  it("keeps closing new local bookings on a day a Minimo edit blocked, without reopening its owned closure", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    const day = "2026-09-29";
    const remoteKey = `salon-kyoto:${day}`;
    const block = (id: string, start: string, end: string) => f.db.sqlite.prepare(`INSERT INTO external_blocks
      (id, store_id, resource_id, source, start_at, end_at, status) VALUES (?, 'kyoto', ?, 'admin_block', ?, ?, 'active')`)
      .run(id, f.accounts[0].staff[0].resourceId, `${day}T${start}:00.000Z`, `${day}T${end}:00.000Z`);
    const dayState = () => f.db.sqlite.prepare("SELECT status, snapshot_json, owned_json FROM minimo_schedule_state WHERE date = ?").get(day);
    await runMinimoSync({ ...f, db });
    // The first run closed and owns 13:00, which the local block at 14:00-15:00 JST overlaps.
    expect(f.remote.get(remoteKey)).toEqual([`${day} 16:00:00`]);
    const verified = dayState() as { snapshot_json: string; owned_json: string };
    // A stylist opens 18:00 on Minimo, a local booking takes 16:00 and the block behind the owned 13:00 is cancelled.
    f.remote.set(remoteKey, [`${day} 16:00:00`, `${day} 18:00:00`]);
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE id = 'local-kyoto'");
    block("later-kyoto", "07:00", "08:00");
    f.advance(31 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0])
      .toMatchObject({ closed: 1, reopened: 0, error: "minimo_remote_changed",
        availabilityReview: { days: 1, addedSlots: 1, removedSlots: 0 } });
    expect(f.remote.get(remoteKey)).toEqual([`${day} 18:00:00`]);
    expect(dayState()).toEqual({ status: "blocked", snapshot_json: verified.snapshot_json, owned_json: verified.owned_json });
    // Later runs keep closing on the blocked day, still reopen nothing and keep the reviewed baseline.
    block("last-kyoto", "09:00", "10:00");
    f.advance(31 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0])
      .toMatchObject({ closed: 1, reopened: 0, error: "minimo_write_review_required",
        availabilityReview: { days: 1, addedSlots: 1, removedSlots: 1 } });
    expect(f.remote.get(remoteKey)).toEqual([]);
    expect(dayState()).toEqual({ status: "blocked", snapshot_json: verified.snapshot_json, owned_json: verified.owned_json });
    f.db.sqlite.close();
  });

  it.each(["post", "read-back"])("omits an initial match when the close-only %s leaves a pending write", async failure => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    f.db.sqlite.exec("UPDATE minimo_schedule_state SET status = 'blocked' WHERE store_id = 'kyoto'");
    // The initial availability still matches, but a new local booking requires closing 16:00.
    f.db.sqlite.prepare(`INSERT INTO external_blocks
      (id, store_id, resource_id, source, start_at, end_at, status)
      VALUES ('late', 'kyoto', ?, 'admin_block', '2026-09-29T07:00:00.000Z', '2026-09-29T08:00:00.000Z', 'active')`)
      .run(f.accounts[0].staff[0].resourceId);
    if (failure === "post") f.uncertain();
    else f.answerPosts("200-not-applied");
    f.advance(31 * 60_000);
    const result = await runMinimoSync({ ...f, db });
    expect(kyotoPosts(f)).toBe(2);
    expect(f.db.sqlite.prepare("SELECT status FROM minimo_schedule_state WHERE store_id = 'kyoto' AND date = '2026-09-29'").get())
      .toEqual({ status: "pending" });
    expect(result.stores[0]).not.toHaveProperty("availabilityReview");
    f.db.sqlite.close();
  });

  it("keeps a day verified when only a Minimo reservation changes between its two reads, and writes it on the next run", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    const day = "2026-09-29";
    const dayState = () => f.db.sqlite.prepare("SELECT status, owned_json FROM minimo_schedule_state WHERE date = ?").get(day);
    await runMinimoSync({ ...f, db });
    expect(dayState()).toEqual({ status: "verified", owned_json: JSON.stringify({ "artist-kyoto": [`${day}T04:00:00.000Z`] }) });
    // A local booking takes 16:00 JST. Between outbound's two reads of the day, Minimo lists one more (cancelled)
    // reservation there; its open slots do not change.
    f.db.sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
      VALUES ('later-kyoto', 'kyoto', ?, 'admin_block', '${day}T07:00:00.000Z', '${day}T08:00:00.000Z', 'active')`)
      .run(f.accounts[0].staff[0].resourceId);
    let outbound = false;
    let reads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const response = await f.fetchImpl(input, init);
      if (url.pathname.endsWith("/recruitment/menus")) outbound = true;
      if (!outbound || init?.method === "POST" || !url.pathname.endsWith("/schedule") || url.searchParams.get("date") !== day
        || ++reads !== 2) return response;
      const body = await response.json() as { entries: { reservation: unknown[] }[] };
      body.entries[0].reservation.push({ reservation_id: "other-booking", status: 12 });
      return Response.json(body);
    };
    f.advance(31 * 60_000);
    expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0]).toMatchObject({ error: "minimo_remote_changed", closed: 0 });
    expect(dayState()).toMatchObject({ status: "verified" });
    // The next run plans from the same verified baseline again, writes the closure and owns it.
    f.advance(31 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ outcome: "complete", closed: 1 });
    expect(dayState()).toEqual({ status: "verified",
      owned_json: JSON.stringify({ "artist-kyoto": [`${day}T04:00:00.000Z`, `${day}T07:00:00.000Z`] }) });
    f.db.sqlite.close();
  });

  it("ends the sweep at a changed day whose POST and read-back no longer fit before the store deadline", async () => {
    const f = fixture("apply");
    f.booking("10:00", 1, false);
    let reads = 0;
    // Four stores split the outbound time, so kyoto has about 45 seconds; its re-check before the write uses 25 of them.
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      const last = f.requests.at(-1)!;
      if (last.salon === "salon-kyoto" && last.method === "GET" && last.path.endsWith("/schedule")
        && new URL(String(input)).searchParams.get("date") === "2026-09-29" && ++reads === 2) f.advance(25_000);
      return response;
    };
    const first = await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database });
    expect(first.stores[0]).toMatchObject({ storeId: "kyoto", outcome: "partial", dates: 0 });
    expect(kyotoPosts(f)).toBe(0);
    expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_schedule_state WHERE store_id = 'kyoto'").get()).toEqual({ n: 0 });
    // The five-minute retry counts from when the run stopped, not from when it began.
    expect(f.db.sqlite.prepare("SELECT next_date, next_outbound_at FROM minimo_sync_state WHERE store_id = 'kyoto'").get())
      .toEqual({ next_date: "2026-09-29", next_outbound_at: new Date(f.now() + 5 * 60_000).toISOString() });
    f.advance(5 * 60_000);
    const resumed = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(resumed.stores[0]).toMatchObject({ outcome: "complete", closed: 1 });
    expect(kyotoPosts(f)).toBe(1);
    f.db.sqlite.close();
  });

  it("ends inbound partial, without a provider cooldown, when a day read outlasts the store's time, and resumes the pass", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const db = f.db as unknown as D1Database;
    const start = f.now();
    let slow = true;
    // The pass's day read answers after the store's 35-second inbound segment has ended.
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      if (slow && new URL(String(input)).pathname.endsWith("/schedule")) {
        slow = false;
        f.advance(36_000);
      }
      return response;
    };
    expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0]).toMatchObject({ outcome: "partial", error: "aborted" });
    expect(f.db.sqlite.prepare(`SELECT next_attempt_at, consecutive_failures, rate_limited_until, inbound_error, next_inbound_at,
      next_inbound_id, inbound_pass_json IS NOT NULL AS saved FROM minimo_sync_state`).get()).toEqual({
      next_attempt_at: new Date(start).toISOString(), consecutive_failures: 0, rate_limited_until: null, inbound_error: "aborted",
      next_inbound_at: new Date(start + 36_000 + 5 * 60_000).toISOString(), next_inbound_id: "shared-booking", saved: 1 });
    // Outbound is not touched: its due time, error and stall count stay as the row began.
    expect(f.db.sqlite.prepare("SELECT next_outbound_at, last_error, outbound_stalls FROM minimo_sync_state").get())
      .toEqual({ next_outbound_at: "1970-01-01T00:00:00.000Z", last_error: null, outbound_stalls: 0 });
    // The next tick resumes the saved pass at that booking without reading the catalogue again.
    const pages = () => f.requests.filter((request) => request.path === "/api/v1/salontool/reservations").length;
    const read = pages();
    f.advance(5 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ outcome: "complete", imported: 1 });
    expect(pages()).toBe(read);
    f.db.sqlite.close();
  });

  it("ends inbound partial, without an error, when the pass's first booking leaves no time for the next, and retries five minutes after it stopped", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const start = f.now();
    // The catalogue lists a second booking, which sorts after the first and is never reached in the store's segment.
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const response = await f.fetchImpl(input, init);
      // The first booking's day read answers 31 seconds in, inside the 35-second segment but past its last five seconds.
      if (url.pathname.endsWith("/schedule")) f.advance(31_000);
      if (url.pathname !== "/api/v1/salontool/reservations") return response;
      const body = await response.json() as { reservations: { reservation_id: string }[]; _page: { entities: number } };
      body.reservations.push({ ...body.reservations[0], reservation_id: "shared-booking-2" });
      body._page.entities = 2;
      return Response.json(body);
    };
    expect((await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database })).stores[0])
      .toMatchObject({ outcome: "partial", imported: 1, error: undefined });
    expect(f.db.sqlite.prepare("SELECT next_inbound_at, inbound_error, next_inbound_id FROM minimo_sync_state").get()).toEqual({
      next_inbound_at: new Date(start + 31_000 + 5 * 60_000).toISOString(), inbound_error: null, next_inbound_id: "shared-booking-2" });
    f.db.sqlite.close();
  });

  it("ends outbound partial, without a provider cooldown, when the re-read before a write outlasts the store's time", async () => {
    const f = fixture("apply");
    f.booking("10:00", 1, false);
    const db = f.db as unknown as D1Database;
    const start = f.now();
    let reads = 0;
    // Four stores split the outbound time, so kyoto has about 45 seconds; its re-check before the write answers after 50.
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      const last = f.requests.at(-1)!;
      if (last.salon === "salon-kyoto" && last.method === "GET" && last.path.endsWith("/schedule")
        && new URL(String(input)).searchParams.get("date") === "2026-09-29" && ++reads === 2) f.advance(50_000);
      return response;
    };
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0])
      .toMatchObject({ storeId: "kyoto", outcome: "partial", error: "aborted", dates: 0 });
    expect(kyotoPosts(f)).toBe(0);
    expect(f.db.sqlite.prepare(`SELECT next_attempt_at, consecutive_failures, last_error, next_date, next_outbound_at
      FROM minimo_sync_state WHERE store_id = 'kyoto'`).get()).toEqual({ next_attempt_at: new Date(start).toISOString(),
      consecutive_failures: 0, last_error: "aborted", next_date: "2026-09-29",
      next_outbound_at: new Date(start + 50_000 + 5 * 60_000).toISOString() });
    // Inbound is not touched: it completed at the start of the run and keeps its interval and a clean record.
    expect(f.db.sqlite.prepare("SELECT next_inbound_at, inbound_error FROM minimo_sync_state WHERE store_id = 'kyoto'").get())
      .toEqual({ next_inbound_at: new Date(start + 10 * 60_000).toISOString(), inbound_error: null });
    f.advance(5 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ storeId: "kyoto", outcome: "complete", closed: 1 });
    expect(kyotoPosts(f)).toBe(1);
    f.db.sqlite.close();
  });

  it("keeps a POST cut off by the store's own time pending, and settles it from the next read without sending it again", async () => {
    const f = fixture("apply");
    f.booking("10:00", 1, false);
    const db = f.db as unknown as D1Database;
    let slow = true;
    // Kyoto has about 45 seconds of the outbound time; its POST reaches Minimo, but the answer arrives 50 seconds later.
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      const last = f.requests.at(-1)!;
      if (slow && last.salon === "salon-kyoto" && last.method === "POST" && last.path.includes("/api/")) {
        slow = false;
        f.advance(50_000);
      }
      return response;
    };
    const day = () => f.db.sqlite.prepare("SELECT status FROM minimo_schedule_state WHERE store_id = 'kyoto' AND date = '2026-09-29'").get();
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0]).toMatchObject({ storeId: "kyoto", outcome: "partial", error: "aborted" });
    expect(kyotoPosts(f)).toBe(1);
    expect(day()).toEqual({ status: "pending" });
    // The day comes back five minutes later instead of behind a provider cooldown, and shows that its write landed.
    f.advance(5 * 60_000);
    const next = (await runMinimoSync({ ...f, db })).stores[0];
    expect(next).toMatchObject({ storeId: "kyoto", outcome: "complete", closed: 0 });
    expect(next).not.toHaveProperty("availabilityReview");
    expect(kyotoPosts(f)).toBe(1);
    expect(day()).toEqual({ status: "verified" });
    f.db.sqlite.close();
  });

  it.each(["free", "inactive"])("does not POST if the resource becomes %s while saving the marker", async change => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.booking("10:00", 1, false);
    let changed = false;
    const db = { prepare: f.db.prepare.bind(f.db), batch: async (statements: D1PreparedStatement[]) => {
      const result = await f.db.batch(statements);
      if (!changed && f.db.sqlite.prepare("SELECT 1 FROM minimo_schedule_state WHERE status='pending'").get()) {
        changed = true;
        if (change === "free") f.db.sqlite.exec("UPDATE external_blocks SET status='cancelled' WHERE source='admin_block'");
        else f.db.sqlite.prepare("UPDATE store_resources SET active=0 WHERE id=?").run(f.accounts[0].staff[0].resourceId);
      }
      return result;
    } } as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    expect(changed).toBe(true);
    expect(kyotoPosts(f)).toBe(0);
    if (change === "free") expect(f.db.sqlite.prepare("SELECT count(*) AS n FROM minimo_schedule_state").get()).toEqual({ n: 0 });
    f.db.sqlite.close();
  });

  it("requires an inbound pass for the current connection even when only outbound is due", async () => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([{ ...f.accounts[0], inboundIntervalMinutes: 20, intervalMinutes: 10 }]);
    f.booking("10:00", 1, false);
    f.db.sqlite.exec("UPDATE external_blocks SET status='cancelled'");
    await runMinimoSync({ ...f, db });
    f.advance(10 * 60_000);
    f.db.sqlite.exec("UPDATE minimo_sync_state SET config_hash='old', staff_json=NULL");
    const before = f.requests.length;
    await runMinimoSync({ ...f, db });
    expect(f.requests).toHaveLength(before);
    f.advance(10 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0].outcome).toBe("complete");
    expect(f.requests.length).toBeGreaterThan(before);
    f.db.sqlite.close();
  });

  it("undoes the pending marker when recording it uses up the store's time, so the next run writes the day", async () => {
    const f = fixture("apply");
    f.booking("10:00", 1, false);
    let reads = 0;
    let slowMarker = true;
    // Kyoto has about 45 seconds: its re-check answers after 19, leaving the 25 a write needs, and the marker then takes 27.
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      const last = f.requests.at(-1)!;
      if (last.salon === "salon-kyoto" && last.method === "GET" && last.path.endsWith("/schedule")
        && new URL(String(input)).searchParams.get("date") === "2026-09-29" && ++reads === 2) f.advance(19_000);
      return response;
    };
    const db = { prepare: f.db.prepare.bind(f.db), batch: async (statements: D1PreparedStatement[]) => {
      const result = await f.db.batch(statements);
      if (slowMarker && f.db.sqlite.prepare("SELECT 1 FROM minimo_schedule_state WHERE store_id = 'kyoto' AND status = 'pending'").get()) {
        slowMarker = false;
        f.advance(27_000);
      }
      return result;
    } } as unknown as D1Database;
    const rows = () => f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_schedule_state WHERE store_id = 'kyoto'").get();
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0]).toMatchObject({ storeId: "kyoto", outcome: "partial" });
    expect(kyotoPosts(f)).toBe(0);
    expect(rows()).toEqual({ n: 0 });
    f.advance(5 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ storeId: "kyoto", outcome: "complete", closed: 1 });
    expect(kyotoPosts(f)).toBe(1);
    expect(f.db.sqlite.prepare("SELECT status FROM minimo_schedule_state WHERE store_id = 'kyoto'").get()).toEqual({ status: "verified" });
    f.db.sqlite.close();
  });

  it("keeps the error a sweep carries when a later request is cut off by the store's time", async () => {
    const f = fixture("apply");
    f.booking("10:00", 1, false);
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    f.advance(31 * 60_000);
    // The sweep resumes at the day with an earlier day's error; a local block is gone, so the day needs a write.
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET next_date = '2026-09-29', sweep_error = 'minimo_write_review_required' WHERE store_id = 'kyoto'").run();
    f.db.sqlite.prepare("UPDATE external_blocks SET status = 'cancelled' WHERE id = 'local-kyoto'").run();
    let reads = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      const last = f.requests.at(-1)!;
      if (last.salon === "salon-kyoto" && last.method === "GET" && last.path.endsWith("/schedule")
        && new URL(String(input)).searchParams.get("date") === "2026-09-29" && ++reads === 2) f.advance(50_000);
      return response;
    };
    const stop = f.now();
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0])
      .toMatchObject({ storeId: "kyoto", outcome: "partial", error: "minimo_write_review_required" });
    expect(f.db.sqlite.prepare("SELECT last_error, sweep_error, outbound_stalls, next_outbound_at FROM minimo_sync_state WHERE store_id = 'kyoto'").get())
      .toEqual({ last_error: "minimo_write_review_required", sweep_error: "minimo_write_review_required", outbound_stalls: 1,
        next_outbound_at: new Date(stop + 50_000 + 5 * 60_000).toISOString() });
    f.db.sqlite.close();
  });

  it.each([["inbound", "/schedule"], ["outbound", "/recruitment/menus"]])(
    "keeps a request with no answer within its full ten seconds a provider failure with the shared cooldown (%s)", async (_phase, path) => {
      const f = fixture("apply");
      f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
      const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
      // Each request's own 10-second timeout fires early; the run's 180-second signal keeps its length.
      const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => nativeTimeout(ms === 10_000 ? 200 : ms));
      // The phase's read body never arrives, with most of the store's segment still left; inbound's day reads come first.
      const fetchImpl: typeof fetch = async (input, init) => new URL(String(input)).pathname.endsWith(path)
        ? new Response(new ReadableStream()) : f.fetchImpl(input, init);
      try {
        expect((await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database })).stores[0])
          .toMatchObject({ outcome: "failed", error: "timeout" });
      } finally {
        timeout.mockRestore();
      }
      expect(f.db.sqlite.prepare("SELECT next_attempt_at, consecutive_failures FROM minimo_sync_state").get())
        .toEqual({ next_attempt_at: new Date(f.now() + 30 * 60_000).toISOString(), consecutive_failures: 1 });
      f.db.sqlite.close();
    });

  it("ends a run the run's own time cuts off partial, without a provider cooldown", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    const start = f.now();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    // The run's 180-second signal fires early, while no store segment has ended: the clock does not move.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => nativeTimeout(ms === 180_000 ? 200 : ms));
    const fetchImpl: typeof fetch = async (input, init) => new URL(String(input)).pathname.endsWith("/schedule")
      ? new Response(new ReadableStream()) : f.fetchImpl(input, init);
    try {
      expect((await runMinimoSync({ ...f, fetchImpl, db: f.db as unknown as D1Database })).stores[0])
        .toMatchObject({ outcome: "partial", error: "aborted" });
    } finally {
      timeout.mockRestore();
    }
    expect(f.db.sqlite.prepare("SELECT next_attempt_at, consecutive_failures, rate_limited_until, inbound_error FROM minimo_sync_state").get())
      .toEqual({ next_attempt_at: new Date(start).toISOString(), consecutive_failures: 0, rate_limited_until: null, inbound_error: "aborted" });
    f.db.sqlite.close();
  });

  it("records a 429's cooldown when the store's menu reads and a re-login run past the lease it claimed", async () => {
    const f = fixture("apply");
    const { staff, serve } = threeStylists(f);
    const db = f.db as unknown as D1Database;
    const third = `/staffs/${staff[2].rimaUserId}/recruitment/menus`;
    let slow = false;
    let thirdReads = 0;
    let requestTimeout = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (!slow || url.pathname.endsWith("/staffs")) return serve(input, init);
      if (url.pathname.endsWith(third) && ++thirdReads === 2) {
        // The read after the re-login answers 429 with a page that never arrives, so its own timeout ends it.
        f.advance(requestTimeout);
        return new Response(new ReadableStream(), { status: 429, headers: { "Retry-After": "7200" } });
      }
      // Every other request answers within its ten-second timeout, after nine seconds.
      f.advance(9000);
      // The session expires before the third stylist's menu read.
      if (url.pathname.endsWith(third)) return new Response(null, { status: 401 });
      return serve(input, init);
    };
    expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0]).toMatchObject({ outcome: "complete" });
    f.advance(10 * 60_000);
    // With the saved session expired, the run logs in for the first stylist (four requests), reads the second (one)
    // and needs the one re-login for the third (five), 90 seconds in all: the lease it claimed at the start.
    f.db.sqlite.exec("UPDATE minimo_sync_state SET session_expires_at = '2000-01-01T00:00:00.000Z'");
    slow = true;
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    // A request's timeout fires after 200 ms of real time; the run's 180-second signal keeps its length.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (ms > 10_000) return nativeTimeout(ms);
      requestTimeout = ms;
      return nativeTimeout(200);
    });
    try {
      expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0]).toMatchObject({ outcome: "failed", error: "rate_limited" });
    } finally {
      timeout.mockRestore();
    }
    const until = new Date(f.now() + 7_200_000).toISOString();
    expect(f.db.sqlite.prepare("SELECT rate_limited_until, next_attempt_at FROM minimo_sync_state").get())
      .toEqual({ rate_limited_until: until, next_attempt_at: until });
    f.db.sqlite.close();
  });

  it("renews the store's lease before each stylist's menu read, so earlier slow steps do not cut the later reads short", async () => {
    const f = fixture("apply");
    const { serve } = threeStylists(f);
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database, fetchImpl: serve });
    const before = menuReads(f);
    f.advance(10 * 60_000);
    // The store's 90-second lease is claimed at the start; its setup then takes 80 seconds, and the first stylist's read 80 more.
    let setup = true;
    const db = { prepare: f.db.prepare.bind(f.db), batch: async (statements: D1PreparedStatement[]) => {
      const result = await f.db.batch(statements);
      if (setup) f.advance(80_000);
      setup = false;
      return result;
    } } as unknown as D1Database;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (new URL(String(input)).pathname.endsWith("/recruitment/menus") && menuReads(f) === before) f.advance(80_000);
      return serve(input, init);
    };
    expect((await runMinimoSync({ ...f, db, fetchImpl })).stores[0]).toMatchObject({ outcome: "complete" });
    expect(menuReads(f) - before).toBe(3);
    f.db.sqlite.close();
  });

  it("ends a store's run when its lease cannot be renewed before a stylist's menu read, and reads no further", async () => {
    const f = fixture("apply");
    const { serve } = threeStylists(f);
    const fetchImpl: typeof fetch = async (input, init) => {
      // Another worker takes the store's lease during the first stylist's read.
      if (new URL(String(input)).pathname.endsWith("/recruitment/menus") && menuReads(f) === 0) {
        f.db.sqlite.prepare("UPDATE job_leases SET locked_by = 'another-worker' WHERE lease_key = 'minimo:kyoto'").run();
      }
      return serve(input, init);
    };
    expect((await runMinimoSync({ ...f, db: f.db as unknown as D1Database, fetchImpl })).stores[0])
      .toMatchObject({ outcome: "failed", error: "minimo_lease_lost" });
    expect(menuReads(f)).toBe(1);
    f.db.sqlite.close();
  });

  it("reports an outbound sweep that stalls twice in a row at a day it has no time to write", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.booking("10:00", 1, false);
    const db = f.db as unknown as D1Database;
    let reads = 0;
    // A slow menu read (75 s) and re-read of the changed day (85 s) leave 20 of the store's 180 seconds, less than
    // the 25 its POST and read-back need; the store lease, renewed in between, stays valid.
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const response = await f.fetchImpl(input, init);
      if (url.pathname.endsWith("/recruitment/menus")) f.advance(75_000);
      if (init?.method !== "POST" && url.pathname.endsWith("/schedule") && url.searchParams.get("date") === "2026-09-29"
        && ++reads === 2) f.advance(85_000);
      return response;
    };
    const kyoto = () => f.db.sqlite.prepare("SELECT outbound_stalls, last_error FROM minimo_sync_state WHERE store_id = 'kyoto'").get();
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0]).toMatchObject({ storeId: "kyoto", outcome: "partial", dates: 0 });
    expect(kyoto()).toEqual({ outbound_stalls: 1, last_error: null });
    // One stalled run waits silently for the next; the second in a row is reported and shows in the operator status.
    f.advance(10 * 60_000);
    reads = 0;
    // An error the sweep already carries is not replaced by the stall.
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET sweep_error = 'minimo_remote_changed' WHERE store_id = 'kyoto'").run();
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0])
      .toMatchObject({ outcome: "partial", dates: 0, error: "minimo_remote_changed" });
    expect(kyoto()).toEqual({ outbound_stalls: 2, last_error: "minimo_remote_changed" });
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET sweep_error = NULL WHERE store_id = 'kyoto'").run();
    f.advance(10 * 60_000);
    reads = 0;
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0])
      .toMatchObject({ outcome: "partial", dates: 0, error: "minimo_outbound_stalled" });
    expect(kyoto()).toEqual({ outbound_stalls: 3, last_error: "minimo_outbound_stalled" });
    const status = await getAdminMinimoStatus({ db, env: f.env, now: f.now,
      admin: { id: "operator", email: "operator@example.test", role: "system_admin", staff_member_id: null, store_id: null } });
    expect(status.ok && status.stores.find((store) => store.storeId === "kyoto")).toMatchObject({ outboundStalls: 3 });
    // A run with the time to write the day clears both.
    f.advance(10 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ outcome: "complete", closed: 1 });
    expect(kyoto()).toEqual({ outbound_stalls: 0, last_error: null });
    f.db.sqlite.close();
  });

  it("counts an outbound run that a cut-off request ends as a stall, and resets the count once a run completes a date", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.booking("10:00", 1, false);
    const db = f.db as unknown as D1Database;
    let slow = { date: "2026-09-29", read: 2 };
    let reads = 0;
    // Inbound (a 30-second catalogue read) and a slow menu read (75 s) leave the changed day 75 of the store's 180
    // seconds, less than its renewed 90-second lease, so the store's time cuts off its re-read (80 s, `aborted`).
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const response = await f.fetchImpl(input, init);
      if (url.pathname === "/api/v1/salontool/reservations") f.advance(30_000);
      if (url.pathname.endsWith("/recruitment/menus")) f.advance(75_000);
      if (init?.method !== "POST" && url.searchParams.get("date") === slow.date && ++reads === slow.read) f.advance(80_000);
      return response;
    };
    const kyoto = () => f.db.sqlite.prepare("SELECT outbound_stalls, last_error FROM minimo_sync_state WHERE store_id = 'kyoto'").get();
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0]).toMatchObject({ outcome: "partial", dates: 0, error: "aborted" });
    expect(kyoto()).toEqual({ outbound_stalls: 1, last_error: "aborted" });
    // The second in a row reports the stall instead of the cut-off request, and still comes back after five minutes.
    f.advance(10 * 60_000);
    reads = 0;
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0])
      .toMatchObject({ outcome: "partial", dates: 0, error: "minimo_outbound_stalled" });
    expect(f.db.sqlite.prepare("SELECT outbound_stalls, last_error, next_outbound_at FROM minimo_sync_state").get()).toEqual({
      outbound_stalls: 2, last_error: "minimo_outbound_stalled", next_outbound_at: new Date(f.now() + 5 * 60_000).toISOString() });
    // A run cut off after it completed a date resets the count: here the day is written and the next day's read is cut off.
    f.advance(10 * 60_000);
    slow = { date: "2026-09-30", read: 1 };
    reads = 0;
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0])
      .toMatchObject({ outcome: "partial", dates: 1, closed: 1, error: "aborted" });
    expect(kyoto()).toEqual({ outbound_stalls: 0, last_error: "aborted" });
    f.db.sqlite.close();
  });

  it("resets the outbound stall count after a local error, so cut-off runs on either side of it are not in a row", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.booking("10:00", 1, false);
    const db = f.db as unknown as D1Database;
    let reads = 0;
    let staffMissing = false;
    // As above, inbound (30 s) and a slow menu read (75 s) leave the changed day 75 seconds, so its re-read (80 s) is cut off.
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (staffMissing && url.searchParams.get("date") === "2026-09-29") return Response.json({ entries: [] });
      const response = await f.fetchImpl(input, init);
      if (url.pathname === "/api/v1/salontool/reservations") f.advance(30_000);
      if (url.pathname.endsWith("/recruitment/menus")) f.advance(75_000);
      if (init?.method !== "POST" && url.searchParams.get("date") === "2026-09-29" && ++reads === 2) f.advance(80_000);
      return response;
    };
    const kyoto = () => f.db.sqlite.prepare("SELECT outbound_stalls, last_error FROM minimo_sync_state WHERE store_id = 'kyoto'").get();
    await runMinimoSync({ ...f, fetchImpl, db });
    expect(kyoto()).toEqual({ outbound_stalls: 1, last_error: "aborted" });
    // The day's schedule no longer lists the mapped stylist: a local error, which ends the run as a finished one does.
    f.advance(10 * 60_000);
    staffMissing = true;
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0]).toMatchObject({ outcome: "attention", error: "minimo_staff_missing" });
    expect(kyoto()).toEqual({ outbound_stalls: 0, last_error: "minimo_staff_missing" });
    // The next cut-off run is a first stall again, not the second in a row.
    f.advance(30 * 60_000);
    staffMissing = false;
    reads = 0;
    expect((await runMinimoSync({ ...f, fetchImpl, db })).stores[0]).toMatchObject({ outcome: "partial", dates: 0, error: "aborted" });
    expect(kyoto()).toEqual({ outbound_stalls: 1, last_error: "aborted" });
    f.db.sqlite.close();
  });

  it("keeps the outbound stall count through a provider failure, and resets it on any local error", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.booking("10:00", 1, false);
    let reads = 0;
    let menusDown = false;
    let broken = false;
    // As above, inbound (30 s) and a slow menu read (75 s) leave the changed day 75 seconds, so its re-read (80 s) is cut off.
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (menusDown && url.pathname.endsWith("/recruitment/menus")) return new Response("maintenance", { status: 503 });
      const response = await f.fetchImpl(input, init);
      if (url.pathname === "/api/v1/salontool/reservations") f.advance(30_000);
      if (url.pathname.endsWith("/recruitment/menus")) f.advance(75_000);
      if (init?.method !== "POST" && url.searchParams.get("date") === "2026-09-29" && ++reads === 2) f.advance(80_000);
      return response;
    };
    // A database failure while planning the day: a local error that is not one of the review codes.
    const db = { batch: f.db.batch.bind(f.db), prepare: (sql: string) => {
      if (broken && sql.includes("FROM minimo_schedule_state WHERE store_id = ? AND date = ?")) throw new Error("synthetic database failure");
      return f.db.prepare(sql);
    } } as unknown as D1Database;
    const kyoto = () => f.db.sqlite.prepare("SELECT outbound_stalls, last_error FROM minimo_sync_state WHERE store_id = 'kyoto'").get();
    const run = async (minutes: number) => {
      f.advance(minutes * 60_000);
      reads = 0;
      return (await runMinimoSync({ ...f, fetchImpl, db })).stores[0];
    };
    expect(await run(0)).toMatchObject({ outcome: "partial", error: "aborted" });
    expect(kyoto()).toEqual({ outbound_stalls: 1, last_error: "aborted" });
    // A provider failure is not a run's end: the count stays, so the next cut-off run is the second in a row.
    menusDown = true;
    expect(await run(10)).toMatchObject({ outcome: "failed", error: "server_error" });
    expect(kyoto()).toEqual({ outbound_stalls: 1, last_error: "server_error" });
    menusDown = false;
    expect(await run(31)).toMatchObject({ outcome: "partial", error: "minimo_outbound_stalled" });
    expect(kyoto()).toEqual({ outbound_stalls: 2, last_error: "minimo_outbound_stalled" });
    // A local error ends the count whichever code it carries.
    broken = true;
    expect(await run(10)).toMatchObject({ outcome: "failed", error: "internal_error" });
    expect(kyoto()).toEqual({ outbound_stalls: 0, last_error: "internal_error" });
    broken = false;
    expect(await run(31)).toMatchObject({ outcome: "partial", error: "aborted" });
    expect(kyoto()).toEqual({ outbound_stalls: 1, last_error: "aborted" });
    f.db.sqlite.close();
  });

  it("gives the only store due for outbound the whole remaining time instead of a share for stores that will not run", async () => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    await runMinimoSync({ ...f, db });
    // Kyoto, sorted first, is the only store due for outbound, and its 31-day sweep needs about 64 seconds.
    f.db.sqlite.exec(`UPDATE store_settings SET booking_window_days = 30 WHERE store_id = 'kyoto';
      UPDATE minimo_sync_state SET last_attempt_at = '2000-01-01T00:00:00.000Z' WHERE store_id = 'kyoto';
      UPDATE minimo_sync_state SET next_outbound_at = '2030-01-01T00:00:00.000Z' WHERE store_id <> 'kyoto'`);
    f.advance(31 * 60_000);
    const fetchImpl: typeof fetch = async (input, init) => {
      f.advance(2000);
      return f.fetchImpl(input, init);
    };
    const result = await runMinimoSync({ ...f, db, fetchImpl });
    expect(result.stores[0]).toMatchObject({ storeId: "kyoto", outcome: "complete", dates: 31 });
    f.db.sqlite.close();
  });

  it.each([
    { status: "confirmed", origin: "minimo", expiry: null, closed: 2 },
    { status: "pending_approval", origin: null, expiry: null, closed: 2 },
    { status: "pending_approval", origin: null, expiry: "2026-09-29 03:00:00", closed: 2 },
    { status: "pending_approval", origin: null, expiry: "2026-09-20 00:00:00", closed: 1 }
  ])("honors local $status with expiry $expiry and no matching remote booking", async ({ status, origin, expiry, closed }) => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    // No remote booking covers the local 16:00-17:00 JST interval.
    f.db.sqlite.exec("INSERT INTO customers (id, display_name) VALUES ('labeled-customer', 'labeled')");
    f.db.sqlite.prepare(`INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, source, status,
      start_at, end_at, duration_minutes, idempotency_key, reservation_origin, pending_expires_at) VALUES ('labeled', 'kyoto', 'service_kyoto_default_60',
      'labeled-customer', ?, 'admin', ?, '2026-09-30T07:00:00.000Z', '2026-09-30T08:00:00.000Z', 60, 'labeled-key', ?, ?)`)
      .run(f.accounts[0].staff[0].resourceId, status, origin, expiry);
    expect((await runMinimoSync({ ...f, db: f.db as unknown as D1Database })).stores[0]).toMatchObject({ outcome: "complete", closed });
    if (closed === 2) expect(f.remote.get("salon-kyoto:2026-09-30")).toEqual(["2026-09-30 13:00:00"]);
    f.db.sqlite.close();
  });

  it("retains uncertain writes and never automatically retries their schedule POST", async () => {
    const f = fixture("apply");
    f.uncertain();
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    const count = f.requests.filter((request) => request.path.includes("/api/") && request.method === "POST").length;
    expect(count).toBeGreaterThan(0);
    expect((f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_schedule_state WHERE status = 'pending'").get() as { n: number }).n).toBeGreaterThan(0);
    f.advance(61 * 60_000);
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(f.requests.filter((request) => request.path.includes("/api/") && request.method === "POST")).toHaveLength(count);
    f.db.sqlite.close();
  });

  it.each(["missing", "unknown"])("keeps retained Minimo bookings occupied when the remote booking is %s", async (kind) => {
    const f = fixture("apply");
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    f.db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'");
    f.booking("13:00");
    f.advance(31 * 60_000);
    const moved = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(allStores(moved).every((store) => store.updated === 1 && store.reopened === 0)).toBe(true);
    const held = () => f.db.sqlite.prepare(`SELECT store_id, status, (SELECT COUNT(*) FROM slot_locks
      WHERE owner_type = 'external_block' AND owner_id = external_blocks.id) AS locks
      FROM external_blocks WHERE source = 'minimo' ORDER BY store_id`).all() as { status: string; locks: number }[];
    const before = held();
    expect(before.map((block) => [block.status, block.locks > 0])).toEqual(Array(4).fill(["active", true]));
    f.booking("13:00", kind === "unknown" ? 999 : 1, kind !== "missing");
    f.advance(31 * 60_000);
    const uncertain = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    for (const store of allStores(uncertain)) expect(store.reopened).toBe(0);
    // Each block stays active and keeps every slot lock it held.
    expect(held()).toEqual(before);
    f.db.sqlite.close();
  });

  it("keeps a challenged 429's Retry-After as a cooldown that resuming the hold cannot shorten", async () => {
    const f = fixture("apply");
    f.throttle("7200", true);
    const first = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(first.stores[0]).toMatchObject({ outcome: "failed", error: "challenge" });
    expect(f.db.sqlite.prepare("SELECT paused_reason, rate_limited_until FROM minimo_sync_state WHERE paused_reason IS NOT NULL").all())
      .toEqual([{ paused_reason: "challenge", rate_limited_until: new Date(f.now() + 7_200_000).toISOString() }]);
    // Same column the operator's resume clears in src/admin/minimo-sync.ts; the cooldown must survive it.
    f.db.sqlite.prepare("UPDATE minimo_sync_state SET paused_reason = NULL").run();
    const count = f.requests.length;
    f.advance(60 * 60_000);
    const second = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(allStores(second).every((store) => store.error === "rate_limited")).toBe(true);
    expect(f.requests).toHaveLength(count);
    f.db.sqlite.close();
  });

  it("records a challenged 429 hold even when Retry-After names the last instant a Date can hold", async () => {
    const f = fixture("apply");
    f.throttle("Sat, 13 Sep 275760 00:00:00 GMT", true);
    // Every clock read moves 1 ms, so the failure is saved after the Retry-After was read.
    const ticking = { ...f, now: () => { f.advance(1); return f.now(); } };
    const first = await runMinimoSync({ ...ticking, db: f.db as unknown as D1Database });
    expect(first.stores[0]).toMatchObject({ outcome: "failed", error: "challenge" });
    expect(f.db.sqlite.prepare("SELECT rate_limited_until FROM minimo_sync_state").get())
      .toEqual({ rate_limited_until: new Date(8_640_000_000_000_000).toISOString() });
    const count = f.requests.length;
    const second = await runMinimoSync({ ...ticking, db: f.db as unknown as D1Database });
    expect(allStores(second).every((store) => store.outcome === "attention" && store.error === "provider_paused")).toBe(true);
    expect(f.requests).toHaveLength(count);
    f.db.sqlite.close();
  });

  it("honors a long Retry-After even when its ISO timestamp uses an extended year", async () => {
    const f = fixture("apply");
    f.throttle("999999999999");
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(f.db.sqlite.prepare("SELECT rate_limited_until FROM minimo_sync_state").all())
      .toEqual([{ rate_limited_until: new Date(f.now() + 999_999_999_999_000).toISOString() }]);
    const count = f.requests.length;
    // Past the store's own 30-minute cooldown, only the Retry-After still holds the stores.
    f.advance(31 * 60_000);
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    expect(f.requests).toHaveLength(count);
    f.db.sqlite.close();
  });

  it("serializes concurrent complete sweeps so an account cannot bypass another run's restriction", async () => {
    const f = fixture("apply");
    let signalStarted!: () => void;
    let resume!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let pause = true;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (pause && String(input).includes("/api/") && init?.method === "GET") {
        pause = false;
        signalStarted();
        await paused;
      }
      return f.fetchImpl(input, init);
    };
    const first = runMinimoSync({ ...f, db: f.db as unknown as D1Database, fetchImpl });
    await started;
    try {
      const count = f.requests.length;
      await runMinimoSync({ ...f, db: f.db as unknown as D1Database, fetchImpl });
      expect(f.requests).toHaveLength(count);
    } finally {
      resume();
      await first;
      f.db.sqlite.close();
    }
  });

  it("accepts an added or removed stylist on a store with imports and owned closures, but not a moved imported pair", async () => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    f.db.sqlite.exec(`INSERT INTO store_resources (id, store_id, name, resource_type)
      VALUES ('resource_kyoto_second', 'kyoto', 'Second calendar', 'staff_calendar')`);
    const first = f.accounts[0].staff[0];
    const second = { rimaUserId: "artist-kyoto-second", resourceId: "resource_kyoto_second", maxDurationMinutes: 90 };
    // The salon's schedule always lists both stylists; only the mapping changes.
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/staffs")) return Response.json({ staffs: [{ staff_id: first.rimaUserId }, { staff_id: second.rimaUserId }] });
      const response = await f.fetchImpl(input, init);
      if (!url.pathname.endsWith("/schedule") || init?.method !== "GET") return response;
      const body = await response.json() as { entries: unknown[] };
      body.entries.push({ staff: { rima_user_id: second.rimaUserId }, schedule: [], reservation: [] });
      return Response.json(body);
    };
    const run = (staff: typeof first[]) => runMinimoSync({ ...f, db, fetchImpl,
      env: { ...f.env, MINIMO_ACCOUNTS_JSON: JSON.stringify([{ ...f.accounts[0], staff }]) } });
    expect((await run([first])).stores[0]).toMatchObject({ outcome: "complete", imported: 1, closed: 1 });
    f.advance(31 * 60_000);
    expect((await run([first, second])).stores[0]).toMatchObject({ outcome: "complete" });
    f.advance(31 * 60_000);
    expect((await run([first])).stores[0]).toMatchObject({ outcome: "complete" });
    f.advance(31 * 60_000);
    expect((await run([{ ...first, resourceId: second.resourceId }])).stores[0])
      .toMatchObject({ outcome: "attention", error: "minimo_config_changed" });
    f.db.sqlite.close();
  });

  it("refuses to move a stylist's pair while it owns a current closure, even without an import", async () => {
    const f = fixture("apply");
    f.booking("10:00", 1, false);
    f.db.sqlite.exec(`INSERT INTO store_resources (id, store_id, name, resource_type)
      VALUES ('resource_kyoto_second', 'kyoto', 'Second calendar', 'staff_calendar')`);
    const run = (resourceId: string) => runMinimoSync({ ...f, db: f.db as unknown as D1Database, env: { ...f.env,
      MINIMO_ACCOUNTS_JSON: JSON.stringify([{ ...f.accounts[0], staff: [{ ...f.accounts[0].staff[0], resourceId }] }]) } });
    expect((await run(f.accounts[0].staff[0].resourceId)).stores[0]).toMatchObject({ outcome: "complete", imported: 0, closed: 1 });
    f.advance(31 * 60_000);
    // The owned 13:00 was closed for the old resource's booking; the new resource is free, so it would reopen.
    expect((await run("resource_kyoto_second")).stores[0]).toMatchObject({ outcome: "attention", error: "minimo_config_changed" });
    expect(f.remote.get("salon-kyoto:2026-09-29")).toEqual(["2026-09-29 16:00:00"]);
    f.db.sqlite.close();
  });

  it("refuses a salon change once the store holds Minimo data, before any request", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    expect((await runMinimoSync({ ...f, db: f.db as unknown as D1Database })).stores[0]).toMatchObject({ imported: 1 });
    const requests = f.requests.length;
    f.advance(31 * 60_000);
    const env = { ...f.env, MINIMO_ACCOUNTS_JSON: JSON.stringify([{ ...f.accounts[0], salonId: "salon-elsewhere" }]) };
    expect((await runMinimoSync({ ...f, env, db: f.db as unknown as D1Database })).stores[0])
      .toMatchObject({ outcome: "attention", error: "minimo_config_changed" });
    expect(f.requests).toHaveLength(requests);
    f.db.sqlite.close();
  });

  it("refuses to move a stylist's pair while it owns a slot only through a pending write's plan", async () => {
    const f = fixture("apply");
    f.booking("10:00", 1, false);
    f.answerPosts("200-not-applied");
    f.db.sqlite.exec(`INSERT INTO store_resources (id, store_id, name, resource_type)
      VALUES ('resource_kyoto_second', 'kyoto', 'Second calendar', 'staff_calendar')`);
    const run = (resourceId: string) => runMinimoSync({ ...f, db: f.db as unknown as D1Database, env: { ...f.env,
      MINIMO_ACCOUNTS_JSON: JSON.stringify([{ ...f.accounts[0], staff: [{ ...f.accounts[0].staff[0], resourceId }] }]) } });
    expect((await run(f.accounts[0].staff[0].resourceId)).stores[0]).toMatchObject({ error: "minimo_write_unverified" });
    // The day's first write never showed in the read-back, so only the pending plan owns the closed 13:00.
    expect(f.db.sqlite.prepare("SELECT status, owned_json, pending_owned_json FROM minimo_schedule_state WHERE date = '2026-09-29'").get())
      .toEqual({ status: "pending", owned_json: "{}", pending_owned_json: JSON.stringify({ "artist-kyoto": ["2026-09-29T04:00:00.000Z"] }) });
    f.advance(31 * 60_000);
    expect((await run("resource_kyoto_second")).stores[0]).toMatchObject({ outcome: "attention", error: "minimo_config_changed" });
    f.db.sqlite.close();
  });

  it("reports a deactivated mapped calendar as attention waiting for review, not as a failed run", async () => {
    const f = fixture("apply");
    f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
    f.db.sqlite.prepare("UPDATE store_resources SET active = 0 WHERE id = ?").run(f.accounts[0].staff[0].resourceId);
    const db = f.db as unknown as D1Database;
    expect((await runMinimoSync({ ...f, db })).stores[0])
      .toMatchObject({ outcome: "attention", error: "minimo_resource_invalid" });
    expect(f.requests).toHaveLength(0);
    // On the store's first run the failure comes before any state row, and the operator status still shows it.
    const status = await getAdminMinimoStatus({ db, env: f.env, now: f.now,
      admin: { id: "operator", email: "operator@example.test", role: "system_admin", staff_member_id: null, store_id: null } });
    expect(status.ok && status.stores).toEqual([expect.objectContaining({ storeId: "kyoto", inboundError: "minimo_resource_invalid",
      pausedReason: null, nextAttemptAt: new Date(f.now()).toISOString() })]);
    const readRow = () => f.db.sqlite.prepare(
      "SELECT config_hash, inbound_error, next_inbound_at, last_error, last_attempt_at FROM minimo_sync_state WHERE store_id = 'kyoto'").get();
    const failed = readRow() as { config_hash: string; last_error: string | null };
    // The row is bound to the connection it was written for, and only the inbound phase ran (outbound waits for a pass).
    expect(failed.config_hash).toBe(await minimoConnectionHash(f.accounts[0]));
    expect(failed.last_error).toBeNull();
    // Once the calendar is active again, the store waits for the inbound retry time that row recorded, then syncs from it.
    f.db.sqlite.exec("UPDATE store_resources SET active = 1");
    // Ten minutes from the failed run, the retry time is out of reach of a run started six minutes in (180 s allowance) ...
    f.advance(6 * 60_000);
    // (the outbound phase is skipped too: the row has no inbound pass behind it yet).
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ outcome: "skipped", error: "inbound_not_ready" });
    expect(f.requests).toHaveLength(0);
    // ... and the skipped run leaves the recorded retry time and errors as they were.
    expect(readRow()).toEqual(failed);
    f.advance(4 * 60_000);
    expect((await runMinimoSync({ ...f, db })).stores[0]).toMatchObject({ outcome: "complete", imported: 1, closed: 1 });
    f.db.sqlite.close();
  });

  it("records an outbound local failure on a store with no state row against its own columns", async () => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    const account = f.accounts[0];
    const lease = (await claimStoreLease(db, "kyoto", [account.staff[0].resourceId], f.now()))!;
    await recordMinimoLocalFailure({ db, lease, account, code: "minimo_staff_missing", nowMs: f.now(), runStartMs: f.now() - 60_000,
      phase: "outbound", outboundStalls: 1 });
    // The row is created without the stall count, with the outbound error and retry time counted from the run's start.
    expect(f.db.sqlite.prepare(`SELECT last_error, next_outbound_at, inbound_error, next_inbound_at, outbound_stalls
      FROM minimo_sync_state WHERE store_id = 'kyoto'`).get()).toEqual({ last_error: "minimo_staff_missing",
      next_outbound_at: new Date(f.now() - 60_000 + account.intervalMinutes * 60_000).toISOString(),
      inbound_error: null, next_inbound_at: "1970-01-01T00:00:00.000Z", outbound_stalls: 0 });
    f.db.sqlite.close();
  });

  it("allows a larger menu duration without changing salon or staff identity", async () => {
    const f = fixture("apply");
    await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    f.advance(31 * 60_000);
    const env = { ...f.env, MINIMO_ACCOUNTS_JSON: JSON.stringify(f.accounts.map((account) => ({ ...account,
      staff: account.staff.map((staff) => ({ ...staff, maxDurationMinutes: 120 })) }))) };
    const result = await runMinimoSync({ ...f, env, db: f.db as unknown as D1Database });
    for (const store of allStores(result)) expect(store.outcome).toBe("complete");
    f.db.sqlite.close();
  });

  it("imports long bookings but stops availability writes when the configured menu maximum is too short", async () => {
    const f = fixture("apply");
    const env = { ...f.env, MINIMO_ACCOUNTS_JSON: JSON.stringify(f.accounts.map((account) => ({ ...account,
      staff: account.staff.map((staff) => ({ ...staff, maxDurationMinutes: 60 })) }))) };
    const result = await runMinimoSync({ ...f, env, db: f.db as unknown as D1Database });
    for (const store of allStores(result)) expect(store).toMatchObject({ outcome: "attention", imported: 1,
      error: "minimo_duration_exceeds_mapping" });
    expect(f.requests.filter((request) => request.path.includes("/api/") && request.method === "POST")).toHaveLength(0);
    f.db.sqlite.close();
  });

  it.each([3, 10])("keeps syncing when a day reservation with status %i has a readable time, without importing it", async (status) => {
    const f = fixture("apply");
    const db = f.db as unknown as D1Database;
    f.booking("10:00", 1, false);
    await runMinimoSync({ ...f, db });
    expect(f.remote.get("salon-kyoto:2026-09-29")).toEqual(["2026-09-29 16:00:00"]);
    // The local block that closed 13:00 goes; only the held reservation now occupies it, and a new block closes 16:00.
    f.db.sqlite.prepare("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'").run();
    f.db.sqlite.prepare(`INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
      SELECT 'second-' || store_id, store_id, resource_id, 'admin_block', '2026-09-29T07:00:00.000Z', '2026-09-29T08:00:00.000Z', 'active'
      FROM external_blocks WHERE id LIKE 'local-%'`).run();
    f.booking("13:00", status);
    f.advance(31 * 60_000);
    const result = await runMinimoSync({ ...f, db });
    for (const store of allStores(result)) expect(store).toMatchObject({ outcome: "complete", imported: 0, reopened: 0 });
    // 13:00 stays closed on the held day's reservation alone.
    expect(f.remote.get("salon-kyoto:2026-09-29")).toEqual([]);
    expect((f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source = 'minimo'").get() as { n: number }).n).toBe(0);
    f.db.sqlite.close();
  });

  it("stops availability writes when a day reservation has a status it does not know", async () => {
    const f = fixture("apply");
    f.booking("13:00", 99);
    const result = await runMinimoSync({ ...f, db: f.db as unknown as D1Database });
    for (const store of allStores(result)) expect(store).toMatchObject({ outcome: "attention",
      error: "minimo_unknown_reservation_status" });
    expect(f.requests.filter((request) => request.path.includes("/api/") && request.method === "POST")).toHaveLength(0);
    f.db.sqlite.close();
  });

  it("does not dispatch a stale POST after a delayed pending-write database response", async () => {
    const f = fixture("apply");
    let delayed = false;
    const db = {
      prepare: f.db.prepare.bind(f.db),
      batch: async (statements: D1PreparedStatement[]) => {
        const result = await f.db.batch(statements);
        const pending = f.db.sqlite.prepare("SELECT 1 AS found FROM minimo_schedule_state WHERE store_id = 'kyoto' AND status = 'pending'").get();
        if (pending && !delayed) {
          delayed = true;
          f.advance(91_000);
          await claimStoreLease(f.db as unknown as D1Database, "kyoto", [f.accounts[0].staff[0].resourceId], f.now());
        }
        return result;
      }
    } as unknown as D1Database;
    const result = await runMinimoSync({ ...f, db });
    expect(result.stores[0].error).toBe("minimo_lease_lost");
    expect(f.requests.filter((request) => request.salon === "salon-kyoto" && request.path.includes("/api/") && request.method === "POST")).toHaveLength(0);
    expect(f.db.sqlite.prepare("SELECT status FROM minimo_schedule_state WHERE store_id = 'kyoto'").get()).toEqual({ status: "pending" });
    f.db.sqlite.close();
  });
});
