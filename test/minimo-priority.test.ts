import { describe, expect, it, onTestFinished } from "vitest";
import { claimStoreLease, releaseStoreLease } from "../src/minimo/state";
import { runMinimoPriority, runMinimoSync } from "../src/minimo/sync";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import { createMinimoFixture } from "./helpers/minimo";

const day = "2026-09-29";
const remoteKey = `salon-kyoto:${day}`;
const open = `${day} 16:00:00`;
const later = `${day} 18:00:00`;
// The batch that reads a day has this many statements: bookings, blocks, memos, closures and hours.
const DAY_READ = 5;

/** The days taken as a person left them. */
const accepted = (sqlite: ReturnType<typeof createMinimoFixture>["db"]["sqlite"]) =>
  sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE action = 'minimo_sync_accept' ORDER BY rowid").all()
    .map(row => JSON.parse(String(row.metadata_json)) as unknown);

async function afterSweep(twoOpenSlots = false) {
  const f = createMinimoFixture("apply");
  const sqlite = f.db.sqlite;
  onTestFinished(() => sqlite.close());
  const db = f.db as unknown as D1Database;
  const env = { ...f.env, ENVIRONMENT: "staging" };
  const sync = { env, db, pace: f.pace, now: f.now, fetchImpl: f.fetchImpl };
  if (twoOpenSlots) f.remote.set(remoteKey, [`${day} 13:00:00`, open, later]);
  await runMinimoSync(sync);
  expect(f.remote.get(remoteKey)).toEqual(twoOpenSlots ? [open, later] : [open]);
  f.requests.length = 0;
  f.advance(60_000);

  function book(store = 0, start = "07:00", end = "07:30", date = day) {
    const id = crypto.randomUUID();
    const { storeId, staff } = f.accounts[store];
    seedLockOwnerReservation(sqlite, {
      id, customerId: `customer-${id}`, storeId, resourceId: staff[0].resourceId, serviceId: `service_${storeId}_default_60`,
      startAt: `${date}T${start}:00.000Z`, endAt: `${date}T${end}:00.000Z`
    });
    return id;
  }
  const run = (reservationIds: string[], fetchImpl = f.fetchImpl) => runMinimoPriority({ ...sync, reservationIds, fetchImpl });
  const posts = () => f.requests.filter(r => r.method === "POST" && r.path.endsWith("/schedule"));
  const state = () => sqlite.prepare(`SELECT status, snapshot_json, owned_json FROM minimo_schedule_state
    WHERE store_id='kyoto' AND date=?`).get(day) as { status: string; snapshot_json: string; owned_json: string };
  return { ...f, sqlite, sync, run, posts, book, state };
}

