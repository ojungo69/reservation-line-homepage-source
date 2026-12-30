import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nightlyReconcileKey, reservationRevertKey } from "../src/google/dedupe-key";
import { readOperationsHealth } from "../src/operations-health-query";
import { OperationsHealth } from "../src/operations-health";
import type { WorkerBindings } from "../src/bindings";
import { readMinimoHealth } from "../src/minimo/health";
import { meterMinimoD1 } from "../src/minimo/state";
import { runMinimoSync } from "../src/minimo/sync";
import { createMinimoFixture } from "./helpers/minimo";

const now = Date.parse("2026-09-30T00:00:00Z");
const old = "2026-09-29T23:30:00Z";
const recent = "2026-09-29T23:50:00Z";
const due = "2026-09-29T23:35:00Z";
const future = "2026-09-30T00:30:00Z";
const databases: DatabaseSync[] = [];

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  databases.push(sqlite);
  sqlite.exec([
    "CREATE TABLE stores (id TEXT PRIMARY KEY, google_calendar_id TEXT)",
    "CREATE TABLE reservations (id TEXT PRIMARY KEY, store_id TEXT, status TEXT, pending_expires_at TEXT, start_at TEXT)",
    "CREATE TABLE external_blocks (id TEXT PRIMARY KEY, store_id TEXT, status TEXT)",
    "CREATE TABLE calendar_sync_jobs (id TEXT PRIMARY KEY, owner_type TEXT, owner_id TEXT, google_action TEXT, status TEXT, attempts INTEGER, available_at TEXT, locked_until TEXT, updated_at TEXT, dedupe_key TEXT AS (id))",
    "CREATE INDEX idx_calendar_sync_jobs_status_available ON calendar_sync_jobs(status, available_at)",
    "CREATE TABLE google_calendar_import_jobs (id TEXT PRIMARY KEY, status TEXT, attempt_count INTEGER, next_run_at TEXT, locked_until TEXT, updated_at TEXT, dedupe_key TEXT AS (id))",
    "CREATE INDEX idx_google_import_jobs_status_next_run ON google_calendar_import_jobs(status, next_run_at)",
    "CREATE TABLE notification_jobs (id TEXT PRIMARY KEY, reservation_id TEXT, recipient_type TEXT, template_key TEXT, status TEXT, attempts INTEGER, available_at TEXT, locked_until TEXT, updated_at TEXT)",
    "CREATE INDEX idx_notification_jobs_status_available ON notification_jobs(status, available_at)",
    "CREATE TABLE audit_logs (target_type TEXT, target_id TEXT, action TEXT)",
    "INSERT INTO stores VALUES ('store', 'calendar')",
    "INSERT INTO reservations VALUES ('reservation', 'store', 'confirmed', NULL, '2026-10-01T00:00:00Z')",
    "INSERT INTO external_blocks VALUES ('block', 'store', 'active')"
  ].join(";") + ";");
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return { first: async () => sqlite.prepare(sql).get(...args as []) };
        }
      };
    }
  } as unknown as D1Database;
  const check = (flags: Record<string, string> = {}) =>
    readOperationsHealth(db, flags, now);
  return { sqlite, db, check };
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.restoreAllMocks();
});

