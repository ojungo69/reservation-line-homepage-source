import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminUser } from "../src/admin/access";
import { blockForChange, createAdminExternalBlock, editAdminExternalBlock } from "../src/admin/external-blocks";
import { createAdminReservation } from "../src/admin/reservation-create";
import { rescheduleAdminReservation } from "../src/admin/reservation-reschedule";
import { runAdminReservationAction } from "../src/admin/reservations";
import * as cryptoUtils from "../src/crypto-utils";
import { LOCK_TTL_MS, processDueCalendarSyncJobs, transferDeleteKey } from "../src/google/calendar-sync";
import { seedLockOwnerBlock, seedLockOwnerReservation } from "./helpers/lock-owner";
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

  describe("transfer", () => {
    const queue = async () => {
      const { reservationId, jobId } = await createReservation("transfer");
      const old = { id: "ledger:1", store_id: "source", calendar_id: "old", google_event_id: "same-id", reservation_id: reservationId };
      db.sqlite.exec(`
        INSERT INTO stores (id,name,google_calendar_id) VALUES ('source','source','old');
        INSERT INTO store_resources (id,store_id,name) VALUES ('source-chair','source','chair');
        INSERT INTO services (id,store_id,name,duration_minutes) VALUES ('source-menu','source','menu',5);
        UPDATE stores SET google_calendar_id='new' WHERE id IN (SELECT store_id FROM reservations);
        UPDATE reservations SET google_event_id = NULL, google_sync_state = 'pending';
      `);
      db.sqlite.prepare(`INSERT INTO google_calendar_events
        (id,store_id,calendar_id,google_event_id,reservation_id,source_type,status)
        VALUES (?,?,?,?,?,'reservation','active')`).run(...Object.values(old));
      db.sqlite.prepare(`INSERT INTO calendar_sync_jobs
        (id,dedupe_key,owner_type,owner_id,google_action,status,available_at)
        VALUES ('remove',?,'reservation',?,'delete','queued',?)`)
        .run(await transferDeleteKey(old), reservationId, new Date(NOW_MS).toISOString());
      const owner = { app: "reservation-line-homepage", owner_type: "reservation", store_id: old.store_id, reservation_id: reservationId };
      const event = { id: old.google_event_id, status: "confirmed", etag: '"v1"', visibility: "private", extendedProperties: { private: owner } };
      return { event, owner, jobId };
    };

    it("removes only the old private event before creating the new one and never unlinks it on replay", async () => {
      const { event, jobId } = await queue();
      const requests: string[] = [];
      let gone = false;
      const fetcher: typeof fetch = async (url, init) => {
        const path = new URL(String(url)).pathname.split("/calendars/")[1];
        requests.push(`${init?.method} ${path} ${new Headers(init?.headers).get("If-Match") ?? ""}`.trim());
        if (path === "old/events/same-id") {
          if (gone) return new Response(null, { status: 410 });
          if (init?.method === "GET") return Response.json(event);
          gone = true;
          return new Response(null, { status: 204 });
        }
        return Response.json(init?.method === "GET" ? { items: [] } : { id: event.id, etag: "new-tag" });
      };
      expect((await process(fetcher, [jobId])).processed).toBe(0);
      expect((await process(fetcher)).succeeded).toBe(1);
      expect(db.sqlite.prepare("SELECT google_sync_state FROM reservations").get()?.google_sync_state).toBe("pending");
      expect((await process(fetcher)).succeeded).toBe(1);
      db.sqlite.exec("UPDATE calendar_sync_jobs SET status='queued' WHERE id='remove'");
      expect((await process(fetcher)).succeeded).toBe(1);
      expect(requests).toEqual(["GET old/events/same-id", 'DELETE old/events/same-id "v1"', "GET new/events", "POST new/events", "GET old/events/same-id"]);
      expect(db.sqlite.prepare("SELECT google_event_id, google_event_etag, google_sync_state FROM reservations").get())
        .toEqual({ google_event_id: event.id, google_event_etag: "new-tag", google_sync_state: "synced" });
      expect(db.sqlite.prepare("SELECT calendar_id, status FROM google_calendar_events ORDER BY calendar_id").all())
        .toEqual([{ calendar_id: "new", status: "active" }, { calendar_id: "old", status: "deleted" }]);
    });

    it("holds even cancellations through failed deletes and finishes after an uncertain DELETE", async () => {
      const { event } = await queue();
      db.sqlite.exec(`
        UPDATE reservations SET status='cancelled_by_admin';
        INSERT INTO calendar_sync_jobs (id,dedupe_key,owner_type,owner_id,google_action,status,available_at)
        SELECT 'cancel','cancel','reservation',owner_id,'delete','queued',available_at FROM calendar_sync_jobs WHERE id='remove';
      `);
      const calls: string[] = [];
      const fetcher: typeof fetch = async (_, init) => {
        calls.push(init!.method!);
        if (init?.method === "DELETE") throw new Error("timeout");
        return Response.json(calls.length === 1 ? event : { id: event.id, status: "cancelled" });
      };
      expect((await process(fetcher)).failed).toBe(1);
      for (const status of ["retryable", "dead", "failed"]) {
        db.sqlite.prepare("UPDATE calendar_sync_jobs SET status=? WHERE id='remove'").run(status);
        expect((await process(fetcher)).processed).toBe(0);
      }
      db.sqlite.exec("UPDATE calendar_sync_jobs SET status='queued',available_at='2026-01-01' WHERE id='remove'");
      expect((await process(fetcher)).succeeded).toBe(1);
      expect(calls).toEqual(["GET", "DELETE", "GET"]);
      expect((await process(async () => Response.json({ items: [] }), ["cancel"])).succeeded).toBe(1);
    });

    it.each(["GET", "DELETE"])("verifies access after a %s 404 even if the destination has no calendar", async method => {
      const { event } = await queue();
      db.sqlite.exec("UPDATE stores SET google_calendar_id=NULL WHERE id IN (SELECT store_id FROM reservations)");
      const calls: string[] = [];
      const result = await process(async (url, init) => {
        const path = new URL(String(url)).pathname.split("/calendars/")[1];
        calls.push(`${init?.method} ${path}`);
        if (path === "old/events") return Response.json({ accessRole: method === "GET" ? "owner" : "writer" });
        return init?.method === method ? new Response(null, { status: 404 }) : Response.json(event);
      });
      expect(result.succeeded).toBe(1);
      expect(calls).toEqual(["GET old/events/same-id", ...(method === "DELETE" ? ["DELETE old/events/same-id"] : []), "GET old/events"]);
      expect(db.sqlite.prepare("SELECT status FROM google_calendar_events").get()?.status).toBe("deleted");
    });

    it.each([
      ["GET", 404], ["DELETE", 404], ["GET", 200], ["DELETE", "timeout"]
    ] as const)("blocks the new event after %s 404 when access is unverified (%s)", async (method, status) => {
      const { event, jobId } = await queue();
      const fetcher: typeof fetch = async (url, init) => {
        if (new URL(String(url)).pathname.endsWith("/old/events")) {
          if (status === "timeout") throw new Error("timeout");
          return Response.json({ accessRole: status === 200 ? "reader" : "writer" }, { status });
        }
        return init?.method === method ? new Response(null, { status: 404 }) : Response.json(event);
      };
      expect((await process(fetcher)).failed).toBe(1);
      expect(db.sqlite.prepare("SELECT status FROM calendar_sync_jobs WHERE id='remove'").get()?.status).toBe("retryable");
      expect(db.sqlite.prepare("SELECT status FROM google_calendar_events").get()?.status).toBe("active");
      expect((await process(fetcher, [jobId])).processed).toBe(0);
    });

    it("keeps the gate closed if the ledger changes while DELETE is in flight", async () => {
      const { event, jobId } = await queue();
      const result = await process(async (_, init) => {
        if (init?.method === "GET") return Response.json(event);
        db.sqlite.exec("UPDATE google_calendar_events SET id='replacement'");
        return new Response(null, { status: 204 });
      });
      expect(result.failed).toBe(1);
      expect(db.sqlite.prepare("SELECT status FROM google_calendar_events").get()?.status).toBe("active");
      expect((await process(async () => Response.json({}), [jobId])).processed).toBe(0);
    });

    it.each(["id='replacement'", "store_id=(SELECT store_id FROM reservations)", "status='conflict'"])(
      "rolls back the deletion record if the old ledger changes before saving (%s)", async change => {
        const { jobId } = await queue();
        db.sqlite.exec(`CREATE TEMP TRIGGER replace_ledger AFTER INSERT ON audit_logs
          WHEN NEW.action='google_calendar_event_delete_skipped' BEGIN UPDATE google_calendar_events SET ${change}; END`);
        const absent = async () => new Response(null, { status: 410 });
        expect((await process(absent)).failed).toBe(1);
        expect(db.sqlite.prepare("SELECT id,store_id,status FROM google_calendar_events").get())
          .toEqual({ id: "ledger:1", store_id: "source", status: "active" });
        expect((await process(absent, [jobId])).processed).toBe(0);
      });

    it.each(["reservation", "block", "owner"])("rejects another local %s", async kind => {
      await queue();
      const other = { id: "other", storeId: "source", resourceId: "source-chair" };
      if (kind === "block") {
        seedLockOwnerBlock(db.sqlite, other);
        db.sqlite.exec("UPDATE external_blocks SET google_event_id='same-id' WHERE id='other'");
      } else {
        seedLockOwnerReservation(db.sqlite, { ...other, customerId: "other", serviceId: "source-menu", startAt: OLD_START, endAt: NEW_START });
        db.sqlite.exec(kind === "owner" ? "UPDATE calendar_sync_jobs SET owner_id='other' WHERE id='remove'"
          : "UPDATE reservations SET google_event_id='same-id' WHERE id='other'");
      }
      let calls = 0;
      expect((await process(async () => { calls++; return Response.json({}); }, ["remove"])).failed).toBe(1);
      expect(calls).toBe(0);
    });

    it.each([
      "UPDATE stores SET google_calendar_id='old' WHERE id IN (SELECT store_id FROM reservations)",
      "UPDATE stores SET google_calendar_id='different' WHERE id='source'",
      "UPDATE google_calendar_events SET google_event_id='other'",
      "UPDATE google_calendar_events SET status='conflict'",
      "UPDATE google_calendar_events SET source_type='unknown',reservation_id=NULL",
      "UPDATE google_calendar_events SET id='replacement'",
      "UPDATE calendar_sync_jobs SET dedupe_key=dedupe_key || 'bad' WHERE id='remove'"
    ])("rejects a changed target before contacting Google (%s)", async sql => {
      await queue();
      db.sqlite.exec(sql);
      let calls = 0;
      expect((await process(async () => { calls++; return Response.json({}); })).failed).toBe(1);
      expect(calls).toBe(0);
    });

    it.each(["handwritten", "app", "owner_type", "reservation_id", "store_id", "id", "status", "visibility", "etag", "no tag",
      "ledger", "claim", "expired", "key", "replay", "unavailable"])(
      "never deletes on an unverified Google response or changed ownership (%s)", async change => {
        const { event, owner } = await queue();
        const methods: string[] = [];
        let now = NOW_MS;
        const fetcher: typeof fetch = async (_, init) => {
          methods.push(init!.method!);
          if (change === "unavailable") return new Response(null, { status: 503 });
          if (change === "expired") now += LOCK_TTL_MS;
          if (change === "ledger") db.sqlite.exec("UPDATE google_calendar_events SET google_event_id='replacement'");
          if (change === "claim") db.sqlite.exec("UPDATE calendar_sync_jobs SET status='queued' WHERE id='remove'");
          if (change === "key") db.sqlite.exec("UPDATE calendar_sync_jobs SET dedupe_key='transfer-delete:changed' WHERE id='remove'");
          if (change === "replay") db.sqlite.exec("UPDATE google_calendar_events SET status='deleted'");
          if (change === "handwritten") return Response.json({ ...event, extendedProperties: undefined });
          if (change === "no tag") return Response.json({ ...event, etag: undefined });
          return Response.json({ ...event, [change]: "*", extendedProperties: { private: { ...owner, [change]: "*" } } });
        };
        const result = await processDueCalendarSyncJobs({ db: db as unknown as D1Database, env, fetcher,
          now: () => now, maxJobs: 1, accessTokenProvider: async () => "test" });
        expect(result.succeeded).toBe(0);
        expect(methods).toEqual(["GET"]);
      });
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
