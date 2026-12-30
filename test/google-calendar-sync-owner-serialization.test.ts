import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminUser } from "../src/admin/access";
import { blockForChange, createAdminExternalBlock, editAdminExternalBlock } from "../src/admin/external-blocks";
import { createAdminReservation } from "../src/admin/reservation-create";
import { rescheduleAdminReservation } from "../src/admin/reservation-reschedule";
import { runAdminReservationAction } from "../src/admin/reservations";
import * as cryptoUtils from "../src/crypto-utils";
import { LOCK_TTL_MS, processDueCalendarSyncJobs } from "../src/google/calendar-sync";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const NOW_MS = Date.parse("2026-05-09T23:00:00.000Z");
const OLD_START = "2026-06-01T01:00:00.000Z";
const NEW_START = "2026-06-01T03:00:00.000Z";
const admin: AdminUser = { id: "calendar_owner", email: "calendar@example.invalid", role: "owner", staff_member_id: null, store_id: null };
const env = { GOOGLE_SERVICE_ACCOUNT_EMAIL: "calendar@example.iam.gserviceaccount.com", GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "unused" };

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("Google sync owner serialization", () => {
  let db: SqliteD1Database;
  beforeEach(() => {
    db = createMigratedSqliteD1();
    db.sqlite.exec("INSERT INTO admin_users (id,email,access_subject,role,active) VALUES ('calendar_owner','calendar@example.invalid','calendar_owner','owner',1)");
  });
  afterEach(() => { vi.restoreAllMocks(); db.sqlite.close(); });

  const createReservation = async (key: string, startAt = OLD_START) => {
    const created = await createAdminReservation({
      db: db as unknown as D1Database, admin, now: () => NOW_MS,
      request: { idempotencyKey: key, source: "admin", storeId: "kyoto", serviceIds: ["service_kyoto_default_60"], resourceId: "resource_kyoto_calendar", startAt, customer: { displayName: "架空同期顧客", phone: "08099990001" } }
    });
    if (!created.ok) throw new Error(created.reason);
    db.sqlite.prepare("UPDATE reservations SET google_event_id=?,google_sync_state='synced' WHERE id=?")
      .run(`event_${created.reservationId}`, created.reservationId);
    const job = db.sqlite.prepare("SELECT id FROM calendar_sync_jobs WHERE owner_id=?").get(created.reservationId);
    if (typeof job?.id !== "string") throw new Error("missing sync job");
    return { reservationId: created.reservationId, jobId: job.id };
  };

  const moveReservation = async (reservationId: string) => {
    const moved = await rescheduleAdminReservation({ db: db as unknown as D1Database, admin, now: () => NOW_MS, reservationId, request: { idempotencyKey: "move", startAt: NEW_START } });
    expect(moved.ok).toBe(true);
    const job = db.sqlite.prepare("SELECT id FROM calendar_sync_jobs WHERE owner_id=? AND dedupe_key LIKE '%revision:2'").get(reservationId);
    if (typeof job?.id !== "string") throw new Error("missing moved sync job");
    return job.id;
  };

  const process = (fetcher: typeof fetch, jobIdsFilter?: string[], maxJobs = 1) => processDueCalendarSyncJobs({
    db: db as unknown as D1Database, env, fetcher, jobIdsFilter, maxJobs, now: () => NOW_MS, accessTokenProvider: async () => "fixture_token"
  });

  const pauseJobRead = (jobId: string) => {
    const selected = deferred();
    const resume = deferred();
    const prepare = db.prepare.bind(db);
    let paused = false;
    db.prepare = (sql) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        const bound = bind(...values);
        if (!paused && sql.includes("calendar_sync_jobs.id AS job_id") && values.includes(jobId)) {
          const first = bound.first.bind(bound);
          bound.first = async <T>(column?: string) => {
            const row = column === undefined ? await first<T>() : await first<T>(column);
            paused = true;
            selected.resolve();
            await resume.promise;
            return row;
          };
        }
        return bound;
      };
      return statement;
    };
    return { selected, resume };
  };

  const queueMinimo = () => db.sqlite.exec(`
    INSERT INTO external_blocks (id,store_id,resource_id,source,start_at,end_at,status,minimo_reservation_id,minimo_staff_id)
      VALUES ('block','kyoto','resource_kyoto_calendar','minimo','2026-06-01T01:00:00.000Z','2026-06-01T02:00:00.000Z',
        'active','booking','stylist');
    INSERT INTO calendar_sync_jobs (id,dedupe_key,owner_type,owner_id,google_action,status,available_at)
      VALUES ('write','write','external_block','block','upsert','queued','2026-05-09T00:00:00.000Z'),
             ('retry','retry','external_block','block','upsert','retryable','2026-05-10T00:00:00.000Z')`);

  describe.each(["active", "cancelled"])("Minimo block %s at acknowledgement", (state) => {
    it.each(["expired", "relinked", "removed pending ID", "different calendar", "other active ID", "newer ledger", "newer ETag"])(
      "ignores the entire stale success batch after %s", async (race) => {
        queueMinimo();
        const patch = race === "relinked" || race === "newer ETag";
        if (patch) db.sqlite.exec("UPDATE external_blocks SET google_event_id='original', google_event_etag='before'");
        const snapshot = () => ["external_blocks", "minimo_calendar_creations", "google_calendar_events",
          "google_calendar_event_history", "google_calendar_outbound_writes", "audit_logs", "calendar_sync_jobs"]
          .map(table => db.sqlite.prepare(`SELECT * FROM ${table}`).all());
        let before: ReturnType<typeof snapshot> | undefined;
        let now = NOW_MS;
        const fetcher: typeof fetch = async (_url, init) => {
          if (init?.method === "GET") return Response.json(patch ? {
            id: "original", etag: "before", status: "confirmed", visibility: "private", extendedProperties: { private: {
              app: "reservation-line-homepage", owner_type: "external_block", store_id: "kyoto", external_block_id: "block"
            } }
          } : { items: [] });
          const id = patch ? "original" : JSON.parse(String(init?.body)).id;
          db.sqlite.prepare("UPDATE external_blocks SET status=?").run(state);
          if (race === "expired") now += LOCK_TTL_MS + 1;
          if (race === "relinked") db.sqlite.exec("UPDATE external_blocks SET google_event_id='replacement', google_event_etag='new'");
          if (race === "newer ETag") db.sqlite.exec("UPDATE external_blocks SET google_event_etag='new'");
          if (race === "different calendar") db.sqlite.exec("UPDATE stores SET google_calendar_id='different' WHERE id='kyoto'");
          if (race === "removed pending ID") db.sqlite.exec("DELETE FROM minimo_calendar_creations");
          if (race === "newer ledger" || race === "other active ID") db.sqlite.prepare(`INSERT INTO google_calendar_events
            (id,store_id,calendar_id,google_event_id,external_block_id,google_etag,google_updated_at,source_type,status)
            SELECT 'ledger',id,google_calendar_id,?,'block','new','2026-05-09T23:00:00.100Z','external_block','active'
            FROM stores WHERE id='kyoto'`).run(race === "newer ledger" ? id : "other");
          before = snapshot();
          return Response.json({ id, etag: "late", updated: "2026-05-09T23:00:00Z" });
        };
        const result = await processDueCalendarSyncJobs({ db: db as unknown as D1Database, env, fetcher,
          now: () => now, accessTokenProvider: async () => "test", maxJobs: 1 });
        expect(before).toBeDefined();
        expect(snapshot()).toEqual(before);
        expect(result).toEqual({ processed: 1, succeeded: 0, failed: 0 });
      });
  });

  it("tracks the pending Minimo ID and schedules cleanup on a cancellation during POST", async () => {
    queueMinimo();
    let sentId: string | undefined;
    const result = await process(async (_url, init) => {
      if (init?.method === "GET") return Response.json({ items: [] });
      sentId = JSON.parse(String(init?.body)).id;
      db.sqlite.exec("UPDATE external_blocks SET status='cancelled'");
      return Response.json({ id: sentId, etag: "posted" });
    });
    expect(result.succeeded).toBe(1);
    expect(sentId).toBeDefined();
    expect(db.sqlite.prepare("SELECT google_event_id FROM external_blocks").get()?.google_event_id).toBe(sentId);
    expect(db.sqlite.prepare("SELECT google_event_id FROM google_calendar_events").get()?.google_event_id).toBe(sentId);
    expect(db.sqlite.prepare("SELECT 1 FROM minimo_calendar_creations").get()).toBeUndefined();
    expect(db.sqlite.prepare("SELECT status FROM calendar_sync_jobs WHERE google_action='delete'").all())
      .toEqual([{ status: "queued" }]);
  });

  it("keeps the new Minimo time and queued update when the first POST is acknowledged", async () => {
    queueMinimo();
    let sentId: string | undefined;
    const result = await process(async (_url, init) => {
      if (init?.method === "GET") return Response.json({ items: [] });
      sentId = JSON.parse(String(init?.body)).id;
      db.sqlite.prepare("UPDATE external_blocks SET start_at=?,end_at='2026-06-01T04:00:00.000Z'").run(NEW_START);
      db.sqlite.exec("UPDATE calendar_sync_jobs SET status='queued' WHERE id='retry'");
      return Response.json({ id: sentId, etag: "posted" });
    });
    expect(result.succeeded).toBe(1);
    expect(sentId).toBeDefined();
    expect(db.sqlite.prepare("SELECT start_at,google_event_id FROM external_blocks").get())
      .toEqual({ start_at: NEW_START, google_event_id: sentId });
    expect(db.sqlite.prepare("SELECT status FROM calendar_sync_jobs WHERE id='retry'").get()?.status).toBe("queued");
    expect(db.sqlite.prepare("SELECT 1 FROM minimo_calendar_creations").get()).toBeUndefined();
  });

  it.each(["before", "during", "during failure", "POST lookup", "PATCH lookup", "known ID fingerprint"])("sends the new private hold time after an edit (%s)", async (when) => {
    const database = db as unknown as D1Database;
    const created = await createAdminExternalBlock({
      db: database, admin, now: () => NOW_MS,
      request: { idempotencyKey: "create", storeId: "kyoto", resourceId: "resource_kyoto_calendar", startAt: OLD_START, endAt: NEW_START }
    });
    if (!created.ok) throw new Error(created.reason);
    let editOnLookup = when === "POST lookup" || when === "PATCH lookup";
    if (!editOnLookup) db.sqlite.exec("UPDATE external_blocks SET google_event_id='event'");
    const block = await blockForChange(database, created.externalBlockId, true);
    if ("reason" in block) throw new Error(block.reason);
    const edit = async () => {
      expect(await editAdminExternalBlock({
        db: database, admin, block, key: "move", nowMs: NOW_MS, start: NEW_START, end: "2026-06-01T04:00:00.000Z", title: "非公開"
      })).toBeNull();
      expect(await process(fetcher)).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    };
    const writes: string[] = [];
    const editDuringWrite = when === "during" || when === "during failure";
    const fetcher: typeof fetch = async (_url, init) => {
      if (init?.method === "GET") {
        if (editOnLookup) {
          editOnLookup = false;
          await edit();
        }
        return Response.json({ items: when === "PATCH lookup" ? [{ id: "event" }] : [] });
      }
      expect(init?.method).toBe(when === "POST lookup" ? "POST" : "PATCH");
      const payload = JSON.parse(String(init?.body));
      expect(payload.visibility).toBe("private");
      expect(init?.body).not.toContain("非公開");
      writes.push(payload.start.dateTime);
      if (editDuringWrite && payload.start.dateTime === OLD_START) {
        await edit();
        if (when === "during failure") return new Response("", { status: 503 });
      }
      return Response.json({ id: "event" });
    };
    if (when === "known ID fingerprint") {
      const { sha256Hex } = cryptoUtils;
      vi.spyOn(cryptoUtils, "sha256Hex").mockImplementationOnce(async (value) => {
        await edit();
        return sha256Hex(value);
      });
    }
    const result = await processDueCalendarSyncJobs({
      db: database, env, fetcher, now: () => NOW_MS, maxJobs: 1,
      accessTokenProvider: async () => { if (when === "before") await edit(); return "test"; }
    });
    expect(result.succeeded).toBe(1);
    if (!editDuringWrite) expect(writes).toEqual([]);
    if (when !== "during") expect(db.sqlite.prepare("SELECT last_error FROM calendar_sync_jobs WHERE status='succeeded'").get())
      .toEqual({ last_error: "superseded_by_external_block_edit" });
    expect(db.sqlite.prepare("SELECT status FROM calendar_sync_jobs WHERE status='queued'").all()).toEqual([{ status: "queued" }]);
    expect((await process(fetcher)).succeeded).toBe(1);
    expect(writes).toEqual(editDuringWrite ? [OLD_START, NEW_START] : [NEW_START]);
  });

  it("keeps a moved reservation queued while the old upsert runs, then writes the latest time", async () => {
    const first = await createReservation("first");
    const started = deferred();
    const release = deferred();
    const writes: string[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      if (payload.start.dateTime === OLD_START) { started.resolve(); await release.promise; }
      writes.push(payload.start.dateTime);
      return Response.json({ id: `event_${first.reservationId}` });
    };
    const old = process(fetcher, [first.jobId]);
    await started.promise;
    let nextId: string;
    try {
      nextId = await moveReservation(first.reservationId);
      expect(await process(fetcher, [nextId])).toEqual({ processed: 0, succeeded: 0, failed: 0 });
      expect(db.sqlite.prepare("SELECT status,attempts FROM calendar_sync_jobs WHERE id=?").get(nextId)).toEqual({ status: "queued", attempts: 0 });
    } finally {
      release.resolve();
      await old;
    }
    expect(db.sqlite.prepare("SELECT google_sync_state FROM reservations WHERE id=?").get(first.reservationId)).toEqual({ google_sync_state: "pending" });
    expect(await process(fetcher, [nextId])).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(writes).toEqual([OLD_START, NEW_START]);
    expect(db.sqlite.prepare("SELECT start_at,google_sync_state FROM reservations WHERE id=?").get(first.reservationId)).toEqual({ start_at: NEW_START, google_sync_state: "synced" });
  });

  it("rechecks owner ownership atomically when two invocations select different jobs together", async () => {
    const first = await createReservation("first");
    const secondId = crypto.randomUUID();
    db.sqlite.prepare("INSERT INTO calendar_sync_jobs (id,dedupe_key,owner_type,owner_id,google_action,status,available_at) VALUES (?,?,'reservation',?,'upsert','queued',?)")
      .run(secondId, secondId, first.reservationId, new Date(NOW_MS).toISOString());
    const started = deferred();
    const release = deferred();
    let writes = 0;
    const fetcher: typeof fetch = async () => {
      writes += 1;
      if (writes === 1) { started.resolve(); await release.promise; }
      return Response.json({ id: `event_${first.reservationId}` });
    };
    const firstRun = process(fetcher, [first.jobId]);
    const secondRun = process(fetcher, [secondId]);
    await started.promise;
    try {
      expect(await secondRun).toEqual({ processed: 0, succeeded: 0, failed: 0 });
      expect(writes).toBe(1);
    } finally {
      release.resolve();
      await Promise.all([firstRun, secondRun]);
    }
    expect(db.sqlite.prepare("SELECT status,attempts FROM calendar_sync_jobs WHERE id=?").get(secondId)).toEqual({ status: "queued", attempts: 0 });
    expect(await process(fetcher, [secondId])).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(writes).toBe(2);
  });

  it("skips a blocked owner in global scans so a different reservation can still sync", async () => {
    const first = await createReservation("first");
    const started = deferred();
    const release = deferred();
    const owners: string[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      const ownerId = payload.extendedProperties.private.reservation_id;
      if (ownerId === first.reservationId && payload.start.dateTime === OLD_START) { started.resolve(); await release.promise; }
      owners.push(ownerId);
      return Response.json({ id: `event_${ownerId}` });
    };
    const old = process(fetcher, [first.jobId]);
    await started.promise;
    try {
      const nextId = await moveReservation(first.reservationId);
      const other = await createReservation("other", "2026-06-01T05:00:00.000Z");
      expect(await process(fetcher, undefined, 2)).toEqual({ processed: 1, succeeded: 1, failed: 0 });
      expect(owners).toEqual([other.reservationId]);
      expect(db.sqlite.prepare("SELECT status FROM calendar_sync_jobs WHERE id=?").get(nextId)).toEqual({ status: "queued" });
    } finally {
      release.resolve();
      await old;
    }
  });

  it("allows an expired same-owner lease to be recovered without blocking newer jobs", async () => {
    const first = await createReservation("first");
    db.sqlite.prepare("UPDATE calendar_sync_jobs SET status='processing',attempts=1,locked_until=? WHERE id=?")
      .run(new Date(NOW_MS - 1).toISOString(), first.jobId);
    const nextId = await moveReservation(first.reservationId);
    const fetcher: typeof fetch = async () => Response.json({ id: `event_${first.reservationId}` });

    expect(await process(fetcher, [nextId])).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(db.sqlite.prepare("SELECT google_sync_state FROM reservations WHERE id=?").get(first.reservationId)).toEqual({ google_sync_state: "pending" });
    expect(await process(fetcher, [first.jobId])).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(db.sqlite.prepare("SELECT status,attempts FROM calendar_sync_jobs WHERE id=?").get(first.jobId)).toEqual({ status: "succeeded", attempts: 2 });
  });

  it("stays synced when an exhausted old lease expires just after the reaper and dies next tick", async () => {
    const first = await createReservation("first");
    db.sqlite.prepare("UPDATE calendar_sync_jobs SET status='processing',attempts=5,locked_until=? WHERE id=?")
      .run(new Date(NOW_MS + 1).toISOString(), first.jobId);
    const nextId = await moveReservation(first.reservationId);
    let clock = NOW_MS;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.includes("last_error = 'exhausted_after_repeated_crash'")) {
        const bind = statement.bind.bind(statement);
        statement.bind = (...values) => {
          const bound = bind(...values);
          const run = bound.run.bind(bound);
          bound.run = async <T>() => {
            const result = await run<T>();
            clock = NOW_MS + 2;
            return result;
          };
          return bound;
        };
      }
      return statement;
    };
    const fetcher: typeof fetch = async () => Response.json({ id: `event_${first.reservationId}` });
    const tick = () => processDueCalendarSyncJobs({ db: db as unknown as D1Database, env, fetcher, jobIdsFilter: [nextId], maxJobs: 1, now: () => clock, accessTokenProvider: async () => "fixture_token" });

    expect(await tick()).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(db.sqlite.prepare("SELECT status FROM calendar_sync_jobs WHERE id=?").get(first.jobId)).toEqual({ status: "processing" });
    expect(await tick()).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    expect(db.sqlite.prepare("SELECT status FROM calendar_sync_jobs WHERE id=?").get(first.jobId)).toEqual({ status: "dead" });
    expect(db.sqlite.prepare("SELECT start_at,google_sync_state FROM reservations WHERE id=?").get(first.reservationId))
      .toEqual({ start_at: NEW_START, google_sync_state: "synced" });
  });

  it("keeps a same-owner delete queued during an upsert and preserves cancellation cleanup", async () => {
    const first = await createReservation("first");
    const started = deferred();
    const release = deferred();
    const methods: string[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      if (method === "PATCH") { started.resolve(); await release.promise; }
      methods.push(method);
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (method === "GET") return Response.json({ items: [] });
      return Response.json({ id: `event_${first.reservationId}` });
    };
    const old = process(fetcher, [first.jobId]);
    await started.promise;
    let deleteId: string;
    try {
      const cancelled = await runAdminReservationAction({ db: db as unknown as D1Database, env: {}, admin, reservationId: first.reservationId, action: "cancel", request: { idempotencyKey: "cancel", reason: "取消" }, now: () => NOW_MS });
      expect(cancelled.ok).toBe(true);
      const job = db.sqlite.prepare("SELECT id FROM calendar_sync_jobs WHERE owner_id=? AND google_action='delete'").get(first.reservationId);
      if (typeof job?.id !== "string") throw new Error("missing delete job");
      deleteId = job.id;
      expect(await process(fetcher, [deleteId])).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    } finally {
      release.resolve();
      await old;
    }
    expect(await process(fetcher, [deleteId])).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(methods).toEqual(["PATCH", "DELETE"]);
    expect(db.sqlite.prepare("SELECT status,google_event_id FROM reservations WHERE id=?").get(first.reservationId)).toEqual({ status: "cancelled_by_admin", google_event_id: null });
  });

  it.each(["reschedule", "rename"])("re-reads the owner after claiming when a newer %s job completed after the original SELECT", async (change) => {
    const first = await createReservation("first");
    const held = pauseJobRead(first.jobId);
    const writes: Array<{ start: string; summary: string }> = [];
    const fetcher: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      writes.push({ start: payload.start.dateTime, summary: payload.summary });
      return Response.json({ id: `event_${first.reservationId}` });
    };
    const old = process(fetcher, [first.jobId]);
    await held.selected.promise;
    try {
      let nextId: string;
      if (change === "reschedule") {
        nextId = await moveReservation(first.reservationId);
      } else {
        db.sqlite.prepare("UPDATE customers SET display_name='最新の顧客名' WHERE id=(SELECT customer_id FROM reservations WHERE id=?)").run(first.reservationId);
        nextId = crypto.randomUUID();
        db.sqlite.prepare("INSERT INTO calendar_sync_jobs (id,dedupe_key,owner_type,owner_id,google_action,status,available_at) VALUES (?,?,'reservation',?,'upsert','queued',?)")
          .run(nextId, nextId, first.reservationId, new Date(NOW_MS).toISOString());
        expect(db.sqlite.prepare("SELECT version FROM reservations WHERE id=?").get(first.reservationId)).toEqual({ version: 1 });
      }
      expect(await process(fetcher, [nextId])).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    } finally {
      held.resume.resolve();
      await old;
    }

    expect(writes.every((write) => write.start === (change === "reschedule" ? NEW_START : OLD_START))).toBe(true);
    if (change === "rename") expect(writes.every((write) => write.summary.endsWith("最新の顧客名"))).toBe(true);
    expect(db.sqlite.prepare("SELECT status,attempts FROM calendar_sync_jobs WHERE id=?").get(first.jobId)).toEqual({ status: "succeeded", attempts: 1 });
    expect(db.sqlite.prepare("SELECT google_sync_state FROM reservations WHERE id=?").get(first.reservationId)).toEqual({ google_sync_state: "synced" });
  });

  it("releases a claim without consuming an attempt when its owner disappeared after selection", async () => {
    const first = await createReservation("first");
    const held = pauseJobRead(first.jobId);
    let writes = 0;
    const fetcher: typeof fetch = async () => { writes += 1; return Response.json({}); };
    const old = process(fetcher, [first.jobId]);
    await held.selected.promise;
    // 0067: a reservation with locks cannot be deleted, so release them first.
    db.sqlite.prepare("DELETE FROM slot_locks WHERE owner_type='reservation' AND owner_id=?").run(first.reservationId);
    db.sqlite.prepare("DELETE FROM customer_time_locks WHERE owner_type='reservation' AND owner_id=?").run(first.reservationId);
    db.sqlite.prepare("DELETE FROM reservations WHERE id=?").run(first.reservationId);
    held.resume.resolve();

    expect(await old).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    expect(writes).toBe(0);
    expect(db.sqlite.prepare("SELECT status,attempts,locked_until FROM calendar_sync_jobs WHERE id=?").get(first.jobId))
      .toEqual({ status: "queued", attempts: 0, locked_until: null });
  });

  it("starts the five-minute lease at claim time after a slow selection", async () => {
    const first = await createReservation("first");
    const held = pauseJobRead(first.jobId);
    let clock = NOW_MS;
    let lockedUntil: unknown;
    const fetcher: typeof fetch = async () => {
      lockedUntil = db.sqlite.prepare("SELECT locked_until FROM calendar_sync_jobs WHERE id=?").get(first.jobId)?.locked_until;
      return Response.json({ id: `event_${first.reservationId}` });
    };
    const old = processDueCalendarSyncJobs({ db: db as unknown as D1Database, env, fetcher, jobIdsFilter: [first.jobId], maxJobs: 1, now: () => clock, accessTokenProvider: async () => "fixture_token" });
    await held.selected.promise;
    clock += 60_000;
    held.resume.resolve();

    expect(await old).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(lockedUntil).toBe("2026-05-09T23:06:00.000Z");
  });

  it("leaves the real retry intact when another attempt finished after the old SELECT", async () => {
    const first = await createReservation("first");
    const held = pauseJobRead(first.jobId);
    let clock = NOW_MS;
    let writes = 0;
    const fetcher: typeof fetch = async () => { writes += 1; return Response.json({}, { status: 500 }); };
    const old = processDueCalendarSyncJobs({ db: db as unknown as D1Database, env, fetcher, jobIdsFilter: [first.jobId], maxJobs: 1, now: () => clock, accessTokenProvider: async () => "fixture_token" });
    await held.selected.promise;
    try {
      expect(await process(fetcher, [first.jobId])).toEqual({ processed: 1, succeeded: 0, failed: 1 });
      clock += 3_600_000;
    } finally {
      held.resume.resolve();
    }

    expect(await old).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    expect(writes).toBe(1);
    expect(db.sqlite.prepare("SELECT status,attempts,locked_until FROM calendar_sync_jobs WHERE id=?").get(first.jobId))
      .toEqual({ status: "retryable", attempts: 1, locked_until: null });
  });
});
