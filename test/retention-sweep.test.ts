import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { transferDeleteKey } from "../src/google/calendar-sync";
import { countLineSendsSince } from "../src/line/quota";
import { runRetentionSweepPhase1 } from "../src/retention-sweep";
import { isNotificationRetentionSweepEnabled } from "../src/runtime-config";
import { safeCaptureException } from "../src/sentry-helpers";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Spy on Sentry reporting: the maintenance cron call-site swallows sweep
// rejections on the premise that every failure path self-reports, so the
// tests must pin that premise.
vi.mock("../src/sentry-helpers", () => ({
  safeCaptureException: vi.fn()
}));

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Fixed wall-clock reference for deterministic cutoff math. The sweep uses
// `now()` only for cutoff computation + the day-bucket marker, so a fixed value
// keeps every assertion stable regardless of when the suite runs.
const NOW_MS = Date.UTC(2026, 5, 7, 12, 0, 0); // 2026-06-07T12:00:00Z
const now = () => NOW_MS;
const iso = (ms: number) => new Date(ms).toISOString();
const daysAgo = (days: number) => iso(NOW_MS - days * MS_PER_DAY);

// Seed parent rows present in seeds/dev.sql, so FK constraints (PRAGMA
// foreign_keys = ON in the helper) are satisfied for lock fixtures.
const STORE_ID = "kyoto";
const RESOURCE_ID = "resource_kyoto_calendar";
const CUSTOMER_ID = "cust_retention_test";

// The rows here stand for history from before 0067, when a lock could name a missing owner.
// Only the two insert guards go: the sweep must keep working on such rows.
const dropLockOwnerInsertGuards = (db: SqliteD1Database) => {
  db.sqlite.exec(
    "DROP TRIGGER IF EXISTS trg_slot_locks_owner_insert; DROP TRIGGER IF EXISTS trg_customer_time_locks_owner_insert;"
  );
};