describe("private operations health", () => {
  it("returns the fixed GET contract for healthy, stalled and unreadable evidence", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { sqlite, db } = fixture();
    const entrypoint = new OperationsHealth({} as ExecutionContext, { DB: db } as WorkerBindings);
    const get = () => entrypoint.fetch(new Request("https://ops.internal/job-health"));
    const healthy = await get();
    expect(healthy.status).toBe(200);
    expect(healthy.headers.get("Cache-Control")).toBe("no-store");
    expect(await healthy.json()).toEqual({ status: "ok", sources: [] });

    sqlite.prepare("INSERT INTO calendar_sync_jobs VALUES (?, 'reservation', 'reservation', 'upsert', 'queued', 0, ?, NULL, ?)")
      .run("private-job-id", due, old);
    sqlite.prepare("INSERT INTO google_calendar_import_jobs VALUES (?, 'queued', 0, ?, NULL, ?)")
      .run("private-import-id", due, old);
    sqlite.prepare("INSERT INTO notification_jobs VALUES (?, 'reservation', 'customer', 'reservation_confirmed', 'queued', 0, ?, NULL, ?)")
      .run("private-notification-id", due, old);
    const stalled = await get();
    expect(stalled.status).toBe(503);
    expect(await stalled.json()).toEqual({ status: "stalled", sources: ["calendar", "google_import", "notification"] });

    sqlite.exec("DROP TABLE notification_jobs");
    const unavailable = await get();
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ status: "unknown", sources: [] });
  });

  it.each([
    ["POST", "/job-health"], ["GET", "/job-health?sql=select"], ["GET", "/"],
    ["POST", "/minimo-health"], ["GET", "/minimo-health?sql=select"], ["GET", "/minimo-health/"],
    ["POST", "/minimo-events"], ["GET", "/minimo-events?sql=select"], ["GET", "/minimo-events/"],
    ["POST", "/app-push-health"], ["GET", "/app-push-health?sql=select"], ["GET", "/app-push-health/"]
  ])("refuses %s %s before querying D1", async (method, path) => {
    const prepare = vi.fn(() => { throw new Error("must not query D1"); });
    const entrypoint = new OperationsHealth({} as ExecutionContext, { DB: { prepare } } as unknown as WorkerBindings);
    const response = await entrypoint.fetch(new Request(`https://ops.internal${path}`, { method }));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("gives the nightly comparison and its rewrites an hour to get their turn", async () => {
    const { sqlite, check } = fixture();
    const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    // In these tables the ID is also the deduplication key.
    const wait = (minutes: number, status: string, lock: string | null, version = "1", comparison = nightlyReconcileKey("calendar", "2026-09-30")) => {
      sqlite.exec("DELETE FROM calendar_sync_jobs; DELETE FROM google_calendar_import_jobs");
      sqlite.prepare("INSERT INTO calendar_sync_jobs VALUES (?, 'reservation', 'reservation', 'upsert', ?, 0, ?, ?, ?)")
        .run(reservationRevertKey("r", "e", version), status, minutesAgo(minutes), lock, minutesAgo(minutes));
      sqlite.prepare("INSERT INTO google_calendar_import_jobs VALUES (?, ?, 0, ?, ?, ?)")
        .run(comparison, status, minutesAgo(minutes), lock, minutesAgo(minutes));
      return check();
    };
    expect(await wait(59, "queued", null)).toEqual({ calendar: false, import: false, notification: false });
    expect(await wait(61, "queued", null)).toEqual({ calendar: true, import: true, notification: false });
    expect(await wait(61, "retryable", null)).toEqual({ calendar: true, import: true, notification: false });
    // Long keys are shortened.
    expect(await wait(59, "queued", null, "1".repeat(300), nightlyReconcileKey("c".repeat(300), "2026-09-30"))).toEqual({ calendar: false, import: false, notification: false });
    // The comparison after a lost sync token belongs to no night.
    expect(await wait(59, "queued", null, "1", "calendar:full_reconcile:sync_token_expired")).toEqual({ calendar: false, import: true, notification: false });
    // A claim that was lost is not waiting for its turn.
    expect(await wait(21, "processing", minutesAgo(1))).toEqual({ calendar: true, import: true, notification: false });
  });

  it("detects only stale due and expired-lease work across the three dispatchers", async () => {
    const { sqlite, check } = fixture();
    expect(await check()).toEqual({ calendar: false, import: false, notification: false });
    sqlite.prepare("INSERT INTO calendar_sync_jobs VALUES (?, 'reservation', 'reservation', 'upsert', ?, 0, ?, NULL, ?)")
      .run("calendar-future", "retryable", future, old);
    sqlite.prepare("INSERT INTO google_calendar_import_jobs VALUES (?, ?, 0, ?, NULL, ?)")
      .run("import-recent", "queued", recent, recent);
    sqlite.prepare("INSERT INTO notification_jobs VALUES (?, 'reservation', 'customer', 'reservation_confirmed', ?, 0, ?, NULL, ?)")
      .run("notification-terminal", "dead", due, old);
    expect(await check()).toEqual({ calendar: false, import: false, notification: false });

    sqlite.prepare("INSERT INTO calendar_sync_jobs VALUES (?, 'reservation', 'reservation', 'upsert', ?, 0, ?, NULL, ?)")
      .run("calendar-due", "queued", due, old);
    sqlite.prepare("INSERT INTO google_calendar_import_jobs VALUES (?, ?, 1, ?, NULL, ?)")
      .run("import-due", "retryable", due, old);
    sqlite.prepare("INSERT INTO notification_jobs VALUES (?, 'reservation', 'customer', 'reservation_confirmed', ?, 0, ?, NULL, ?)")
      .run("notification-due", "queued", due, old);
    expect(await check()).toEqual({ calendar: true, import: true, notification: true });

    sqlite.exec("DELETE FROM calendar_sync_jobs WHERE id = 'calendar-due'; DELETE FROM google_calendar_import_jobs WHERE id = 'import-due'; DELETE FROM notification_jobs WHERE id = 'notification-due'");
    sqlite.prepare("INSERT INTO calendar_sync_jobs VALUES (?, 'reservation', 'reservation', 'upsert', 'processing', 1, ?, ?, ?)")
      .run("calendar-lease", due, due, old);
    sqlite.prepare("INSERT INTO google_calendar_import_jobs VALUES (?, 'processing', 1, ?, ?, ?)")
      .run("import-lease", due, due, old);
    sqlite.prepare("INSERT INTO notification_jobs VALUES (?, 'reservation', 'customer', 'reservation_confirmed', 'processing', 1, ?, ?, ?)")
      .run("notification-lease", due, due, old);
    expect(await check()).toEqual({ calendar: true, import: true, notification: true });

    // Exhausted claims still need the next dispatcher to dead-letter them.
    // If that dispatcher stops, the remaining processing rows must not look healthy.
    sqlite.exec("UPDATE calendar_sync_jobs SET attempts = 5 WHERE id = 'calendar-lease'; UPDATE google_calendar_import_jobs SET attempt_count = 5 WHERE id = 'import-lease'; UPDATE notification_jobs SET attempts = 5 WHERE id = 'notification-lease'");
    expect(await check()).toEqual({ calendar: true, import: true, notification: true });

    sqlite.prepare("UPDATE calendar_sync_jobs SET locked_until = ? WHERE id = 'calendar-lease'").run(future);
    sqlite.prepare("UPDATE google_calendar_import_jobs SET locked_until = ? WHERE id = 'import-lease'").run(future);
    sqlite.prepare("UPDATE notification_jobs SET locked_until = ? WHERE id = 'notification-lease'").run(future);
    expect(await check()).toEqual({ calendar: false, import: false, notification: false });
  });

  it("reports a stalled transfer delete for a confirmed reservation even without a destination calendar", async () => {
    const { sqlite, check } = fixture();
    sqlite.prepare("INSERT INTO calendar_sync_jobs VALUES (?, 'reservation', 'reservation', 'delete', 'queued', 0, ?, NULL, ?)")
      .run("ordinary-delete", due, old);
    expect((await check()).calendar).toBe(false);
    sqlite.exec("UPDATE calendar_sync_jobs SET id = 'transfer-delete:old:event'");
    expect((await check()).calendar).toBe(true);
    sqlite.exec("UPDATE stores SET google_calendar_id = NULL");
    expect((await check()).calendar).toBe(true);
    sqlite.prepare("UPDATE calendar_sync_jobs SET status = 'retryable', available_at = ?").run(future);
    expect((await check()).calendar).toBe(false);
    sqlite.prepare("UPDATE calendar_sync_jobs SET status = 'processing', locked_until = ?").run(due);
    expect((await check()).calendar).toBe(true);
    sqlite.exec("UPDATE calendar_sync_jobs SET google_action = 'upsert'");
    expect((await check()).calendar).toBe(false);
    sqlite.exec("UPDATE calendar_sync_jobs SET google_action = 'delete', owner_type = 'external_block', owner_id = 'block'");
    expect((await check()).calendar).toBe(false);
  });

  it("reports stalled series until handled even if the first booking was cancelled", async () => {
    const { sqlite, check } = fixture();
    sqlite.prepare("INSERT INTO notification_jobs VALUES ('series','reservation','customer','reservation_series_confirmed','queued',0,?,NULL,?)")
      .run(due, old);
    expect((await check()).notification).toBe(true);
    sqlite.exec("UPDATE reservations SET status='cancelled_by_admin'");
    expect((await check()).notification).toBe(true);
    sqlite.exec("UPDATE notification_jobs SET recipient_type='owner'");
    expect((await check()).notification).toBe(false);
    sqlite.exec("UPDATE notification_jobs SET recipient_type='customer', reservation_id=NULL");
    expect((await check()).notification).toBe(true);
    sqlite.exec("INSERT INTO audit_logs VALUES ('notification_jobs','series','admin_sync_job_acknowledged')");
    expect((await check()).notification).toBe(false);
  });

  it("ignores acknowledged, retired, ineligible and disabled work without replaying it", async () => {
    const { sqlite, check } = fixture();
    sqlite.prepare("INSERT INTO calendar_sync_jobs VALUES (?, 'reservation', 'reservation', 'insert', 'queued', 0, ?, NULL, ?)")
      .run("old-action", due, old);
    sqlite.prepare("INSERT INTO google_calendar_import_jobs VALUES (?, 'queued', 0, ?, NULL, ?)")
      .run("disabled-import", due, old);
    sqlite.prepare("INSERT INTO notification_jobs VALUES (?, 'reservation', 'customer', 'change_request_approved', 'queued', 0, ?, NULL, ?)")
      .run("retired", due, old);
    sqlite.prepare("INSERT INTO notification_jobs VALUES (?, 'reservation', 'customer', 'reservation_confirmed', 'queued', 0, ?, NULL, ?)")
      .run("acknowledged", due, old);
    sqlite.exec("INSERT INTO audit_logs VALUES ('notification_jobs', 'acknowledged', 'admin_sync_job_acknowledged')");
    expect(await check({ GOOGLE_IMPORT_ENABLED: "false" }))
      .toEqual({ calendar: false, import: false, notification: false });

    sqlite.prepare("INSERT INTO notification_jobs VALUES (?, NULL, 'owner', 'daily_ops_summary', 'queued', 0, ?, NULL, ?)")
      .run("disabled-system", due, old);
    expect(await check({ DAILY_OPS_SUMMARY_DISPATCH_ENABLED: "false" }))
      .toEqual({ calendar: false, import: true, notification: false });
    expect(await check({ DAILY_OPS_SUMMARY_DISPATCH_ENABLED: "true" }))
      .toEqual({ calendar: false, import: true, notification: true });
  });

  it("rejects malformed D1 evidence instead of reporting a healthy state", async () => {
    const broken = { prepare: () => ({ bind: () => ({ first: async () => ({ calendar: 0 }) }) }) };
    await expect(readOperationsHealth(broken as unknown as D1Database, {}, now))
      .rejects.toThrow("operations_health_invalid_result");
  });
});