describe("Minimo priority closure", () => {
  it("closes on first delivery, preserves sweep progress and ownership, and leaves reopening to cron", async () => {
    const f = await afterSweep();
    const id = f.book();
    f.sqlite.exec("UPDATE external_blocks SET status='cancelled' WHERE id='local-kyoto'");
    const progress = () => f.sqlite.prepare(`SELECT next_date, next_attempt_at, next_inbound_at, next_outbound_at,
      last_attempt_at, last_success_at, last_inbound_success_at, last_error, sweep_error, outbound_stalls
      FROM minimo_sync_state WHERE store_id='kyoto'`).get();
    const before = progress();
    expect(Date.parse(String(before?.next_outbound_at))).toBeGreaterThan(f.now());
    expect(await f.run([id, id])).toMatchObject({ closed: 1, days: 1, retry: [] });
    expect(f.remote.get(remoteKey)).toEqual([]);
    expect(f.requests.every(r => r.salon === "salon-kyoto")).toBe(true);
    expect(f.state().status).toBe("verified");
    expect(JSON.parse(f.state().owned_json)).toEqual({
      "artist-kyoto": [`${day}T04:00:00.000Z`, `${day}T07:00:00.000Z`]
    });
    expect(progress()).toEqual(before);
    expect((await f.run([id])).closed).toBe(0);
    expect(f.posts()).toHaveLength(1);
    f.sqlite.prepare("UPDATE reservations SET status='cancelled_by_admin' WHERE id=?").run(id);
    f.advance(30 * 60_000);
    await runMinimoSync(f.sync);
    expect(f.remote.get(remoteKey)).toEqual([`${day} 13:00:00`, open]);
  });

  it("serializes simultaneous redeliveries and performs a single write across the retry", async () => {
    const f = await afterSweep();
    const id = f.book();
    const results = await Promise.all([f.run([id]), f.run([id])]);
    expect(results.reduce((n, r) => n + r.closed, 0)).toBe(1);
    const retries = results.flatMap(r => r.retry);
    expect(retries).toEqual([id]);
    expect(await f.run(retries)).toMatchObject({ closed: 0, retry: [] });
    expect(f.posts()).toHaveLength(1);
  });

  it("combines the requested IDs for one day, excluding unrelated reservations and dates", async () => {
    const f = await afterSweep(true);
    const early = f.book();
    const late = f.book(0, "09:00", "09:30");
    f.book(1);
    const result = await f.run([late, early, late]);
    expect(result).toMatchObject({ closed: 2, days: 1 });
    expect(f.posts()).toHaveLength(1);
    expect(f.remote.get(remoteKey)).toEqual([]);
    expect(f.remote.get(`salon-osaka:${day}`)).toEqual([open]);
    expect(f.requests.every(r => r.salon === "salon-kyoto")).toBe(true);
  });

  it("uses the current time after a booking moves and leaves a different booking for its own delivery", async () => {
    const f = await afterSweep(true);
    const id = f.book();
    f.sqlite.prepare("UPDATE reservations SET start_at=?,end_at=? WHERE id=?")
      .run(`${day}T09:00:00.000Z`, `${day}T09:30:00.000Z`, id);
    f.book();
    expect((await f.run([id])).closed).toBe(1);
    expect(f.remote.get(remoteKey)).toEqual([open]);
  });

  it("protects a future start when an ongoing booking is extended", async () => {
    const f = await afterSweep();
    f.advance(414 * 60_000); // 15:55 JST
    await runMinimoSync(f.sync);
    const id = f.book(0, "06:45", "07:15");
    expect((await f.run([id])).closed).toBe(1);
    expect(f.remote.get(remoteKey)).toEqual([]);
  });

  it.each([null, "2026-09-29T00:02:00.000Z"])("protects an approval hold with expiry %s", async expires => {
    const f = await afterSweep();
    const id = f.book();
    f.sqlite.prepare("UPDATE reservations SET status='pending_approval', pending_expires_at=? WHERE id=?").run(expires, id);
    expect((await f.run([id])).closed).toBe(1);
    expect(f.remote.get(remoteKey)).toEqual([]);
  });

  it("skips cancelled, expired, ended, missing, unmapped and out-of-window bookings", async () => {
    const f = await afterSweep();
    const cancelled = f.book();
    const expired = f.book();
    f.sqlite.prepare("UPDATE reservations SET status='cancelled_by_customer' WHERE id=?").run(cancelled);
    f.sqlite.prepare("UPDATE reservations SET status='pending_approval', pending_expires_at=? WHERE id=?")
      .run(new Date(f.now()).toISOString(), expired);
    const ended = f.book(0, "00:00", "00:01");
    const future = f.book(0, "07:00", "07:30", "2026-10-01");
    const unmapped = f.book();
    f.sqlite.exec("INSERT INTO store_resources (id,store_id,name,resource_type) VALUES ('other','kyoto','Other','staff_calendar')");
    f.sqlite.prepare("UPDATE reservations SET resource_id='other' WHERE id=?").run(unmapped);
    expect((await f.run([cancelled, expired, ended, crypto.randomUUID(), future, unmapped])).closed).toBe(0);
    expect(f.posts()).toHaveLength(0);
    expect(f.remote.get(remoteKey)).toEqual([open]);
  });

  it.each(["held by an older version", "changed on Minimo"])("takes a day that was %s as it is, and owns only what it closes", async reason => {
    const f = await afterSweep();
    if (reason === "held by an older version") {
      f.sqlite.prepare("UPDATE minimo_schedule_state SET status='blocked' WHERE store_id='kyoto' AND date=?").run(day);
    }
    f.remote.set(remoteKey, [open, later]);
    f.sqlite.exec("UPDATE external_blocks SET status='cancelled' WHERE id='local-kyoto'");
    expect(await f.run([f.book()])).toMatchObject({ closed: 1, retry: [] });
    expect(f.remote.get(remoteKey)).toEqual([later]);
    expect(f.state()).toMatchObject({ status: "verified", owned_json: JSON.stringify({ "artist-kyoto": [`${day}T07:00:00.000Z`] }) });
    // The older version's baseline does not tell what a person did.
    expect(accepted(f.sqlite)).toEqual([{ date: day, closed: 0, opened: reason === "changed on Minimo" ? 1 : 0 }]);
  });

  it.each(["no acknowledgement", "unapplied"])("preserves a pending POST with %s, including on redelivery", async reason => {
    const f = await afterSweep();
    const id = f.book();
    if (reason === "unapplied") f.answerPosts("200-not-applied");
    else f.uncertain();
    const result = await f.run([id]);
    // A server error starts the store's cooldown, which outlasts the queue's retries.
    expect(result.retry).toEqual(reason === "unapplied" ? [id] : []);
    expect(f.state().status).toBe("pending");
    expect(f.posts()).toHaveLength(1);
    f.sqlite.prepare("UPDATE minimo_sync_state SET next_attempt_at=? WHERE store_id='kyoto'").run(new Date(f.now()).toISOString());
    expect((await f.run([id])).retry).toEqual([id]);
    expect(f.posts()).toHaveLength(1);
    expect(f.state().status).toBe("pending");
  });

  it("leaves a close whose answer was lost to the sweep after the store's cooldown", async () => {
    const f = await afterSweep();
    f.uncertain();
    expect(await f.run([f.book()])).toMatchObject({ closed: 0, retry: [], deferred: 1 });
    const statuses = [];
    for (const minutes of [29, 2]) {
      f.advance(minutes * 60_000);
      await runMinimoSync(f.sync);
      statuses.push(f.state().status);
    }
    expect(statuses).toEqual(["pending", "verified"]);
  });

  it.each(["landed", "never landed"])("settles a write that %s on another booking's delivery, once the marker is three minutes old", async write => {
    const f = await afterSweep(true);
    const first = f.book();
    let read = false;
    // The read-back of the first close shows a start that nobody planned.
    const fetchImpl: typeof fetch = async (url, init) => {
      const response = await f.fetchImpl(url, init);
      if (read || !f.posts().length || !String(url).includes("/schedule?")) return response;
      read = true;
      const body = await response.json() as { entries: { schedule: string[] }[] };
      body.entries[0].schedule.push(`${day} 11:00:00`);
      return Response.json(body);
    };
    if (write === "never landed") f.answerPosts("200-not-applied");
    expect(await f.run([first], fetchImpl)).toMatchObject({ closed: 0, retry: [first] });
    f.answerPosts("204");
    const second = f.book(0, "09:00", "09:30");
    f.advance(179_999);
    const asked = f.requests.length;
    expect(await f.run([second])).toMatchObject({ closed: 0, retry: [second] });
    expect(f.requests).toHaveLength(asked);
    expect(f.state().status).toBe("pending");
    f.advance(1);
    expect(await f.run([second])).toMatchObject({ closed: 1, retry: [], deferred: 0 });
    expect(f.state()).toMatchObject({ status: "verified",
      owned_json: JSON.stringify({ "artist-kyoto": [`${day}T04:00:00.000Z`, `${day}T09:00:00.000Z`] }) });
    // A delivery closes only its own booking's starts, so an unlanded close waits for its own retry.
    expect(f.remote.get(remoteKey)).toEqual(write === "landed" ? [] : [open]);
    expect(await f.run([first])).toMatchObject({ closed: write === "landed" ? 0 : 1, retry: [] });
    expect(f.remote.get(remoteKey)).toEqual([]);
  });

  it("takes a day that someone changed after an uncertain close as it is, and still closes the booked start", async () => {
    const f = await afterSweep(true);
    const id = f.book();
    f.answerPosts("200-not-applied");
    expect(await f.run([id])).toMatchObject({ closed: 0, retry: [id] });
    f.answerPosts("204");
    // A stylist opens 11:30, and the block behind the owned 13:00 goes.
    f.remote.set(remoteKey, [`${day} 11:30:00`, open, later]);
    f.sqlite.exec("UPDATE external_blocks SET status='cancelled' WHERE id='local-kyoto'");
    f.advance(180_000);
    expect(await f.run([id])).toMatchObject({ closed: 1, retry: [], deferred: 0 });
    expect(f.remote.get(remoteKey)).toEqual([`${day} 11:30:00`, later]);
    expect(f.state()).toMatchObject({ status: "verified", owned_json: JSON.stringify({ "artist-kyoto": [`${day}T07:00:00.000Z`] }) });
    expect(accepted(f.sqlite)).toEqual([{ date: day, closed: 0, opened: 1 }]);
  });

  it("saves a confirmed close and retries the booking when it moves during the read-back", async () => {
    const f = await afterSweep(true);
    const id = f.book();
    const fetchImpl: typeof fetch = (url, init) => {
      if (String(url).includes("/schedule?") && f.posts().length) {
        f.sqlite.prepare("UPDATE reservations SET start_at=?,end_at=? WHERE id=?")
          .run(`${day}T09:00:00.000Z`, `${day}T09:30:00.000Z`, id);
      }
      return f.fetchImpl(url, init);
    };
    expect(await f.run([id], fetchImpl)).toMatchObject({ closed: 1, retry: [id] });
    expect(f.state().status).toBe("verified");
    expect(f.remote.get(remoteKey)).toEqual([later]);
    expect(await f.run([id])).toMatchObject({ closed: 1, retry: [] });
    expect(f.remote.get(remoteKey)).toEqual([]);
  });

  it.each(["runner", "kyoto"])("yields to the %s lease and can close once released", async owner => {
    const f = await afterSweep();
    const id = f.book();
    const lease = (await claimStoreLease(f.sync.db, owner, [], f.now()))!;
    expect((await f.run([id])).retry).toEqual([id]);
    expect(f.requests).toHaveLength(0);
    await releaseStoreLease(f.sync.db, lease, f.now());
    expect((await f.run([id])).closed).toBe(1);
  });

  it("lets an imminent scheduled run take precedence", async () => {
    const f = await afterSweep();
    const id = f.book();
    f.advance(5 * 60_000 + 59_000); // 09:06:59 JST
    expect((await f.run([id])).retry).toEqual([id]);
    expect(f.requests).toHaveLength(0);
  });

  it("retries while a fresh completed inbound pass is missing", async () => {
    const f = await afterSweep();
    const id = f.book();
    f.advance(20 * 60_000);
    expect((await f.run([id])).retry).toEqual([id]);
    expect(f.requests).toHaveLength(0);
  });

  it("respects an unfinished inbound error but preserves the cursor after a completed inbound conflict", async () => {
    const f = await afterSweep();
    f.sqlite.exec(`UPDATE minimo_sync_state SET inbound_error='minimo_inbound_conflict', next_date='2026-09-30',
      sweep_error='minimo_write_review_required', outbound_stalls=1 WHERE store_id='kyoto'`);
    expect((await f.run([f.book()])).closed).toBe(1);
    expect(f.sqlite.prepare("SELECT next_date, sweep_error, outbound_stalls FROM minimo_sync_state WHERE store_id='kyoto'").get())
      .toEqual({ next_date: "2026-09-30", sweep_error: "minimo_write_review_required", outbound_stalls: 1 });
    const id = f.book(1);
    f.sqlite.prepare("UPDATE minimo_sync_state SET inbound_error='network_error',last_inbound_attempt_at=? WHERE store_id='osaka'")
      .run(new Date(f.now()).toISOString());
    expect((await f.run([id])).retry).toEqual([id]);
    expect(f.requests.some(r => r.salon === "salon-osaka")).toBe(false);
  });

  it.each([
    "config_hash='new-connection'",
    "sweep_mode='preview'",
    "next_attempt_at='2026-09-29T00:01:01.000Z'"
  ])("does not contact a store with %s", async change => {
    const f = await afterSweep();
    f.sqlite.exec(`UPDATE minimo_sync_state SET ${change} WHERE store_id='kyoto'`);
    await f.run([f.book()]);
    expect(f.requests).toHaveLength(0);
  });

  it("refuses a missing device binding before taking a lease or placing any store on hold", async () => {
    const f = await afterSweep();
    f.sqlite.exec("DELETE FROM job_leases");
    const accounts = f.accounts.map(({ password, ...account }, i) => ({
      ...account, connectorKey: btoa(String.fromCharCode(56 + i).repeat(32))
    }));
    const env = { ...f.sync.env, MINIMO_ACCOUNTS_JSON: JSON.stringify(accounts) };
    await expect(runMinimoPriority({ ...f.sync, env, reservationIds: [f.book()] }))
      .rejects.toThrow("minimo_connector_unavailable");
    expect(f.requests).toHaveLength(0);
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM job_leases").get()).toEqual({ n: 0 });
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_sync_state WHERE paused_reason IS NOT NULL").get())
      .toEqual({ n: 0 });
  });

  it.each(["off", "preview"])("does no external work with the %s switch", async mode => {
    const f = await afterSweep();
    await runMinimoPriority({ ...f.sync, env: { ...f.sync.env, MINIMO_SYNC_MODE: mode }, reservationIds: [f.book()] });
    expect(f.requests).toHaveLength(0);
  });

  it.each(["paused_reason='forbidden'", "rate_limited_until='2026-09-29T00:01:01.000Z'"])(
    "respects another store's provider restriction %s", async hold => {
      const f = await afterSweep();
      f.sqlite.exec(`UPDATE minimo_sync_state SET ${hold} WHERE store_id='nagoya'`);
      expect((await f.run([f.book()])).retry).toEqual([]);
      expect(f.requests).toHaveLength(0);
    });

  it("persists a 429 and stops both the current batch and later deliveries to other stores", async () => {
    const f = await afterSweep();
    f.throttle("5400");
    const result = await f.run([f.book(), f.book(1)]);
    expect(result.retry).toEqual([]);
    expect(f.requests).toHaveLength(1);
    expect(f.sqlite.prepare("SELECT last_error, rate_limited_until FROM minimo_sync_state WHERE rate_limited_until IS NOT NULL").all())
      .toEqual([{ last_error: "rate_limited", rate_limited_until: new Date(f.now() + 5_400_000).toISOString() }]);
    await f.run([f.book(2)]);
    expect(f.requests).toHaveLength(1);
  });

  it("checks the current menu duration before posting", async () => {
    const f = await afterSweep();
    const fetchImpl: typeof fetch = (url, init) => String(url).includes("/recruitment/menus")
      ? Promise.resolve(Response.json({ menus: [{ is_open: true, is_enable: true, time_required: 120 }] }))
      : f.fetchImpl(url, init);
    expect((await f.run([f.book()], fetchImpl)).closed).toBe(0);
    expect(f.posts()).toHaveLength(0);
  });

  it("targets the new day after a move, without touching the old date or outside starts", async () => {
    const f = await afterSweep();
    const id = f.book();
    const next = "2026-09-30";
    f.sqlite.prepare("UPDATE reservations SET start_at=?,end_at=?,duration_minutes=60 WHERE id=?")
      .run(`${next}T10:00:00.000Z`, `${next}T11:00:00.000Z`, id);
    // 90-minute starts ending at exactly 19:00 or starting at 20:00 are outside this booking.
    const key = `salon-kyoto:${next}`;
    const times = ["17:30", "19:00", "19:30", "20:00"].map(t => `${next} ${t}:00`);
    f.remote.set(key, times);
    expect(await f.run([id])).toMatchObject({ days: 1, closed: 2 });
    expect(f.remote.get(remoteKey)).toEqual([open]);
    expect(f.remote.get(key)).toEqual([times[0], times[3]]);
    expect(f.posts()).toHaveLength(1);
  });

  it("retries a booking moved to tomorrow during the first day read, then closes the new date only", async () => {
    const f = await afterSweep();
    const id = f.book();
    const next = "2026-09-30";
    const fetchImpl: typeof fetch = (url, init) => {
      if (String(url).includes(`/schedule?date=${day}`)) {
        f.sqlite.prepare("UPDATE reservations SET start_at=?,end_at=? WHERE id=?")
          .run(`${next}T07:00:00.000Z`, `${next}T07:30:00.000Z`, id);
      }
      return f.fetchImpl(url, init);
    };
    const result = await f.run([id], fetchImpl);
    expect(f.posts()).toHaveLength(0);
    expect(result.retry).toEqual([id]);
    expect((await f.run(result.retry)).closed).toBe(1);
    expect(f.remote.get(remoteKey)).toEqual([open]);
    expect(f.remote.get(`salon-kyoto:${next}`)).toEqual([`${next} 13:00:00`]);
  });

  it.each([
    ["inbound freshness", "remote re-read"],
    ["inbound freshness", "last local read"],
    ["approval", "last local read"],
    ["open start", "remote re-read"],
    ["open start", "last local read"]
  ])("stops if %s expires during the %s and removes any unsent marker", async (boundary, stage) => {
    const f = await afterSweep();
    if (boundary === "open start") {
      f.advance(417 * 60_000); // Fresh inbound at 15:58 JST, one second before 16:00 at delivery.
      await runMinimoSync(f.sync);
      f.requests.length = 0;
      f.advance(119_000);
    } else if (boundary === "inbound freshness") f.advance(18 * 60_000 + 59_000);
    const id = f.book();
    const before = f.now();
    if (boundary === "approval") {
      f.sqlite.prepare("UPDATE reservations SET status='pending_approval',pending_expires_at=? WHERE id=?")
        .run(new Date(before + 1_000).toISOString(), id);
    }
    const original = f.db.batch.bind(f.db);
    f.db.batch = async statements => {
      const rows = await original(statements);
      if (stage === "last local read" && statements.length === DAY_READ && f.state().status === "pending" && f.now() === before) {
        f.advance(2_000);
      }
      return rows;
    };
    let reads = 0;
    const fetchImpl: typeof fetch = (url, init) => {
      if (stage === "remote re-read" && String(url).includes("/schedule?") && ++reads === 2) f.advance(2_000);
      return f.fetchImpl(url, init);
    };
    const result = await f.run([id], fetchImpl);
    expect(f.now() - before).toBe(2_000);
    expect(f.posts()).toHaveLength(0);
    if (boundary !== "approval") expect(result.retry).toEqual([id]);
    expect(f.state().status).toBe("verified");
    expect(f.sqlite.prepare(`SELECT pending_snapshot_json, pending_owned_json FROM minimo_schedule_state
      WHERE store_id='kyoto' AND date=?`).get(day)).toEqual({ pending_snapshot_json: null, pending_owned_json: null });
    expect(f.remote.get(remoteKey)).toEqual([open]);
  });

  it.each([
    ["initial lookup", DAY_READ, 1],
    ["pending marker", 2, 2],
    ["final local lookup", DAY_READ, 3]
  ] as const)("retries only the affected booking after a temporary D1 export lock during %s", async (_, size, failAt) => {
    const f = await afterSweep();
    const kyoto = f.book(0, "06:55", "07:25");
    const osaka = f.book(1);
    const original = f.db.batch.bind(f.db);
    let failed = false;
    let reads = 0;
    f.db.batch = async statements => {
      if (statements.length === DAY_READ) reads++;
      if (!failed && statements.length === size && reads === failAt) {
        if (failAt === 3) expect(f.state().status).toBe("pending");
        failed = true;
        throw new Error("D1_ERROR: Currently processing a long-running export.");
      }
      return original(statements);
    };
    const result = await f.run([kyoto, osaka]);
    expect(failed).toBe(true);
    expect(result.retry).toEqual([kyoto]);
    expect(f.state().status).toBe("verified");
    expect(f.sqlite.prepare(`SELECT pending_snapshot_json, pending_owned_json FROM minimo_schedule_state
      WHERE store_id='kyoto' AND date=?`).get(day)).toEqual({ pending_snapshot_json: null, pending_owned_json: null });
    expect(f.posts().map(p => p.salon)).toEqual(["salon-osaka"]);
    expect((await f.run(result.retry)).closed).toBe(1);
    expect(f.posts().map(p => p.salon)).toEqual(["salon-osaka", "salon-kyoto"]);
  });

  it.each([2, 10])("limits cleanup attempts if a lock covers the final check and cleanup (%i failures)", async failures => {
    const f = await afterSweep();
    const id = f.book();
    const original = f.db.batch.bind(f.db);
    let blocked = 0;
    f.db.batch = async statements => {
      if (f.state().status === "pending" && blocked < failures) {
        blocked++;
        throw new Error("D1_ERROR: Currently processing a long-running export.");
      }
      return original(statements);
    };
    const result = await f.run([id]);
    expect(f.posts()).toHaveLength(0);
    // The last read, at most three rollback attempts, and one attempt to record a persistent hold.
    expect(blocked).toBe(failures === 2 ? 2 : 5);
    if (failures === 2) {
      expect(f.state().status).toBe("verified");
      expect(result.retry).toEqual([id]);
      expect((await f.run(result.retry)).closed).toBe(1);
    } else {
      expect(f.state().status).toBe("pending");
      expect(result).toMatchObject({ deferred: 0, retry: [id] });
    }
  });

  it("keeps a confirmed close when an export lock interrupts the check after it, and never resends the POST", async () => {
    const f = await afterSweep();
    const id = f.book();
    const original = f.db.batch.bind(f.db);
    let failed = false;
    f.db.batch = async statements => {
      if (!failed && statements.length === DAY_READ && f.posts().length === 1) {
        failed = true;
        throw new Error("D1_ERROR: Currently processing a long-running export.");
      }
      return original(statements);
    };
    const result = await f.run([id]);
    expect(failed).toBe(true);
    expect(result).toMatchObject({ closed: 1, retry: [] });
    expect(f.state().status).toBe("verified");
    expect(f.remote.get(remoteKey)).toEqual([]);
    expect(await f.run([id])).toMatchObject({ closed: 0, retry: [] });
    expect(f.posts()).toHaveLength(1);
  });

  it("reuses a renewed login for the same store on another day of the batch", async () => {
    const f = await afterSweep();
    f.sqlite.exec("UPDATE minimo_sync_state SET session_expires_at='2026-09-29T00:00:00.000Z' WHERE store_id='kyoto'");
    const result = await f.run([f.book(), f.book(0, "07:00", "07:30", "2026-09-30")]);
    expect(result).toMatchObject({ closed: 2, days: 2 });
    expect(f.requests.filter(r => r.path === "/salontool/login" && r.method === "POST")).toHaveLength(1);
  });

  it("continues with another store but pauses later days of the store that received a 500", async () => {
    const f = await afterSweep();
    const kyoto = f.book(0, "06:55", "07:25");
    const osaka = f.book(1);
    const tomorrow = f.book(0, "07:00", "07:30", "2026-09-30");
    let failures = 0;
    const fetchImpl: typeof fetch = (url, init) => {
      if (new Headers(init?.headers).get("cookie")?.includes("salon-kyoto")) {
        failures++;
        return Promise.resolve(new Response("maintenance", { status: 500 }));
      }
      return f.fetchImpl(url, init);
    };
    const result = await f.run([kyoto, osaka, tomorrow], fetchImpl);
    expect(failures).toBe(1);
    expect(f.sqlite.prepare("SELECT last_error FROM minimo_sync_state WHERE store_id='kyoto'").get())
      .toEqual({ last_error: "server_error" });
    expect(result.closed).toBe(1);
    expect(f.posts().map(p => p.salon)).toEqual(["salon-osaka"]);
    expect(f.remote.get(remoteKey)).toEqual([open]);
    expect(f.remote.get(`salon-osaka:${day}`)).toEqual([]);
  });

  it("stops after a rate limit even when its database record fails", async () => {
    const f = await afterSweep();
    f.sqlite.exec(`CREATE TRIGGER reject_failure BEFORE UPDATE OF consecutive_failures ON minimo_sync_state
      WHEN NEW.consecutive_failures>OLD.consecutive_failures BEGIN SELECT RAISE(ABORT, 'forced failure'); END`);
    f.throttle();
    await f.run([f.book(), f.book(1)]);
    expect(f.requests).toHaveLength(1);
    expect(f.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_sync_state WHERE rate_limited_until IS NOT NULL").get())
      .toEqual({ n: 0 });
  });

  it.each(["cancelled", "deadline", "remote edit"])("abandons a stale close on the remote re-read (%s)", async reason => {
    const f = await afterSweep();
    const id = f.book();
    let reads = 0;
    const fetchImpl: typeof fetch = (url, init) => {
      if (String(url).includes("/schedule?") && ++reads === 2) {
        if (reason === "deadline") f.advance(70_000);
        else if (reason === "remote edit") f.remote.set(remoteKey, [open, later]);
        else f.sqlite.prepare("UPDATE reservations SET status='cancelled_by_admin' WHERE id=?").run(id);
      }
      return f.fetchImpl(url, init);
    };
    const result = await f.run([id], fetchImpl);
    expect(reads).toBe(2);
    expect(result.retry).toEqual([id]);
    expect(f.posts()).toHaveLength(0);
    expect(f.state().status).toBe("verified");
  });
});