describe("runRetentionSweepPhase1", () => {
  let d1: SqliteD1Database;

  const exec = (sql: string, params: Array<string | number | null> = []) => {
    d1.sqlite.prepare(sql).run(...params);
  };

  const count = (table: string): number => {
    const row = d1.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
      n: number | bigint;
    };
    return Number(row.n);
  };

  const exists = (table: string, id: string): boolean => {
    const row = d1.sqlite
      .prepare(`SELECT 1 AS hit FROM ${table} WHERE id = ?`)
      .get(id) as { hit: number } | undefined;
    return Boolean(row);
  };

  beforeEach(() => {
    vi.mocked(safeCaptureException).mockClear();
    d1 = createMigratedSqliteD1();
    dropLockOwnerInsertGuards(d1);
    // A customer is required for customer_time_locks (FK ON DELETE CASCADE).
    exec("INSERT INTO customers (id, display_name) VALUES (?, ?)", [
      CUSTOMER_ID,
      "保持テスト顧客"
    ]);
  });

  afterEach(() => {
    d1.sqlite.close();
  });

  const seedIdempotencyKey = (id: string, expiresAt: string) => {
    exec(
      `INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
       VALUES (?, 'public_submit', ?, 'succeeded', ?)`,
      [id, id, expiresAt]
    );
  };

  const seedAuthState = (id: string, expiresAt: string) => {
    exec(
      `INSERT INTO auth_states (id, state_hash, nonce_hash, pkce_verifier_hash, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, `state-${id}`, `nonce-${id}`, `pkce-${id}`, expiresAt]
    );
  };

  const seedSlotLock = (
    id: string,
    expiresAt: string | null,
    lockStatus: "pending" | "confirmed" = "pending"
  ) => {
    exec(
      `INSERT INTO slot_locks
         (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status, expires_at)
       VALUES (?, ?, ?, ?, 'reservation', ?, ?, ?)`,
      [id, STORE_ID, RESOURCE_ID, `${id}-slot`, `owner-${id}`, lockStatus, expiresAt]
    );
  };

  const seedCustomerTimeLock = (
    id: string,
    expiresAt: string | null,
    lockStatus: "pending" | "confirmed" = "pending"
  ) => {
    exec(
      `INSERT INTO customer_time_locks
         (id, customer_id, slot_at, owner_type, owner_id, lock_status, expires_at)
       VALUES (?, ?, ?, 'reservation', ?, ?, ?)`,
      [id, CUSTOMER_ID, `${id}-slot`, `owner-${id}`, lockStatus, expiresAt]
    );
  };

  const seedOutboundWrite = (id: string, expiresAt: string) => {
    exec(
      `INSERT INTO google_calendar_outbound_writes
         (id, dedupe_key, calendar_id, google_event_id, owner_type, owner_id, action,
          expected_fingerprint, expires_at)
       VALUES (?, ?, 'cal-1', ?, 'reservation', ?, 'insert', 'fp', ?)`,
      [id, `dedupe-${id}`, `evt-${id}`, `owner-${id}`, expiresAt]
    );
  };

  const seedWebhookEvent = (id: string, createdAt: string) => {
    exec(
      `INSERT INTO line_webhook_events
         (id, dedupe_key, event_type, event_timestamp, created_at)
       VALUES (?, ?, 'message', ?, ?)`,
      [id, `dedupe-${id}`, createdAt, createdAt]
    );
  };

  const seedGoogleNotification = (id: string, receivedAt: string) => {
    exec(
      `INSERT INTO google_calendar_notifications
         (id, channel_id, resource_id, message_number, resource_state, received_at)
       VALUES (?, ?, ?, ?, 'exists', ?)`,
      [id, `chan-${id}`, `res-${id}`, `msg-${id}`, receivedAt]
    );
  };

  const seedRateLimitEvent = (id: string, occurredAt: string) => {
    exec(
      `INSERT INTO rate_limit_events (id, rate_limit_key, action, occurred_at)
       VALUES (?, ?, 'submit', ?)`,
      [id, `key-${id}`, occurredAt]
    );
  };

  const seedConflict = (
    id: string,
    createdAt: string,
    resolutionStatus: "open" | "manual_resolved"
  ) => {
    exec(
      `INSERT INTO google_calendar_conflicts
         (id, store_id, calendar_id, google_event_id, conflict_type,
          google_safe_snapshot_json, resolution_status, created_at)
       VALUES (?, ?, 'cal-1', ?, 'overlap', '{}', ?, ?)`,
      [id, STORE_ID, `evt-${id}`, resolutionStatus, createdAt]
    );
  };

  const seedCalendarSyncJob = (
    id: string,
    status: string,
    createdAt: string,
    updatedAt: string = createdAt
  ) => {
    exec(
      `INSERT INTO calendar_sync_jobs
         (id, dedupe_key, owner_type, owner_id, google_action, status, created_at, updated_at)
       VALUES (?, ?, 'reservation', ?, 'insert', ?, ?, ?)`,
      [id, `dedupe-${id}`, `owner-${id}`, status, createdAt, updatedAt]
    );
  };

  const seedImportJob = (
    id: string,
    status: string,
    createdAt: string,
    updatedAt: string = createdAt
  ) => {
    exec(
      `INSERT INTO google_calendar_import_jobs
         (id, store_id, calendar_id, reason, status, dedupe_key, created_at, updated_at)
       VALUES (?, ?, 'cal-1', 'cron_incremental', ?, ?, ?, ?)`,
      [id, STORE_ID, status, `dedupe-${id}`, createdAt, updatedAt]
    );
  };

  const SERVICE_ID = "service_kyoto_default_60";

  // A reservation backing a lock/change-request. status drives the orphan predicate
  // (active = 'pending_approval'|'confirmed'); updated_at drives the grace window.
  const seedReservation = (id: string, status: string, updatedAt: string) => {
    exec(
      `INSERT INTO reservations
         (id, store_id, service_id, customer_id, resource_id, source, status,
          start_at, end_at, duration_minutes, idempotency_key, version, updated_at)
       VALUES (?, ?, ?, ?, ?, 'web_line', ?, ?, ?, 60, ?, 1, ?)`,
      [
        id,
        STORE_ID,
        SERVICE_ID,
        CUSTOMER_ID,
        RESOURCE_ID,
        status,
        "2026-06-01T01:00:00.000Z",
        "2026-06-01T02:00:00.000Z",
        `idem-${id}`,
        updatedAt
      ]
    );
  };

  const seedGoogleEvent = (id: string, status: string, lastSeenAt: string) => {
    exec(
      `INSERT INTO google_calendar_events
         (id, store_id, calendar_id, google_event_id, source_type, status, last_seen_at)
       VALUES (?, ?, 'cal-1', ?, 'unknown', ?, ?)`,
      [id, STORE_ID, `gevt-${id}`, status, lastSeenAt]
    );
  };

  it("deletes expired transient rows past the 7-day grace and keeps fresh ones", async () => {
    // expires_at + 7d grace tables: expired (10 days ago) should go, recent
    // (1 day ago — still inside the 7-day grace) should stay.
    seedIdempotencyKey("idem-old", daysAgo(10));
    seedIdempotencyKey("idem-fresh", daysAgo(1));
    seedAuthState("auth-old", daysAgo(10));
    seedAuthState("auth-fresh", daysAgo(1));
    seedOutboundWrite("out-old", daysAgo(10));
    seedOutboundWrite("out-fresh", daysAgo(1));

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });

    expect(result.skipped).toBe(false);
    if (result.skipped) return;
    expect(result.deleted.idempotency_keys).toBe(1);
    expect(result.deleted.auth_states).toBe(1);
    expect(result.deleted.google_calendar_outbound_writes).toBe(1);

    expect(exists("idempotency_keys", "idem-old")).toBe(false);
    expect(exists("idempotency_keys", "idem-fresh")).toBe(true);
    expect(exists("auth_states", "auth-old")).toBe(false);
    expect(exists("auth_states", "auth-fresh")).toBe(true);
    expect(exists("google_calendar_outbound_writes", "out-old")).toBe(false);
    expect(exists("google_calendar_outbound_writes", "out-fresh")).toBe(true);
  });

  it("purges only expired PENDING locks — never confirmed or NULL-expiry locks", async () => {
    // pending + past grace → purged; pending inside grace → kept.
    seedSlotLock("lock-expired", daysAgo(10));
    seedSlotLock("lock-fresh", daysAgo(1));
    // confirmed locks block bookings regardless of expires_at: a NULL expiry
    // (the normal confirmed shape) and an anomalous stale non-NULL expiry
    // (data-anomaly case the booking path defends against) must BOTH survive the
    // pending-expiry rule. Each is backed by an ACTIVE reservation so the orphan
    // sweep (⑩) also leaves them alone — this test isolates the pending rule.
    seedReservation("owner-lock-confirmed-null", "confirmed", daysAgo(1));
    seedReservation("owner-lock-confirmed-stale", "confirmed", daysAgo(1));
    seedReservation("owner-ctl-confirmed-null", "confirmed", daysAgo(1));
    seedReservation("owner-ctl-confirmed-stale", "confirmed", daysAgo(1));
    seedSlotLock("lock-confirmed-null", null, "confirmed");
    seedSlotLock("lock-confirmed-stale", daysAgo(10), "confirmed");
    seedCustomerTimeLock("ctl-expired", daysAgo(10));
    seedCustomerTimeLock("ctl-fresh", daysAgo(1));
    seedCustomerTimeLock("ctl-confirmed-null", null, "confirmed");
    seedCustomerTimeLock("ctl-confirmed-stale", daysAgo(10), "confirmed");

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.slot_locks).toBe(1);
    expect(result.deleted.customer_time_locks).toBe(1);
    expect(exists("slot_locks", "lock-expired")).toBe(false);
    expect(exists("slot_locks", "lock-fresh")).toBe(true);
    expect(exists("slot_locks", "lock-confirmed-null")).toBe(true);
    expect(exists("slot_locks", "lock-confirmed-stale")).toBe(true);
    expect(exists("customer_time_locks", "ctl-expired")).toBe(false);
    expect(exists("customer_time_locks", "ctl-fresh")).toBe(true);
    expect(exists("customer_time_locks", "ctl-confirmed-null")).toBe(true);
    expect(exists("customer_time_locks", "ctl-confirmed-stale")).toBe(true);
  });

  it("never sweeps reservation_change_requests (予約履歴 — out of Phase 1 per data-retention.md)", async () => {
    // Owner decision 2026-06-24: change requests are reservation history with an
    // unresolved accounting/tax window (§3.2), so they are NOT auto-deleted. Seed an
    // ancient terminal request and assert it survives + isn't even in the deleted map.
    seedReservation("cr-res-old", "completed", daysAgo(400));
    exec(
      `INSERT INTO reservation_change_requests
         (id, reservation_id, customer_id, request_type, status,
          reservation_version_at_request, current_start_at, current_end_at, updated_at)
       VALUES ('cr-ancient', 'cr-res-old', ?, 'cancel', 'approved', 1, ?, ?, ?)`,
      [CUSTOMER_ID, "2026-06-01T01:00:00.000Z", "2026-06-01T02:00:00.000Z", daysAgo(400)]
    );

    const result = await runRetentionSweepPhase1({ db: d1 as unknown as D1Database, now });
    if (result.skipped) throw new Error("unexpected skip");

    expect(exists("reservation_change_requests", "cr-ancient")).toBe(true);
    expect(result.deleted.reservation_change_requests).toBeUndefined();
  });

  it("purges cancelled/deleted google events past 90 days; keeps active/conflict/ignored and recent", async () => {
    seedGoogleEvent("ge-old-cancelled", "cancelled", daysAgo(91));
    seedGoogleEvent("ge-old-deleted", "deleted", daysAgo(91));
    seedGoogleEvent("ge-recent-cancelled", "cancelled", daysAgo(1)); // recent tombstone → keep
    seedGoogleEvent("ge-old-active", "active", daysAgo(365)); // backs sync dedup → never swept
    seedGoogleEvent("ge-old-conflict", "conflict", daysAgo(365)); // conflict tracking → never swept
    seedGoogleEvent("ge-old-ignored", "ignored", daysAgo(365)); // noise suppression → never swept

    const result = await runRetentionSweepPhase1({ db: d1 as unknown as D1Database, now });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.google_calendar_events).toBe(2);
    expect(exists("google_calendar_events", "ge-old-cancelled")).toBe(false);
    expect(exists("google_calendar_events", "ge-old-deleted")).toBe(false);
    expect(exists("google_calendar_events", "ge-recent-cancelled")).toBe(true);
    expect(exists("google_calendar_events", "ge-old-active")).toBe(true);
    expect(exists("google_calendar_events", "ge-old-conflict")).toBe(true);
    expect(exists("google_calendar_events", "ge-old-ignored")).toBe(true);
  });

  it.each(["dead", "failed", "retryable"])("keeps the source ledger until a %s transfer deletion succeeds", async status => {
    const db = d1 as unknown as D1Database;
    const source = {
      id: "ledger:1", store_id: "source", calendar_id: "old", google_event_id: "event", reservation_id: "moved"
    };
    seedReservation(source.reservation_id, "confirmed", daysAgo(100));
    exec("INSERT INTO stores (id, name, google_calendar_id) VALUES ('source', 'source', 'old')");
    for (const event of [source, { ...source, id: "ledger:2", google_event_id: "other" }]) {
      exec(
        `INSERT INTO google_calendar_events
           (id, store_id, calendar_id, google_event_id, reservation_id, source_type, status, last_seen_at)
         VALUES (?, ?, ?, ?, ?, 'reservation', 'deleted', ?)`,
        [event.id, event.store_id, event.calendar_id, event.google_event_id, event.reservation_id, daysAgo(91)]
      );
    }
    exec(
      `INSERT INTO calendar_sync_jobs
         (id, dedupe_key, owner_type, owner_id, google_action, status, available_at, created_at, updated_at)
       VALUES ('remove', ?, 'reservation', ?, 'delete', ?, ?, ?, ?)`,
      [await transferDeleteKey(source), source.reservation_id, status, daysAgo(100), daysAgo(100), daysAgo(100)]
    );

    await runRetentionSweepPhase1({ db, now });
    expect(exists("calendar_sync_jobs", "remove")).toBe(true);
    expect(exists("google_calendar_events", source.id)).toBe(true);
    expect(exists("google_calendar_events", "ledger:2")).toBe(false);

    exec("UPDATE calendar_sync_jobs SET status = 'succeeded', updated_at = ? WHERE id = 'remove'", [iso(now())]);
    await runRetentionSweepPhase1({ db, now: () => NOW_MS + MS_PER_DAY });
    expect(exists("calendar_sync_jobs", "remove")).toBe(true);
    expect(exists("google_calendar_events", source.id)).toBe(false);

    await runRetentionSweepPhase1({ db, now: () => NOW_MS + 91 * MS_PER_DAY });
    expect(exists("calendar_sync_jobs", "remove")).toBe(false);
  });

  it("releases orphaned confirmed locks (terminal/dangling past grace) with history; keeps active and in-grace", async () => {
    // (1) terminal reservation, last touched past the 1-day grace → orphan → swept.
    seedReservation("owner-lock-orphan-terminal", "cancelled_by_customer", daysAgo(5));
    seedSlotLock("lock-orphan-terminal", null, "confirmed");
    // (2) active reservation → NOT an orphan → kept.
    seedReservation("owner-lock-active", "confirmed", daysAgo(5));
    seedSlotLock("lock-active", null, "confirmed");
    // (3) terminal but cancelled WITHIN the grace window → kept (race protection).
    seedReservation("owner-lock-grace", "cancelled_by_customer", daysAgo(0));
    seedSlotLock("lock-grace", null, "confirmed");
    // (4) dangling: no reservation row at all → orphan → swept immediately.
    seedSlotLock("lock-dangling", null, "confirmed");
    // customer_time_locks: terminal-backed orphan → swept (no history table).
    seedReservation("owner-ctl-orphan", "rejected", daysAgo(5));
    seedCustomerTimeLock("ctl-orphan", null, "confirmed");

    const result = await runRetentionSweepPhase1({ db: d1 as unknown as D1Database, now });
    if (result.skipped) throw new Error("unexpected skip");

    // Pending-expiry rule counts are unaffected (no pending locks seeded here).
    expect(result.deleted.slot_locks).toBe(0);
    expect(result.deleted.slot_locks_orphaned).toBe(2);
    expect(result.deleted.customer_time_locks_orphaned).toBe(1);

    expect(exists("slot_locks", "lock-orphan-terminal")).toBe(false);
    expect(exists("slot_locks", "lock-dangling")).toBe(false);
    expect(exists("slot_locks", "lock-active")).toBe(true);
    expect(exists("slot_locks", "lock-grace")).toBe(true);
    expect(exists("customer_time_locks", "ctl-orphan")).toBe(false);

    // Each released slot_lock is audited (action=released, reason=orphaned_confirmed_lock).
    const history = d1.sqlite
      .prepare(
        "SELECT old_owner_id FROM slot_lock_history WHERE action = 'released' AND reason = 'orphaned_confirmed_lock' ORDER BY old_owner_id"
      )
      .all() as Array<{ old_owner_id: string }>;
    expect(history.map((h) => h.old_owner_id)).toEqual([
      "owner-lock-dangling",
      "owner-lock-orphan-terminal"
    ]);
  });

  it("treats the orphan grace boundary as inclusive (>=): exactly-at-cutoff kept, past-cutoff swept", async () => {
    // graceCutoff = NOW - 1 day. A terminal reservation last touched EXACTLY at the
    // cutoff is still protected (>=); one a second earlier is released.
    seedReservation("owner-lock-at-cutoff", "cancelled_by_customer", iso(NOW_MS - MS_PER_DAY));
    seedSlotLock("lock-at-cutoff", null, "confirmed");
    seedReservation("owner-lock-past-cutoff", "cancelled_by_customer", iso(NOW_MS - MS_PER_DAY - 1000));
    seedSlotLock("lock-past-cutoff", null, "confirmed");

    const result = await runRetentionSweepPhase1({ db: d1 as unknown as D1Database, now });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.slot_locks_orphaned).toBe(1);
    expect(exists("slot_locks", "lock-at-cutoff")).toBe(true);
    expect(exists("slot_locks", "lock-past-cutoff")).toBe(false);
  });

  it("caps orphan slot_lock release at DELETE_BATCH_LIMIT with history exactly matching deletes", async () => {
    // 501 dangling confirmed locks → only 500 released this run (cap), with EXACTLY
    // 500 audit rows (history == delete, the data-loss-sensitive invariant) and 1
    // left to drain on the next daily run.
    for (let i = 0; i < 501; i++) {
      seedSlotLock(`bulk-${String(i).padStart(4, "0")}`, null, "confirmed");
    }

    const result = await runRetentionSweepPhase1({ db: d1 as unknown as D1Database, now });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.slot_locks_orphaned).toBe(500);

    const released = d1.sqlite
      .prepare("SELECT COUNT(*) AS n FROM slot_lock_history WHERE reason = 'orphaned_confirmed_lock'")
      .get() as { n: number | bigint };
    expect(Number(released.n)).toBe(500);

    // Identity (not just count): the audited rows must BE the deleted rows. The one
    // survivor (rowid-LIMIT excludes the last-inserted bulk-0500) must NOT appear in
    // history — proving the batch's history-INSERT and DELETE selected the SAME
    // ORDER BY rowid LIMIT set, not two different 500-row slices with equal counts.
    const survivors = d1.sqlite
      .prepare("SELECT id, owner_id FROM slot_locks")
      .all() as Array<{ id: string; owner_id: string }>;
    expect(survivors).toHaveLength(1);
    expect(survivors[0].id).toBe("bulk-0500");
    const survivorAudited = d1.sqlite
      .prepare("SELECT 1 FROM slot_lock_history WHERE old_owner_id = ? AND reason = 'orphaned_confirmed_lock'")
      .get(survivors[0].owner_id);
    expect(survivorAudited).toBeUndefined();
  });

  it("applies fixed-age windows on the correct timestamp column per table", async () => {
    // line_webhook_events / google_calendar_notifications: 90 days.
    seedWebhookEvent("wh-old", daysAgo(91));
    seedWebhookEvent("wh-fresh", daysAgo(89));
    seedGoogleNotification("gn-old", daysAgo(91));
    seedGoogleNotification("gn-fresh", daysAgo(89));
    // rate_limit_events: 60 days.
    seedRateLimitEvent("rl-old", daysAgo(61));
    seedRateLimitEvent("rl-fresh", daysAgo(59));

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.line_webhook_events).toBe(1);
    expect(result.deleted.google_calendar_notifications).toBe(1);
    expect(result.deleted.rate_limit_events).toBe(1);
    expect(exists("line_webhook_events", "wh-old")).toBe(false);
    expect(exists("line_webhook_events", "wh-fresh")).toBe(true);
    expect(exists("google_calendar_notifications", "gn-old")).toBe(false);
    expect(exists("google_calendar_notifications", "gn-fresh")).toBe(true);
    expect(exists("rate_limit_events", "rl-old")).toBe(false);
    expect(exists("rate_limit_events", "rl-fresh")).toBe(true);
  });

  it("purges only resolved conflicts older than 180 days; keeps open ones", async () => {
    seedConflict("cf-open-old", daysAgo(200), "open");
    seedConflict("cf-resolved-old", daysAgo(200), "manual_resolved");
    seedConflict("cf-resolved-recent", daysAgo(100), "manual_resolved");

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.google_calendar_conflicts).toBe(1);
    expect(exists("google_calendar_conflicts", "cf-open-old")).toBe(true);
    expect(exists("google_calendar_conflicts", "cf-resolved-old")).toBe(false);
    expect(exists("google_calendar_conflicts", "cf-resolved-recent")).toBe(true);
  });

  it("is idempotent within the same UTC day (second run is skipped)", async () => {
    seedIdempotencyKey("idem-old", daysAgo(10));

    const first = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    expect(first.skipped).toBe(false);

    // Insert another expired row; the same-day second run must NOT delete it.
    seedIdempotencyKey("idem-old-2", daysAgo(10));

    const second = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    expect(second.skipped).toBe(true);
    if (!second.skipped) return;
    expect(second.reason).toBe("already_ran_today");
    // The row added after the first run survives because the second run skipped.
    expect(exists("idempotency_keys", "idem-old-2")).toBe(true);
  });

  it("runs again on a different UTC day", async () => {
    seedIdempotencyKey("idem-day1", daysAgo(10));
    const first = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    expect(first.skipped).toBe(false);

    seedIdempotencyKey("idem-day2", daysAgo(20));
    const nextDay = () => NOW_MS + MS_PER_DAY;
    const second = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now: nextDay
    });
    expect(second.skipped).toBe(false);
    if (second.skipped) return;
    expect(second.deleted.idempotency_keys).toBe(1);
    expect(exists("idempotency_keys", "idem-day2")).toBe(false);
  });

  it("caps each table at 500 rows per run and drains the remainder next day", async () => {
    for (let index = 0; index < 600; index += 1) {
      seedAuthState(`auth-bulk-${index}`, daysAgo(30));
    }
    expect(count("auth_states")).toBe(600);

    const first = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (first.skipped) throw new Error("unexpected skip");
    expect(first.deleted.auth_states).toBe(500);
    expect(count("auth_states")).toBe(100);

    // Next-day run drains the remaining 100.
    const nextDay = () => NOW_MS + MS_PER_DAY;
    const second = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now: nextDay
    });
    if (second.skipped) throw new Error("unexpected skip");
    expect(second.deleted.auth_states).toBe(100);
    expect(count("auth_states")).toBe(0);
  });

  it("leaves out-of-scope tables (customers) untouched", async () => {
    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (result.skipped) throw new Error("unexpected skip");
    // Phase 1 must never touch customers / reservations / audit logs.
    expect(result.deleted).not.toHaveProperty("customers");
    expect(exists("customers", CUSTOMER_ID)).toBe(true);
  });

  it("compares CURRENT_TIMESTAMP-format rows correctly (no premature deletion)", async () => {
    // Production INSERTs often rely on the column DEFAULT CURRENT_TIMESTAMP,
    // which stores 'YYYY-MM-DD HH:MM:SS' (space, no T/Z). A raw TEXT '<'
    // against an ISO cutoff would treat same-day space-format rows as older
    // (' ' < 'T') and delete them up to ~a day early. datetime() on both
    // sides normalizes the comparison.
    const nowMs = Date.UTC(2026, 5, 7, 12, 0, 0);
    const cutoffDays = 90;
    const freshMs = nowMs - (cutoffDays - 1) * 24 * 60 * 60 * 1000;
    const oldMs = nowMs - (cutoffDays + 1) * 24 * 60 * 60 * 1000;
    const toCurrentTimestamp = (ms: number) =>
      new Date(ms).toISOString().slice(0, 19).replace("T", " ");

    seedWebhookEvent("evt-fresh-space", toCurrentTimestamp(freshMs));
    seedWebhookEvent("evt-old-space", toCurrentTimestamp(oldMs));

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now: () => nowMs
    });
    expect(result.skipped).toBe(false);

    const rows = d1.sqlite
      .prepare("SELECT id FROM line_webhook_events ORDER BY id")
      .all() as { id: string }[];
    // The 89-day-old space-format row MUST survive; the 91-day-old one is purged.
    expect(rows.map((r) => r.id)).toContain("evt-fresh-space");
    expect(rows.map((r) => r.id)).not.toContain("evt-old-space");
  });

  it("releases the daily marker on a DELETE failure so a same-day retry runs", async () => {
    seedIdempotencyKey("idem-old", daysAgo(10));

    // Fault injection: fail the line_webhook_events DELETE (a mid-sequence
    // rule), leaving earlier tables already swept.
    const failingDb = {
      prepare: (sql: string) => {
        if (sql.includes("line_webhook_events")) {
          return {
            bind: () => ({
              run: () => Promise.reject(new Error("injected_d1_failure"))
            })
          };
        }
        return d1.prepare(sql);
      }
    } as unknown as D1Database;

    await expect(
      runRetentionSweepPhase1({ db: failingDb, now })
    ).rejects.toThrow("injected_d1_failure");
    // Earlier rules in the sequence already ran (partial progress preserved).
    expect(exists("idempotency_keys", "idem-old")).toBe(false);

    // The marker was released, so the SAME-DAY retry must run (not skip) and
    // complete against a healthy db.
    const retry = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    expect(retry.skipped).toBe(false);
  });

  it("writes a completion marker only after the sweep finishes", async () => {
    const markers = (taskKey: string): Array<{ day_bucket: string; completed_at: string }> =>
      d1.sqlite
        .prepare(
          "SELECT day_bucket, completed_at FROM google_calendar_history_maintenance_runs WHERE task_key = ?"
        )
        .all(taskKey) as Array<{ day_bucket: string; completed_at: string }>;

    const result = await runRetentionSweepPhase1({ db: d1 as unknown as D1Database, now });

    expect(result.skipped).toBe(false);
    expect(markers("retention_sweep_phase1_completed")).toEqual([
      { day_bucket: "2026-06-07", completed_at: iso(NOW_MS) }
    ]);
  });

  it("writes NO completion marker when the sweep fails, even though the lock was taken", async () => {
    // The lock is written before the work and released by the failure handler.
    // The completion marker must never appear for a run that did not finish —
    // it is what the daily-ops heartbeat reads.
    const failingDb = {
      prepare: (sql: string) => {
        if (sql.includes("line_webhook_events")) {
          return {
            bind: () => ({
              run: () => Promise.reject(new Error("injected_d1_failure"))
            })
          };
        }
        return d1.prepare(sql);
      }
    } as unknown as D1Database;

    await expect(runRetentionSweepPhase1({ db: failingDb, now })).rejects.toThrow(
      "injected_d1_failure"
    );

    const completed = d1.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM google_calendar_history_maintenance_runs WHERE task_key = ?"
      )
      .get("retention_sweep_phase1_completed") as { n: number | bigint };
    expect(Number(completed.n)).toBe(0);
  });

  it("keeps the sweep successful when only the completion marker write fails", async () => {
    // A marker write failure must not undo deletes that already happened; it is
    // reported to Sentry and surfaces as one night missing from the report.
    seedIdempotencyKey("idem-old", daysAgo(10));
    const failingDb = {
      // `batch` is delegated because this test reaches further into the sweep
      // than the DELETE-failure one above: the orphan-lock release uses it.
      batch: (statements: unknown[]) => d1.batch(statements as never),
      prepare: (sql: string) => {
        if (sql.includes("INSERT OR REPLACE INTO google_calendar_history_maintenance_runs")) {
          return {
            bind: () => ({
              run: () => Promise.reject(new Error("injected_completion_marker_failure"))
            })
          };
        }
        return d1.prepare(sql);
      }
    } as unknown as D1Database;

    const result = await runRetentionSweepPhase1({ db: failingDb, now });

    expect(result.skipped).toBe(false);
    expect(exists("idempotency_keys", "idem-old")).toBe(false);
    expect(safeCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "injected_completion_marker_failure" }),
      expect.objectContaining({
        contexts: expect.objectContaining({
          retention_sweep: expect.objectContaining({ stage: "completion_marker" })
        })
      })
    );
  });

  it("reports a marker INSERT failure to Sentry before rethrowing", async () => {
    // The marker INSERT runs before the main try/catch; without its own
    // capture, a D1 failure here would be swallowed silently by the cron
    // call-site (which assumes every failure path self-reports).
    const failingDb = {
      prepare: (sql: string) => {
        if (sql.includes("INSERT OR IGNORE INTO google_calendar_history_maintenance_runs")) {
          return {
            bind: () => ({
              run: () => Promise.reject(new Error("injected_marker_insert_failure"))
            })
          };
        }
        return d1.prepare(sql);
      }
    } as unknown as D1Database;

    await expect(
      runRetentionSweepPhase1({ db: failingDb, now })
    ).rejects.toThrow("injected_marker_insert_failure");
    expect(safeCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "injected_marker_insert_failure" }),
      expect.objectContaining({
        contexts: expect.objectContaining({
          retention_sweep: expect.objectContaining({ stage: "marker_insert" })
        })
      })
    );
  });

  it.each([{ aged: 584, deleted: 584 }, { aged: 1001, deleted: 1000 }])(
    "keeps up with normal import volume while bounding cleanup ($aged aged jobs)",
    async ({ aged, deleted }) => {
      for (let index = 0; index < aged; index += 1) {
        seedImportJob(`aged-${index}`, "succeeded", daysAgo(181));
      }
      seedImportJob("fresh-terminal", "dead", daysAgo(179));
      for (const status of ["queued", "retryable", "processing"]) {
        seedImportJob(`inflight-${status}`, status, daysAgo(181));
      }

      const result = await runRetentionSweepPhase1({ db: d1 as unknown as D1Database, now });
      if (result.skipped) throw new Error("unexpected skip");
      expect(result.deleted.google_calendar_import_jobs).toBe(deleted);
      expect(count("google_calendar_import_jobs")).toBe(aged - deleted + 4);
      expect(exists("google_calendar_import_jobs", "fresh-terminal")).toBe(true);
      for (const status of ["queued", "retryable", "processing"]) {
        expect(exists("google_calendar_import_jobs", `inflight-${status}`)).toBe(true);
      }
    }
  );

  it("purges only terminal Google sync/import job rows past retention; keeps in-flight and fresh", async () => {
    // calendar_sync_jobs: 90-day retention; import_jobs: 180. Only terminal
    // statuses ('succeeded'/'failed'/'dead') are eligible; in-flight rows
    // ('queued'/'processing'/'retryable') must NEVER be purged, even when old,
    // so a job mid-retry is never deleted out from under its processor.
    seedCalendarSyncJob("cs-terminal-old", "failed", daysAgo(91));
    seedCalendarSyncJob("cs-transfer", "dead", daysAgo(91));
    exec("UPDATE calendar_sync_jobs SET dedupe_key = 'transfer-delete:old', google_action = 'delete' WHERE id = 'cs-transfer'", []);
    seedCalendarSyncJob("cs-inflight-old", "processing", daysAgo(91));
    seedCalendarSyncJob("cs-terminal-fresh", "succeeded", daysAgo(89));
    seedImportJob("ij-terminal-old", "succeeded", daysAgo(181));
    seedImportJob("ij-inflight-old", "queued", daysAgo(181));
    seedImportJob("ij-terminal-fresh", "dead", daysAgo(179));

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.calendar_sync_jobs).toBe(1);
    expect(result.deleted.google_calendar_import_jobs).toBe(1);

    // Terminal + past cutoff → purged.
    expect(exists("calendar_sync_jobs", "cs-terminal-old")).toBe(false);
    expect(exists("calendar_sync_jobs", "cs-transfer")).toBe(true);
    expect(exists("google_calendar_import_jobs", "ij-terminal-old")).toBe(false);
    // In-flight → never purged, even when older than the cutoff.
    expect(exists("calendar_sync_jobs", "cs-inflight-old")).toBe(true);
    expect(exists("google_calendar_import_jobs", "ij-inflight-old")).toBe(true);
    // Terminal but inside the retention window → kept.
    expect(exists("calendar_sync_jobs", "cs-terminal-fresh")).toBe(true);
    expect(exists("google_calendar_import_jobs", "ij-terminal-fresh")).toBe(true);
  });

  it("never sweeps notification_jobs unless notification retention is switched on", async () => {
    // specs/015-notification-retention: the 90-day rule runs only when the caller
    // passes notificationRetention (staging, local and production since PR-C). A caller that
    // does not pass it must leave even long-terminal rows untouched, with no
    // deleted-count key either.
    exec(
      `INSERT INTO notification_jobs
         (id, dedupe_key, template_key, recipient_type, recipient_id, status, created_at, updated_at)
       VALUES ('nj-policy', 'dedupe-nj-policy', 'reservation_confirmed', 'customer', 'rcpt-nj-policy', 'dead', ?, ?)`,
      [daysAgo(400), daysAgo(400)]
    );
    exec(
      `INSERT INTO notification_jobs
         (id, dedupe_key, template_key, recipient_type, recipient_id, status, created_at, updated_at)
       VALUES ('nj-policy-sent', 'dedupe-nj-policy-sent', 'reservation_confirmed', 'customer', 'rcpt-nj-policy', 'succeeded', ?, ?)`,
      [daysAgo(400), daysAgo(400)]
    );

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.notification_jobs).toBeUndefined();
    expect(exists("notification_jobs", "nj-policy")).toBe(true);
    expect(exists("notification_jobs", "nj-policy-sent")).toBe(true);
  });

  it("keeps an old job that only just reached a terminal state (updated_at within window)", async () => {
    // A job created long ago can be dead-lettered or retried-then-failed
    // *recently*. Retention is keyed off updated_at, so the fresh failure stays
    // visible to the admin attention list / 24h ops counts until it ages out by
    // last activity — it is NOT swept just because created_at is past the window.
    seedCalendarSyncJob("cs-old-fresh-fail", "failed", daysAgo(120), daysAgo(1));
    seedImportJob("ij-old-fresh-fail", "dead", daysAgo(300), daysAgo(1));
    // Control: old by both timestamps → still swept.
    seedCalendarSyncJob("cs-old-stale", "failed", daysAgo(120), daysAgo(120));

    const result = await runRetentionSweepPhase1({
      db: d1 as unknown as D1Database,
      now
    });
    if (result.skipped) throw new Error("unexpected skip");

    expect(exists("calendar_sync_jobs", "cs-old-fresh-fail")).toBe(true);
    expect(exists("google_calendar_import_jobs", "ij-old-fresh-fail")).toBe(true);
    expect(exists("calendar_sync_jobs", "cs-old-stale")).toBe(false);
  });

  // specs/015-notification-retention: notification jobs are kept 90 days (owner
  // decision 2026-12-10). Failures go only once acknowledged, counted from the later
  // of the failure and the last acknowledgement.
  describe("notification retention", () => {
    const sweep = (db: SqliteD1Database = d1, at: () => number = now) =>
      runRetentionSweepPhase1({ db: db as unknown as D1Database, now: at, notificationRetention: true });

    const seedJob = (
      id: string,
      status: string,
      updatedAt: string,
      options: { lastError?: string; db?: SqliteD1Database; reservationId?: string; templateKey?: string } = {}
    ) => {
      (options.db ?? d1).sqlite
        .prepare(
          `INSERT INTO notification_jobs
             (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, last_error,
              created_at, updated_at)
           VALUES (?, ?, ?, 'customer', 'rcpt-retention', ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          `dedupe-${id}`,
          options.templateKey ?? "reservation_confirmed",
          options.reservationId ?? null,
          status,
          options.lastError ?? null,
          updatedAt,
          updatedAt
        );
    };

    const seedLog = (jobId: string, logId: string, createdAt: string, sentCount = 1) => {
      exec(
        `INSERT INTO notification_logs
           (id, notification_job_id, template_key, recipient_type, recipient_id, attempt, status, sent_count, created_at)
         VALUES (?, ?, 'reservation_confirmed', 'customer', 'rcpt-retention', 1, 'succeeded', ?, ?)`,
        [logId, jobId, sentCount, createdAt]
      );
    };

    const seedAck = (
      jobId: string,
      ackId: string,
      createdAt: string,
      { action = "admin_sync_job_acknowledged", targetType = "notification_jobs" } = {}
    ) => {
      exec(
        `INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, created_at)
         VALUES (?, 'staff', 'staff-retention', ?, ?, ?, ?)`,
        [ackId, action, targetType, jobId, createdAt]
      );
    };

    const statusCounts = () =>
      d1.sqlite
        .prepare(
          `SELECT status, COUNT(*) AS n FROM notification_jobs
            WHERE status != 'succeeded'
              AND NOT EXISTS (
                SELECT 1 FROM audit_logs
                 WHERE target_type = 'notification_jobs'
                   AND target_id = notification_jobs.id
                   AND action = 'admin_sync_job_acknowledged'
              )
            GROUP BY status ORDER BY status`
        )
        .all();

    // One hour either side of 90 days pins the window: 89 or 91 days fails a case.
    const pastWindow = iso(NOW_MS - 90 * MS_PER_DAY - 60 * 60 * 1000);
    const insideWindow = iso(NOW_MS - 90 * MS_PER_DAY + 60 * 60 * 1000);

    it("deletes succeeded jobs and their logs past 90 days; keeps younger ones", async () => {
      seedJob("sent-past", "succeeded", pastWindow);
      seedLog("sent-past", "log-past-a", pastWindow);
      seedLog("sent-past", "log-past-b", pastWindow);
      seedJob("sent-inside", "succeeded", insideWindow);
      seedLog("sent-inside", "log-inside", insideWindow);
      seedJob("sent-today", "succeeded", daysAgo(0));

      const result = await sweep();
      if (result.skipped) throw new Error("unexpected skip");

      expect(result.deleted.notification_jobs).toBe(1);
      expect(exists("notification_jobs", "sent-past")).toBe(false);
      expect(exists("notification_logs", "log-past-a")).toBe(false);
      expect(exists("notification_logs", "log-past-b")).toBe(false);
      expect(exists("notification_jobs", "sent-inside")).toBe(true);
      expect(exists("notification_logs", "log-inside")).toBe(true);
      expect(exists("notification_jobs", "sent-today")).toBe(true);
    });

    it("compares the SQLite default and ISO timestamp forms as the same instant", async () => {
      // NOW is 2026-06-07T12:00:00Z, so 90 days before is 2026-03-09 12:00.
      seedJob("sqlite-past", "succeeded", "2026-03-09 11:00:00");
      seedJob("iso-past", "succeeded", "2026-03-09T11:00:00.000Z");
      seedJob("sqlite-inside", "succeeded", "2026-03-09 13:00:00");
      seedJob("iso-inside", "succeeded", "2026-03-09T13:00:00.000Z");

      const result = await sweep();
      if (result.skipped) throw new Error("unexpected skip");

      expect(result.deleted.notification_jobs).toBe(2);
      expect(exists("notification_jobs", "sqlite-past")).toBe(false);
      expect(exists("notification_jobs", "iso-past")).toBe(false);
      expect(exists("notification_jobs", "sqlite-inside")).toBe(true);
      expect(exists("notification_jobs", "iso-inside")).toBe(true);
    });

    it("never deletes a job whose updated_at is not a readable time", async () => {
      // datetime() reads '12:00:00' as 2000-01-01 and '0' as a Julian day, so these
      // would count as old without the date-shape check.
      seedJob("unreadable", "succeeded", "not-a-time");
      seedJob("time-only", "succeeded", "12:00:00");
      seedJob("julian-day", "succeeded", "0");

      const result = await sweep();
      if (result.skipped) throw new Error("unexpected skip");

      expect(result.deleted.notification_jobs).toBe(0);
      for (const id of ["unreadable", "time-only", "julian-day"]) expect(exists("notification_jobs", id)).toBe(true);
    });

    it("leaves this month's LINE send count unchanged", async () => {
      const monthStart = "2026-06-01T00:00:00.000Z";
      seedJob("sent-old", "succeeded", daysAgo(120));
      seedLog("sent-old", "log-old", daysAgo(120), 3);
      seedJob("sent-this-month", "succeeded", daysAgo(1));
      seedLog("sent-this-month", "log-this-month", daysAgo(1), 2);
      const before = await countLineSendsSince(d1 as unknown as D1Database, monthStart);

      await sweep();

      expect(exists("notification_logs", "log-old")).toBe(false);
      expect(await countLineSendsSince(d1 as unknown as D1Database, monthStart)).toBe(before);
      expect(before).toBe(2);
    });

    it("keeps unacknowledged failures and in-flight jobs however old", async () => {
      seedJob("dead-quota", "dead", daysAgo(200), { lastError: "line-monthly-quota-exhausted" });
      seedJob("dead-other", "dead", daysAgo(200), { lastError: "line-http-500" });
      seedJob("failed-old", "failed", daysAgo(200));
      for (const status of ["queued", "processing", "retryable"]) {
        seedJob(`inflight-${status}`, status, daysAgo(200));
      }
      const before = statusCounts();

      const result = await sweep();
      if (result.skipped) throw new Error("unexpected skip");

      expect(result.deleted.notification_jobs).toBe(0);
      for (const id of ["dead-quota", "dead-other", "failed-old", "inflight-queued", "inflight-processing", "inflight-retryable"]) {
        expect(exists("notification_jobs", id)).toBe(true);
      }
      expect(statusCounts()).toEqual(before);
    });

    it("deletes an acknowledged failure only 90 days after both the failure and the last acknowledgement", async () => {
      seedJob("acked-recently", "dead", daysAgo(200));
      seedAck("acked-recently", "ack-recent", daysAgo(10));
      seedJob("acked-long-ago", "failed", daysAgo(200));
      seedLog("acked-long-ago", "log-acked-long-ago", daysAgo(200));
      seedAck("acked-long-ago", "ack-long-ago", daysAgo(100));
      seedJob("acked-twice", "dead", daysAgo(200));
      seedAck("acked-twice", "ack-twice-old", daysAgo(100));
      seedAck("acked-twice", "ack-twice-new", daysAgo(10));
      seedJob("acked-unreadable", "dead", daysAgo(200));
      seedAck("acked-unreadable", "ack-unreadable-old", daysAgo(100));
      seedAck("acked-unreadable", "ack-unreadable", "garbage");
      seedJob("acked-time-only", "dead", daysAgo(200));
      seedAck("acked-time-only", "ack-time-only-old", daysAgo(100));
      seedAck("acked-time-only", "ack-time-only", "12:00:00");
      seedJob("failed-recently-acked-long-ago", "dead", daysAgo(30));
      seedAck("failed-recently-acked-long-ago", "ack-before-failure", daysAgo(100));

      const result = await sweep();
      if (result.skipped) throw new Error("unexpected skip");

      expect(result.deleted.notification_jobs).toBe(1);
      expect(exists("notification_jobs", "acked-long-ago")).toBe(false);
      expect(exists("notification_logs", "log-acked-long-ago")).toBe(false);
      expect(exists("audit_logs", "ack-long-ago")).toBe(true);
      expect(exists("notification_jobs", "acked-recently")).toBe(true);
      expect(exists("notification_jobs", "acked-twice")).toBe(true);
      expect(exists("notification_jobs", "acked-unreadable")).toBe(true);
      expect(exists("notification_jobs", "acked-time-only")).toBe(true);
      expect(exists("notification_jobs", "failed-recently-acked-long-ago")).toBe(true);
    });

    it("counts only an acknowledgement record of a notification job as an acknowledgement", async () => {
      // A retry record, or an acknowledgement of another kind of job with the same id,
      // leaves the failure open: the job and every job of its reservation stay.
      seedJob("retry-queued-only", "dead", daysAgo(200));
      seedAck("retry-queued-only", "audit-retry-queued", daysAgo(100), { action: "admin_sync_job_retry_queued" });
      seedJob("other-target-only", "dead", daysAgo(200));
      seedAck("other-target-only", "audit-other-target", daysAgo(100), { targetType: "calendar_sync_jobs" });
      for (const [suffix, overrides] of [
        ["action", { action: "admin_sync_job_retry_queued" }],
        ["target", { targetType: "calendar_sync_jobs" }]
      ] as const) {
        seedReservation(`res-near-miss-${suffix}`, "completed", daysAgo(200));
        seedJob(`near-miss-${suffix}-dead`, "dead", daysAgo(200), { reservationId: `res-near-miss-${suffix}` });
        seedAck(`near-miss-${suffix}-dead`, `audit-near-miss-${suffix}`, daysAgo(100), overrides);
        seedJob(`near-miss-${suffix}-sent`, "succeeded", daysAgo(120), {
          reservationId: `res-near-miss-${suffix}`,
          templateKey: "reservation_time_changed"
        });
      }

      const result = await sweep();
      if (result.skipped) throw new Error("unexpected skip");

      expect(result.deleted.notification_jobs).toBe(0);
      for (const id of [
        "retry-queued-only",
        "other-target-only",
        "near-miss-action-dead",
        "near-miss-action-sent",
        "near-miss-target-dead",
        "near-miss-target-sent"
      ]) {
        expect(exists("notification_jobs", id)).toBe(true);
      }
    });

    it("keeps every job of a reservation while one of its jobs still needs attention or may still send", async () => {
      // The sender skips an older job when a newer job of the same reservation exists
      // (customerNotificationEligibilitySql). Deleting the newer succeeded job would let
      // a retried old failure send a stale confirmation.
      seedReservation("res-open-failure", "confirmed", daysAgo(200));
      seedJob("confirm-dead", "dead", daysAgo(200), { reservationId: "res-open-failure" });
      seedJob("moved-sent", "succeeded", daysAgo(120), {
        reservationId: "res-open-failure",
        templateKey: "reservation_time_changed"
      });
      seedReservation("res-in-flight", "completed", daysAgo(200));
      seedJob("reminder-queued", "queued", daysAgo(150), {
        reservationId: "res-in-flight",
        templateKey: "reservation_reminder"
      });
      seedJob("confirm-sent", "succeeded", daysAgo(150), { reservationId: "res-in-flight" });
      seedReservation("res-closed", "completed", daysAgo(200));
      seedJob("closed-dead", "dead", daysAgo(200), { reservationId: "res-closed" });
      seedAck("closed-dead", "ack-closed", daysAgo(100));
      seedJob("closed-sent", "succeeded", daysAgo(120), {
        reservationId: "res-closed",
        templateKey: "reservation_time_changed"
      });

      const result = await sweep();
      if (result.skipped) throw new Error("unexpected skip");

      expect(exists("notification_jobs", "moved-sent")).toBe(true);
      expect(exists("notification_jobs", "confirm-dead")).toBe(true);
      expect(exists("notification_jobs", "confirm-sent")).toBe(true);
      expect(exists("notification_jobs", "reminder-queued")).toBe(true);
      expect(exists("notification_jobs", "closed-dead")).toBe(false);
      expect(exists("notification_jobs", "closed-sent")).toBe(false);
      expect(result.deleted.notification_jobs).toBe(2);
    });

    it("has already released orphaned locks when the notification delete fails", async () => {
      seedSlotLock("orphan-before-notifications", null, "confirmed");
      const failingDb = {
        prepare: (sql: string) => {
          if (sql.includes("DELETE FROM notification_jobs")) {
            const fail = () => Promise.reject(new Error("injected_notification_failure"));
            return { bind: () => ({ run: fail, all: fail }) };
          }
          return d1.prepare(sql);
        },
        batch: (statements: unknown[]) => d1.batch(statements as never)
      } as unknown as D1Database;

      await expect(
        runRetentionSweepPhase1({ db: failingDb, now, notificationRetention: true })
      ).rejects.toThrow("injected_notification_failure");
      expect(exists("slot_locks", "orphan-before-notifications")).toBe(false);
    });

    it("caps each run at 500 jobs and drains the rest the next day", async () => {
      for (let index = 0; index < 501; index += 1) seedJob(`bulk-${index}`, "succeeded", daysAgo(91));

      const first = await sweep();
      if (first.skipped) throw new Error("unexpected skip");
      expect(first.deleted.notification_jobs).toBe(500);
      expect(count("notification_jobs")).toBe(1);

      const second = await sweep(d1, () => NOW_MS + MS_PER_DAY);
      if (second.skipped) throw new Error("unexpected skip");
      expect(second.deleted.notification_jobs).toBe(1);
      expect(count("notification_jobs")).toBe(0);
    });

    it("runs last and leaves every other rule's counts unchanged", async () => {
      const other = createMigratedSqliteD1();
      dropLockOwnerInsertGuards(other);
      for (const db of [d1, other]) {
        db.sqlite
          .prepare(
            `INSERT INTO calendar_sync_jobs
               (id, dedupe_key, owner_type, owner_id, google_action, status, created_at, updated_at)
             VALUES ('cs-old', 'dedupe-cs-old', 'reservation', 'owner-cs-old', 'insert', 'failed', ?, ?)`
          )
          .run(daysAgo(91), daysAgo(91));
        seedJob("sent-old", "succeeded", daysAgo(91), { db });
      }

      const withRule = await sweep();
      const withoutRule = await runRetentionSweepPhase1({ db: other as unknown as D1Database, now });
      if (withRule.skipped || withoutRule.skipped) throw new Error("unexpected skip");

      expect(Object.keys(withRule.deleted).at(-1)).toBe("notification_jobs");
      const { notification_jobs: deletedJobs, ...others } = withRule.deleted;
      expect(deletedJobs).toBe(1);
      expect(others).toEqual(withoutRule.deleted);
    });

    it("switches on in staging, local and production (PR-C), and nowhere else", () => {
      expect(isNotificationRetentionSweepEnabled({ ENVIRONMENT: "staging" })).toBe(true);
      expect(isNotificationRetentionSweepEnabled({ ENVIRONMENT: "local" })).toBe(true);
      expect(isNotificationRetentionSweepEnabled({ ENVIRONMENT: "production" })).toBe(true);
      expect(isNotificationRetentionSweepEnabled({ ENVIRONMENT: "preview" } as never)).toBe(false);
      expect(isNotificationRetentionSweepEnabled({})).toBe(false);
    });
  });
});