function minimoFixture(at = now) {
  const f = createMinimoFixture("apply");
  databases.push(f.db.sqlite);
  const db = f.db as unknown as D1Database;
  const env = { ...f.env, DB: db } as unknown as WorkerBindings;
  const ago = (ms: number) => new Date(at - ms).toISOString();
  const store = (storeId: string, inbound: string | null, paused: string | null = null,
    sweep: { success?: string | null; next?: string; error?: string; stalls?: number } = {}) =>
    f.db.sqlite.prepare(`INSERT INTO minimo_sync_state (store_id, config_hash, next_attempt_at, last_attempt_at, last_inbound_success_at,
      paused_reason, last_success_at, next_outbound_at, last_error, outbound_stalls) VALUES (?, 'private-hash', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(storeId, ago(0), ago(0), inbound, paused, sweep.success === undefined ? ago(0) : sweep.success,
        sweep.next ?? "1970-01-01T00:00:00.000Z", sweep.error ?? null, sweep.stalls ?? 0);
  // Only a write that may open keeps the plan's rights; a close-only write on a blocked day stores none.
  const day = (storeId: string, date: string, status: string, updatedAt = ago(HOUR), rights: string | null = null) =>
    f.db.sqlite.prepare(`INSERT INTO minimo_schedule_state (store_id, date, snapshot_json, owned_json, status, updated_at, pending_owned_json)
      VALUES (?, ?, '{}', '{}', ?, ?, ?)`).run(storeId, date, status, updatedAt, rights);
  return { ...f, db, env, ago, store, day, read: () => readMinimoHealth(env, at) };
}

const HOUR = 60 * 60 * 1000;

describe("private Minimo health", () => {
  it("returns only held dates from tomorrow and each store's state, in configuration order", async () => {
    const { db, env, ago, store, day } = minimoFixture();
    for (const id of ["wakayama", "nagoya", "osaka", "kyoto"]) store(id, ago(0), id === "osaka" ? "private-reason" : null);
    day("kyoto", "2026-10-03", "blocked");
    day("kyoto", "2026-10-01", "pending");
    day("kyoto", "2026-09-30", "blocked");
    day("kyoto", "2026-09-29", "pending");
    day("kyoto", "2026-10-02", "verified");
    day("osaka", "2026-10-03", "pending");
    const metered = meterMinimoD1(db);
    vi.spyOn(Date, "now").mockReturnValue(now);
    const entrypoint = new OperationsHealth({} as ExecutionContext, { ...env, DB: metered.db });
    const response = await entrypoint.fetch(new Request("https://ops.internal/minimo-health"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok", stores: [
      { storeId: "kyoto", state: "paused", held: ["2026-10-01", "2026-10-03"] },
      { storeId: "osaka", state: "paused", held: ["2026-10-03"] },
      { storeId: "nagoya", state: "paused", held: [] },
      { storeId: "wakayama", state: "paused", held: [] }
    ] });
    expect(metered.requests()).toBe(1);
  });

  it("counts today by the date in Japan", async () => {
    const { store, day, ago, read } = minimoFixture(Date.parse("2026-09-30T15:00:00Z"));
    store("kyoto", ago(0));
    day("kyoto", "2026-10-01", "pending");
    day("kyoto", "2026-10-02", "pending");
    expect((await read()).stores[0]).toEqual({ storeId: "kyoto", state: "ok", held: ["2026-10-02"] });
  });

  it("is late when the import is over two hours old or has never finished", async () => {
    const { ago, store, read, env, accounts } = minimoFixture();
    // wakayama has no row.
    store("kyoto", ago(2 * HOUR + 1));
    store("osaka", ago(2 * HOUR));
    store("nagoya", null);
    expect((await read()).stores.map((row) => row.state)).toEqual(["late", "ok", "late", "late"]);
    // A store that left the configuration is not reported.
    env.MINIMO_ACCOUNTS_JSON = JSON.stringify(accounts.slice(0, 1));
    expect((await read()).stores.map((row) => row.storeId)).toEqual(["kyoto"]);
  });

  it("is paused everywhere when any row is paused, as the engine stops every store", async () => {
    const { ago, store, read, env, accounts } = minimoFixture();
    store("kyoto", ago(0), "private-reason");
    store("osaka", ago(2 * HOUR + 1));
    env.MINIMO_ACCOUNTS_JSON = JSON.stringify(accounts.slice(1));
    expect((await read()).stores.map((row) => row.state)).toEqual(["paused", "paused", "paused"]);
  });

  // [case, state, hours since the last finished sweep, hours since the last run that booked the next, its error, its stalls, saved day]
  it.each([
    ["finished two hours ago", "ok", 2, 3, null, 0, null],
    ["finished over two hours ago", "late", 2.001, 3, null, 0, null],
    ["finished lately, then stopped by an error", "ok", 2, 0, "minimo_staff_missing", 2, null],
    ["never ran", "late", null, null, null, 0, null],
    ["first sweep still under way", "ok", null, 0, null, 0, null],
    ["held", "ok", 3, 2, "minimo_write_review_required", 0, ["2026-09-30", "blocked", 3]],
    ["held by a new divergence", "ok", 3, 2, "minimo_remote_changed", 1, ["2026-09-30", "blocked", 3]],
    ["held, runs no longer end", "late", 3, 2.001, "minimo_write_review_required", 0, ["2026-09-30", "blocked", 3]],
    ["held until yesterday", "ok", 3, 0, "minimo_write_review_required", 0, ["2026-09-29", "blocked", 3]],
    ["held, two runs in a row without a day", "late", 3, 0, "minimo_write_review_required", 2, ["2026-09-30", "verified", 0]],
    ["held, provider down for a while", "ok", 3, 3, "server_error", 0, ["2026-09-30", "verified", 2]],
    ["held, provider down for long", "late", 3, 3, "server_error", 0, ["2026-09-30", "verified", 2.001]],
    ["held, provider down, only a past day saved", "late", 3, 3, "server_error", 0, ["2026-09-29", "verified", 0]],
    ["held, the same day fails in every run", "late", 3, 0, "internal_error", 0, ["2026-09-30", "verified", 2.001]],
    ["held, a booking moved during the run", "ok", 3, 0, "minimo_local_changed", 0, ["2026-09-30", "verified", 0]],
    ["held, some days miss their staff", "late", 3, 0, "minimo_staff_missing", 0, ["2026-09-30", "verified", 0]],
    ["held, stopped at the menu check", "late", 3, 0, "minimo_duration_exceeds_mapping", 0, ["2026-09-30", "verified", 0]]
  ] as const)("reads the sweep clock: %s", async (_, state, success, ended, error, stalls, saved) => {
    const { ago, store, day, read, accounts } = minimoFixture();
    const next = ended === null ? undefined : ago(ended * HOUR - accounts[0].intervalMinutes * 60_000);
    store("kyoto", ago(0), null, { success: success === null ? null : ago(success * HOUR), next, error: error ?? undefined, stalls });
    if (saved) day("kyoto", saved[0], saved[1], ago(saved[2] * HOUR));
    expect((await read()).stores[0].state).toBe(state);
  });

  it("follows real sweeps for three hours, from a day that an older version held, then notices that they stopped", async () => {
    const f = minimoFixture();
    const sqlite = (f.db as unknown as { sqlite: DatabaseSync }).sqlite;
    const kyoto = async () => (await readMinimoHealth(f.env, f.now())).stores[0].state;
    f.booking("10:00", 1, false);
    await runMinimoSync(f);
    sqlite.exec("UPDATE minimo_schedule_state SET status = 'blocked' WHERE store_id = 'kyoto'");
    for (let run = 0; run < 6; run += 1) {
      f.advance(31 * 60_000);
      await runMinimoSync(f);
    }
    expect(sqlite.prepare("SELECT last_error FROM minimo_sync_state WHERE store_id = 'kyoto'").get()).toEqual({ last_error: null });
    expect(await kyoto()).toBe("ok");
    f.advance(2 * HOUR + 1);
    expect(await kyoto()).toBe("late");
  });

  it.each([["fails in every sweep", "late"], ["is fine", "ok"]])("reads a store whose first day %s, and which releases a day that an older version held, as %s", async (first, state) => {
    const f = minimoFixture();
    const sqlite = (f.db as unknown as { sqlite: DatabaseSync }).sqlite;
    sqlite.exec("UPDATE store_settings SET booking_window_days = 2");
    f.booking("10:00", 1, false);
    // A stylist is missing from the first day only, so other days go on being saved.
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      const url = new URL(String(input));
      return first === "is fine" || !url.pathname.endsWith("/schedule") || url.searchParams.get("date") !== "2026-09-29"
        ? response : Response.json({ ...await response.json() as object, entries: [] });
    };
    f.day("kyoto", "2026-09-30", "blocked");
    sqlite.exec(`UPDATE minimo_schedule_state SET snapshot_json = '{"date":"2026-09-30","entries":[]}'`);
    for (let run = 0; run < 6; run += 1) {
      await runMinimoSync({ ...f, fetchImpl });
      f.advance(31 * 60_000);
    }
    const { stores } = await readMinimoHealth(f.env, f.now());
    expect(stores[0]).toEqual({ storeId: "kyoto", state, held: [] });
  });

  it("waits two sweep intervals for a slow store, but not for its import", async () => {
    const { ago, store, read, env, accounts } = minimoFixture();
    env.MINIMO_ACCOUNTS_JSON = JSON.stringify(accounts.map((account) => ({ ...account, intervalMinutes: 180 })));
    store("kyoto", ago(0), null, { success: ago(6 * HOUR) });
    store("osaka", ago(0), null, { success: ago(6 * HOUR + 1) });
    store("nagoya", ago(2 * HOUR + 1));
    expect((await read()).stores.slice(0, 3).map((row) => row.state)).toEqual(["ok", "late", "late"]);
  });

  it("does not list a write still in flight as held", async () => {
    const { ago, store, day, read } = minimoFixture();
    store("kyoto", ago(0));
    day("kyoto", "2026-10-01", "pending", ago(3 * 60_000), "{}");
    day("kyoto", "2026-10-02", "pending", ago(3 * 60_000 - 1), "{}");
    day("kyoto", "2026-10-03", "blocked", ago(0));
    // A held day stays held while a new booking is closed on it.
    day("kyoto", "2026-10-04", "pending", ago(0));
    expect((await read()).stores[0].held).toEqual(["2026-10-01", "2026-10-03", "2026-10-04"]);
  });

  it("serves the events, and answers unknown when they cannot be read", async () => {
    const { env, db } = minimoFixture();
    const { sqlite } = db as unknown as { sqlite: DatabaseSync };
    sqlite.exec(`INSERT INTO audit_logs (id, actor_type, action, target_type, target_id, metadata_json)
      VALUES ('0123456789abcdef-more', 'system', 'minimo_sync_accept', 'store', 'kyoto', '{"date":"2026-10-01","closed":2,"opened":0}')`);
    const get = async () => {
      const response = await new OperationsHealth({} as ExecutionContext, env).fetch(new Request("https://ops.internal/minimo-events"));
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return [response.status, await response.json()];
    };
    expect(await get()).toEqual([200, { events: [
      { id: "0123456789abcdef", storeId: "kyoto", kind: "accepted", date: "2026-10-01", closed: 2, opened: 0 }] }]);
    sqlite.exec("ALTER TABLE audit_logs RENAME TO gone");
    expect(await get()).toEqual([503, { status: "unknown" }]);
  });

  it.each(["off", "preview"])("is off without reading D1 in %s mode", async (mode) => {
    const { env } = minimoFixture();
    const prepare = vi.fn(() => { throw new Error("must not query D1"); });
    const entrypoint = new OperationsHealth({} as ExecutionContext,
      { ...env, MINIMO_SYNC_MODE: mode, DB: { prepare } as unknown as D1Database });
    const response = await entrypoint.fetch(new Request("https://ops.internal/minimo-health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "off", stores: [] });
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(["configuration", "database"])("answers unknown when the %s cannot be read", async (broken) => {
    const { env, db } = minimoFixture();
    if (broken === "configuration") env.MINIMO_ACCOUNTS_JSON = "private-broken";
    else (db as unknown as { sqlite: DatabaseSync }).sqlite.exec("DROP TABLE minimo_schedule_state");
    const entrypoint = new OperationsHealth({} as ExecutionContext, env);
    const response = await entrypoint.fetch(new Request("https://ops.internal/minimo-health"));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "unknown", stores: [] });
  });
});
