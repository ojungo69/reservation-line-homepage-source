import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FREE_REMINDER_PAYLOAD, countMissedFreeReminders, dispatchReservationReminders } from "../src/notifications/reminder-dispatcher";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// ── Time anchors ──────────────────────────────────────────────────────
// All tests use a fixed "now" so arithmetic is deterministic.
// Reservation at 10:00 UTC, dispatcher runs at 09:35 UTC.
const RESERVATION_START = "2026-06-01T10:00:00.000Z";
const NOW_MS = Date.parse("2026-06-01T09:35:00.000Z"); // 25 min before start

// ── Seed helpers ──────────────────────────────────────────────────────
const STORE_ID = "kyoto";
const STORE_ID_B = "osaka";
const LINE_IDENTITY_ID = "line_identity_reminder_1";
const CUSTOMER_ID = "customer_reminder_1";

const seedCustomer = (d1: SqliteD1Database, id: string) => {
  d1.sqlite.exec(
    `INSERT OR IGNORE INTO customers (id, display_name, display_name_kana, phone_hash, block_status)
     VALUES ('${id}', 'Test Customer', 'テストカスタマー', 'hash_reminder_1', 'active')`
  );
};

const seedLineIdentity = (
  d1: SqliteD1Database,
  id: string,
  customerId: string,
  lineUserId: string
) => {
  d1.sqlite.exec(
    `INSERT OR IGNORE INTO line_identities (id, customer_id, provider, channel_id, line_user_id)
     VALUES ('${id}', '${customerId}', 'line', 'ch_1', '${lineUserId}')`
  );
};

const seedReservation = (
  d1: SqliteD1Database,
  opts: {
    id: string;
    storeId: string;
    status?: string;
    startAt?: string;
    lineIdentityId?: string | null;
    version?: number;
  }
) => {
  const status = opts.status ?? "confirmed";
  const startAt = opts.startAt ?? RESERVATION_START;
  const lineIdentityId = opts.lineIdentityId === undefined ? LINE_IDENTITY_ID : opts.lineIdentityId;
  const version = opts.version ?? 1;
  // end_at must be > start_at
  const endAt = new Date(Date.parse(startAt) + 60 * 60 * 1000).toISOString();
  d1.sqlite.exec(
    `INSERT INTO reservations (
       id, store_id, service_id, customer_id, resource_id, line_identity_id,
       source, status, start_at, end_at, duration_minutes,
       idempotency_key, version
     ) VALUES (
       '${opts.id}', '${opts.storeId}',
       'service_${opts.storeId}_default_60',
       '${CUSTOMER_ID}',
       'resource_${opts.storeId}_calendar',
       ${lineIdentityId === null ? "NULL" : `'${lineIdentityId}'`},
       'web_line', '${status}', '${startAt}', '${endAt}', 60,
       'idem_${opts.id}', ${version}
     )`
  );
};

const setReminderOffset = (d1: SqliteD1Database, storeId: string, offsetMinutes: number | null) => {
  d1.sqlite.exec(
    `UPDATE store_settings
     SET reservation_reminder_offset_minutes = ${offsetMinutes === null ? "NULL" : offsetMinutes}
     WHERE store_id = '${storeId}'`
  );
};

const countNotificationJobs = (d1: SqliteD1Database, templateKey: string): number => {
  const row = d1.sqlite
    .prepare("SELECT count(*) AS cnt FROM notification_jobs WHERE template_key = ?")
    .get(templateKey) as { cnt: number };
  return row.cnt;
};

const getNotificationJobDedupeKeys = (d1: SqliteD1Database, templateKey: string): string[] => {
  const rows = d1.sqlite
    .prepare("SELECT dedupe_key FROM notification_jobs WHERE template_key = ? ORDER BY created_at")
    .all(templateKey) as Array<{ dedupe_key: string }>;
  return rows.map((r) => r.dedupe_key);
};

// ── Tests ─────────────────────────────────────────────────────────────
describe("reservation reminder dispatch", () => {
  let d1: SqliteD1Database;

  beforeEach(() => {
    d1 = createMigratedSqliteD1();
    seedCustomer(d1, CUSTOMER_ID);
    seedLineIdentity(d1, LINE_IDENTITY_ID, CUSTOMER_ID, "U0000000000000000000000000000001");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    d1.sqlite.close();
  });

  it("enqueues 1 job for a confirmed reservation within the reminder window", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    seedReservation(d1, { id: "res_1", storeId: STORE_ID });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(result).toEqual({ scanned: 1, enqueued: 1 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(1);
    // Verify dedupe_key shape
    const keys = getNotificationJobDedupeKeys(d1, "reservation_reminder");
    expect(keys[0]).toBe("reservation:res_1:template:reservation_reminder:revision:1");
  });

  it("bounds independent reminder inserts and drains successes after one reservation fails", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    for (let index = 0; index < 6; index += 1) {
      seedReservation(d1, { id: `res_parallel_${index}`, storeId: STORE_ID, version: 2 });
    }
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const prepare = d1.prepare.bind(d1);
    const batch = vi.spyOn(d1, "batch");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(d1, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.includes("INSERT OR IGNORE INTO notification_jobs")) return statement;
      return {
        bind: (...values: unknown[]) => {
          const bound = statement.bind(...values);
          return {
            run: async () => {
              const reservationId = String(values[3]);
              started.push(reservationId);
              peak = Math.max(peak, ++inFlight);
              try {
                await gate;
                if (reservationId === "res_parallel_1") throw new Error("one_reminder_write_failed");
                return await bound.run();
              } finally {
                inFlight -= 1;
              }
            }
          };
        }
      } as unknown as D1PreparedStatement;
    });

    let settled = false;
    const pending = dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS).then((result) => {
      settled = true;
      return result;
    });
    try {
      await vi.waitFor(() => expect(started).toHaveLength(4), { timeout: 1000 });
      expect(settled).toBe(false);
      expect(inFlight).toBe(4);
    } finally {
      release();
      await pending;
    }
    expect(await pending).toEqual({ scanned: 6, enqueued: 5 });
    expect(peak).toBe(4);
    expect(inFlight).toBe(0);
    expect(started).toHaveLength(6);
    expect(batch).not.toHaveBeenCalled();
    const keys = getNotificationJobDedupeKeys(d1, "reservation_reminder");
    expect(keys).toHaveLength(5);
    expect(keys).toContain("reservation:res_parallel_5:template:reservation_reminder:revision:2");
    expect(keys).not.toContain("reservation:res_parallel_1:template:reservation_reminder:revision:2");
  });

  it("does not enqueue for cancelled reservations", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    seedReservation(d1, { id: "res_cancelled", storeId: STORE_ID, status: "cancelled_by_admin" });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(result).toEqual({ scanned: 0, enqueued: 0 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(0);
  });

  it("does not enqueue when store offset is null", async () => {
    setReminderOffset(d1, STORE_ID, null);
    seedReservation(d1, { id: "res_null_offset", storeId: STORE_ID });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(result).toEqual({ scanned: 0, enqueued: 0 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(0);
  });

  it("does not enqueue when store offset is 0", async () => {
    setReminderOffset(d1, STORE_ID, 0);
    seedReservation(d1, { id: "res_zero_offset", storeId: STORE_ID });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(result).toEqual({ scanned: 0, enqueued: 0 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(0);
  });

  it("enqueues within the minimum one-minute reminder window", async () => {
    setReminderOffset(d1, STORE_ID, 1);
    seedReservation(d1, { id: "res_minimum_offset", storeId: STORE_ID });

    const result = await dispatchReservationReminders(
      d1 as unknown as D1Database,
      Date.parse(RESERVATION_START) - 30_000
    );

    expect(result).toEqual({ scanned: 1, enqueued: 1 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(1);
  });

  it("does not enqueue for past reservations", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    // start_at is in the past relative to NOW_MS
    seedReservation(d1, {
      id: "res_past",
      storeId: STORE_ID,
      startAt: "2026-06-01T09:00:00.000Z"
    });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(result).toEqual({ scanned: 0, enqueued: 0 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(0);
  });

  it("does not enqueue when reservation is too far in the future for the offset", async () => {
    setReminderOffset(d1, STORE_ID, 10); // 10-min offset, but reservation is 25 min away
    seedReservation(d1, { id: "res_too_early", storeId: STORE_ID });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    // The trigger time would be 10 min before start = 09:50 UTC, but now = 09:35 UTC
    // so datetime(start_at, '-10 minutes') = 09:50 > 09:35 = now => not eligible
    expect(result).toEqual({ scanned: 0, enqueued: 0 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(0);
  });

  it("is idempotent: invoking twice enqueues only 1 job (NOT EXISTS pre-filter)", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    seedReservation(d1, { id: "res_dedup", storeId: STORE_ID });

    const first = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);
    const second = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(first.scanned).toBe(1);
    expect(first.enqueued).toBe(1);
    // Second invocation: NOT EXISTS pre-filter excludes the already-enqueued
    // reservation, so it never reaches the scanned candidate list. INSERT OR
    // IGNORE remains as a defense-in-depth backstop against race conditions.
    expect(second.scanned).toBe(0);
    expect(second.enqueued).toBe(0);
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(1);
  });

  it("re-enqueues after version bump (reservation edited)", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    seedReservation(d1, { id: "res_version", storeId: STORE_ID, version: 1 });

    const first = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);
    expect(first.enqueued).toBe(1);

    // Simulate reservation edit: bump version
    d1.sqlite.exec("UPDATE reservations SET version = 2 WHERE id = 'res_version'");

    const second = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);
    expect(second.enqueued).toBe(1);
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(2);

    const keys = getNotificationJobDedupeKeys(d1, "reservation_reminder");
    expect(keys).toContain("reservation:res_version:template:reservation_reminder:revision:1");
    expect(keys).toContain("reservation:res_version:template:reservation_reminder:revision:2");
  });

  it("handles multi-store with different offsets correctly", async () => {
    // Store A: 30-min offset (reservation 25min away => eligible)
    setReminderOffset(d1, STORE_ID, 30);
    seedReservation(d1, { id: "res_store_a", storeId: STORE_ID });

    // Store B: 60-min offset (reservation 25min away => eligible, trigger was 35min ago)
    setReminderOffset(d1, STORE_ID_B, 60);
    seedLineIdentity(d1, "line_identity_b", CUSTOMER_ID, "U0000000000000000000000000000002");
    seedReservation(d1, {
      id: "res_store_b",
      storeId: STORE_ID_B,
      lineIdentityId: "line_identity_b"
    });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(result.scanned).toBe(2);
    expect(result.enqueued).toBe(2);
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(2);
  });

  it("does not enqueue for reservations without line_identity_id", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    seedReservation(d1, {
      id: "res_no_line",
      storeId: STORE_ID,
      lineIdentityId: null
    });

    const result = await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    expect(result).toEqual({ scanned: 0, enqueued: 0 });
    expect(countNotificationJobs(d1, "reservation_reminder")).toBe(0);
  });

  it("sets correct notification_jobs fields", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    seedReservation(d1, { id: "res_fields", storeId: STORE_ID });

    await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

    const row = d1.sqlite
      .prepare(
        `SELECT template_key, recipient_type, recipient_id, reservation_id, status
         FROM notification_jobs WHERE template_key = 'reservation_reminder' LIMIT 1`
      )
      .get() as {
      template_key: string;
      recipient_type: string;
      recipient_id: string;
      reservation_id: string;
      status: string;
    };

    expect(row.template_key).toBe("reservation_reminder");
    expect(row.recipient_type).toBe("customer");
    expect(row.recipient_id).toBe(LINE_IDENTITY_ID);
    expect(row.reservation_id).toBe("res_fields");
    expect(row.status).toBe("queued");
  });
});

// ── Spec 011: a menu change keeps the reminder of the earlier revision ──
// (research.md D7) A version raised only by succeeded menu changes does not
// get a new reminder job; any other bump still does.
const MENU_RESERVATION_ID = "res_menu";

const seedReminderJob = (
  d1: SqliteD1Database,
  opts: { reservationId: string; revision: number; status: string; lastError?: string | null }
) => {
  d1.sqlite
    .prepare(
      `INSERT INTO notification_jobs (
         id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, last_error
       ) VALUES (?, ?, 'reservation_reminder', 'customer', ?, ?, ?, ?)`
    )
    .run(
      `job_${opts.reservationId}_${opts.revision}`,
      `reservation:${opts.reservationId}:template:reservation_reminder:revision:${opts.revision}`,
      LINE_IDENTITY_ID,
      opts.reservationId,
      opts.status,
      opts.lastError ?? null
    );
};

// A succeeded menu change that raised the reservation to `appliedVersion`.
const seedMenuChange = (
  d1: SqliteD1Database,
  opts: { reservationId: string; appliedVersion: number; operationId?: string; status?: string }
) => {
  const operationId = opts.operationId ?? `op_${opts.reservationId}_${opts.appliedVersion}`;
  const succeeded = (opts.status ?? "succeeded") === "succeeded";
  d1.sqlite
    .prepare(
      `INSERT INTO reservation_menu_change_operations (
         operation_id, reservation_id, actor_id, idempotency_key, request_hash, status,
         created_at, updated_at, before_version, applied_version,
         before_snapshot_json, after_snapshot_json, effects_json
       ) VALUES (?, ?, 'actor_menu', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      operationId,
      opts.reservationId,
      `key_${operationId}`,
      "a".repeat(64),
      opts.status ?? "succeeded",
      "2026-06-01T09:00:00.000Z",
      "2026-06-01T09:00:00.000Z",
      succeeded ? opts.appliedVersion - 1 : null,
      succeeded ? opts.appliedVersion : null,
      succeeded ? '{"occupancyMinutes":60}' : null,
      succeeded ? '{"occupancyMinutes":90}' : null,
      succeeded ? '{"notification":{"kind":"none"}}' : null
    );
};

const reminderKeys = (d1: SqliteD1Database, reservationId: string): string[] =>
  (d1.sqlite
    .prepare(
      `SELECT dedupe_key FROM notification_jobs
       WHERE template_key = 'reservation_reminder' AND reservation_id = ? ORDER BY dedupe_key`
    )
    .all(reservationId) as Array<{ dedupe_key: string }>).map((row) => row.dedupe_key);

const revisionKey = (reservationId: string, revision: number) =>
  `reservation:${reservationId}:template:reservation_reminder:revision:${revision}`;

// Runs `onSelected` once, right after the dispatcher's candidate SELECT returns and before it registers anything.
const raceAfterSelect = (d1: SqliteD1Database, onSelected: () => void) => {
  let selected = false;
  const db = new Proxy(d1, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("JOIN store_settings")) return statement;
          return {
            bind: (...values: unknown[]) => {
              const bound = (statement as unknown as { bind(...v: unknown[]): D1PreparedStatement }).bind(...values);
              return {
                all: async () => {
                  const result = await bound.all();
                  if (!selected) {
                    selected = true;
                    onSelected();
                  }
                  return result;
                }
              };
            }
          };
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  return { db: db as unknown as D1Database, selected: () => selected };
};

describe("reservation reminder dispatch after a menu change", () => {
  let d1: SqliteD1Database;
  const run = () => dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS);

  beforeEach(() => {
    d1 = createMigratedSqliteD1();
    seedCustomer(d1, CUSTOMER_ID);
    seedLineIdentity(d1, LINE_IDENTITY_ID, CUSTOMER_ID, "U0000000000000000000000000000001");
    setReminderOffset(d1, STORE_ID, 30);
  });

  afterEach(() => {
    d1.sqlite.close();
  });

  it("(a) creates no job for a delivered reminder after a menu change, then creates one after a time change", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });

    expect((await run()).enqueued).toBe(0);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([revisionKey(MENU_RESERVATION_ID, 1)]);

    // A start-time change raises the version to 3 without a menu-change row.
    d1.sqlite.exec(`UPDATE reservations SET version = 3 WHERE id = '${MENU_RESERVATION_ID}'`);

    expect((await run()).enqueued).toBe(1);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 3)
    ]);
  });

  it.each(["queued", "retryable", "processing"])(
    "(b) creates no job while the earlier revision's job is %s",
    async (status) => {
      seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
      seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status });
      seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });

      expect((await run()).enqueued).toBe(0);
      expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([revisionKey(MENU_RESERVATION_ID, 1)]);
    }
  );

  it("(c) creates no job when an unsent job from a time change sits between the delivered one and the menu change", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 3 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 2, status: "queued" });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 3 });

    expect((await run()).enqueued).toBe(0);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 2)
    ]);
  });

  it.each([
    { name: "dead", status: "dead", lastError: "line-push-failed" },
    { name: "failed", status: "failed", lastError: "line-push-failed" },
    { name: "monthly soft cap", status: "succeeded", lastError: "suppressed_line_monthly_soft_cap" },
    {
      name: "non-production channel",
      status: "succeeded",
      lastError: "suppressed_non_production_line_channel"
    }
  ])("(d) creates no job when the earlier revision's job ended as $name", async ({ status, lastError }) => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status, lastError });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });

    expect((await run()).enqueued).toBe(0);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([revisionKey(MENU_RESERVATION_ID, 1)]);
  });

  it("(e) creates a job for the current revision when the earlier one was closed as superseded", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
    seedReminderJob(d1, {
      reservationId: MENU_RESERVATION_ID,
      revision: 1,
      status: "succeeded",
      lastError: "superseded_by_reservation_state"
    });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });

    expect((await run()).enqueued).toBe(1);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 2)
    ]);
  });

  it("(f) creates a job when a time change comes before the menu change", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 3 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 3 });

    expect((await run()).enqueued).toBe(1);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 3)
    ]);
  });

  it("(f) creates a job when the menu change comes before the time change", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 3 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });

    expect((await run()).enqueued).toBe(1);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 3)
    ]);
  });

  it("(f) counts two succeeded rows of the same version once, so a mixed change still creates a job", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 3 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    // Version 2 came from a time change; version 3 has two menu-change rows.
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 3, operationId: "op_menu_a" });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 3, operationId: "op_menu_b" });

    expect((await run()).enqueued).toBe(1);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 3)
    ]);
  });

  it.each(["started", "not_applied"])("does not count a %s menu-change row as an explanation", async (status) => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2, status });

    expect((await run()).enqueued).toBe(1);
  });

  it("keeps creating a job for a reservation without any menu change (FR-016, unchanged behaviour)", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });

    expect((await run()).enqueued).toBe(1);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 2)
    ]);
  });

  it("does not let another reservation's menu change explain this reservation's version bump", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
    seedReservation(d1, { id: "res_other", storeId: STORE_ID, version: 2 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    seedReminderJob(d1, { reservationId: "res_other", revision: 1, status: "succeeded" });
    seedMenuChange(d1, { reservationId: "res_other", appliedVersion: 2 });

    expect((await run()).enqueued).toBe(1);
    expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
      revisionKey(MENU_RESERVATION_ID, 1),
      revisionKey(MENU_RESERVATION_ID, 2)
    ]);
    expect(reminderKeys(d1, "res_other")).toEqual([revisionKey("res_other", 1)]);
  });

  it("reads the earlier revisions' jobs through the dedupe_key index, never by scanning notification_jobs", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 1 });
    const statements: Array<{ sql: string; values: unknown[] }> = [];
    const prepare = d1.prepare.bind(d1);
    const spy = vi.spyOn(d1, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      return {
        bind: (...values: unknown[]) => {
          statements.push({ sql, values });
          return statement.bind(...values);
        }
      } as unknown as D1PreparedStatement;
    });

    expect((await run()).enqueued).toBe(1);
    spy.mockRestore();

    // The candidate SELECT and the INSERT that checks it again.
    expect(statements.map(({ sql }) => sql.trim().split(/\s+/, 1)[0])).toEqual(["SELECT", "INSERT"]);
    for (const { sql, values } of statements) {
      const plan = (d1.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(values as Array<string | number>)) as Array<{
        detail: string;
      }>).map((row) => row.detail);
      // Reservations without a succeeded menu change are told apart by the menu-change index first.
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH menu_change USING COVERING INDEX /));
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH earlier USING INDEX \S+ \(dedupe_key>\? AND dedupe_key<\?\)$/));
      expect(plan.filter((detail) => /^SCAN (TABLE )?(notification_jobs|nj|earlier)\b/.test(detail))).toEqual([]);
    }
  });

  describe("a change that lands between selecting the reservation and registering its job", () => {
    it("registers one job for the version read at registration, not the one selected", async () => {
      seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 1 });
      const race = raceAfterSelect(d1, () => {
        d1.sqlite.exec(`UPDATE reservations SET version = 2 WHERE id = '${MENU_RESERVATION_ID}'`);
        seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });
      });

      await dispatchReservationReminders(race.db, NOW_MS);

      expect(race.selected()).toBe(true);
      expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([revisionKey(MENU_RESERVATION_ID, 2)]);
    });

    it("skips the intermediate version when a menu change follows a time change", async () => {
      // Selected at version 2 (a time change, no job yet); a menu change makes it 3 before registering.
      seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
      seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
      const race = raceAfterSelect(d1, () => {
        d1.sqlite.exec(`UPDATE reservations SET version = 3 WHERE id = '${MENU_RESERVATION_ID}'`);
        seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 3 });
      });

      await dispatchReservationReminders(race.db, NOW_MS);

      expect(race.selected()).toBe(true);
      expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([
        revisionKey(MENU_RESERVATION_ID, 1),
        revisionKey(MENU_RESERVATION_ID, 3)
      ]);
    });

    it("registers nothing when the reservation stops being eligible after it was selected", async () => {
      seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 1 });
      const race = raceAfterSelect(d1, () => {
        d1.sqlite.exec(`UPDATE reservations SET status = 'cancelled_by_admin' WHERE id = '${MENU_RESERVATION_ID}'`);
      });

      await dispatchReservationReminders(race.db, NOW_MS);

      expect(race.selected()).toBe(true);
      expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([]);
    });

    it("leaves exactly one job when two dispatchers overlap across the change", async () => {
      seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 1 });
      const race = raceAfterSelect(d1, () => {
        d1.sqlite.exec(`UPDATE reservations SET version = 2 WHERE id = '${MENU_RESERVATION_ID}'`);
        seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });
      });

      await Promise.all([
        dispatchReservationReminders(race.db, NOW_MS),
        dispatchReservationReminders(race.db, NOW_MS)
      ]);

      expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual([revisionKey(MENU_RESERVATION_ID, 2)]);
    });
  });

  describe("the free reminder of a booking made in the mini app", () => {
    const HOUR_MS = 3_600_000;
    const FREE = { push: false, free: true };
    const hoursAhead = (hours: number, ms = 0) => new Date(NOW_MS + hours * HOUR_MS + ms).toISOString();
    type Mini = { startAt?: string; key?: string | null; status?: string; lineIdentityId?: string | null; version?: number; bookedHoursBefore?: number };
    const seedMini = (id: string, opts: Mini = {}) => {
      const { startAt = hoursAhead(23), key = "mini:key-1", bookedHoursBefore = 240, ...rest } = opts;
      seedReservation(d1, { id, storeId: STORE_ID, startAt, ...rest });
      // The column's default is the real clock, which says nothing about these visits.
      d1.sqlite.prepare("UPDATE reservations SET line_service_token = ?, created_at = ? WHERE id = ?")
        .run(key, new Date(Date.parse(startAt) - bookedHoursBefore * HOUR_MS).toISOString(), id);
    };
    type Notice = { template?: string; recipient?: string; status?: string; lastError?: string | null };
    /** Made long before: only when it reached the customer counts. */
    const seedNotice = (reservationId: string, settledAt: string, notice: Notice = {}) => {
      const { template = "reservation_confirmed", recipient = "customer", status = "succeeded", lastError = null } = notice;
      d1.sqlite.prepare(`INSERT INTO notification_jobs
        (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, last_error, updated_at, available_at, created_at)
        VALUES (?, ?, ?, ?, 'someone', ?, ?, ?, ?, '2026-05-01 00:00:00', '2026-05-01 00:00:00')`)
        .run(`notice_${reservationId}`, `notice_${reservationId}`, template, recipient, reservationId, status, lastError, settledAt);
    };
    const run = (options: { push?: boolean; free?: boolean; maxCandidates?: number } = FREE, nowMs = NOW_MS) =>
      dispatchReservationReminders(d1 as unknown as D1Database, nowMs, options);
    const reminded = () => (d1.sqlite
      .prepare("SELECT reservation_id AS id FROM notification_jobs WHERE template_key = 'reservation_reminder' ORDER BY reservation_id")
      .all() as { id: string }[]).map(({ id }) => id);

    it("makes the free reminder from 24 to 22 hours before the visit, once", async () => {
      seedMini("before_24h", { startAt: hoursAhead(24, -1) });
      seedMini("at_22h", { startAt: hoursAhead(22) });
      seedMini("too_early", { startAt: hoursAhead(24) });
      seedMini("too_late", { startAt: hoursAhead(22, -1) });

      expect(await run()).toEqual({ scanned: 2, enqueued: 2 });
      expect(reminded()).toEqual(["at_22h", "before_24h"]);
      expect(d1.sqlite.prepare("SELECT dedupe_key, recipient_type, recipient_id, status, payload_json FROM notification_jobs WHERE reservation_id = 'at_22h'").get()).toEqual({
        dedupe_key: revisionKey("at_22h", 1), recipient_type: "customer", recipient_id: LINE_IDENTITY_ID, status: "queued", payload_json: FREE_REMINDER_PAYLOAD
      });
      expect(d1.sqlite.prepare("SELECT id FROM notification_jobs LIMIT 1").get()?.id)
        .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(await run()).toEqual({ scanned: 0, enqueued: 0 });
    });

    it("leaves the first places to the reminders at the store's own time", async () => {
      setReminderOffset(d1, STORE_ID, 30);
      seedMini("web", { startAt: RESERVATION_START, key: null });
      seedMini("mini");
      expect(await run({ push: true, free: true, maxCandidates: 1 })).toEqual({ scanned: 1, enqueued: 1 });
      expect(reminded()).toEqual(["web"]);
    });

    it("makes no more at a time than the cron can send, the next visit first", async () => {
      seedMini("later", { startAt: hoursAhead(23) });
      seedMini("next", { startAt: hoursAhead(22) });
      expect(await run({ ...FREE, maxCandidates: 1 })).toEqual({ scanned: 1, enqueued: 1 });
      expect(reminded()).toEqual(["next"]);
    });

    it.each<[string, Mini, number]>([
      ["a spent key", { key: "" }, 0],
      ["a booking made outside the mini app", { key: null }, 0],
      ["a booking that waits for approval", { status: "pending_approval" }, 0],
      ["a cancelled booking", { status: "cancelled_by_admin" }, 0],
      ["no linked customer", { lineIdentityId: null }, 0],
      ["a booking made 23 hours before", { bookedHoursBefore: 23 }, 0],
      ["a booking made exactly 24 hours before", { bookedHoursBefore: 24 }, 1]
    ])("needs a key, a confirmed booking, a linked customer and a day of notice: %s", async (_name, booking, jobs) => {
      seedMini("r1", booking);
      await run();
      expect(reminded()).toHaveLength(jobs);
    });

    it.each([
      ["no time for the push reminder", "UPDATE store_settings SET reservation_reminder_offset_minutes = NULL"],
      ["no settings at all", "DELETE FROM store_settings"]
    ])("does not look at the store's settings: %s", async (_name, sql) => {
      d1.sqlite.exec(sql);
      seedMini("r1");
      await run();
      expect(reminded()).toEqual(["r1"]);
    });

    it.each<[string, Notice, number, number]>([
      ["confirmed", {}, 23, 0],
      ["moved", { template: "reservation_time_changed" }, 23, 0],
      ["a confirmation that is still to come", { status: "retryable" }, 25, 0],
      ["confirmed as the window opened", {}, 24, 0],
      ["confirmed before the window opened", {}, 25, 1],
      ["a confirmation that never arrived", { status: "dead", lastError: "line-monthly-quota-exhausted" }, 23, 1],
      ["a confirmation that was held back", { lastError: "suppressed_non_production_line_channel" }, 23, 1],
      ["a notice that the booking had outgrown", { lastError: "superseded_by_reservation_state" }, 23, 1],
      ["told to the owner only", { recipient: "owner" }, 23, 1]
    ])("sends none to a customer who heard from the shop since the window opened: %s", async (_name, notice, hoursBefore, jobs) => {
      seedMini("r1");
      seedNotice("r1", hoursAhead(23 - hoursBefore), notice);
      await run();
      expect(reminded()).toHaveLength(jobs);
    });

    it.each([
      ["a new time", false, [1, 2]],
      ["a menu change", true, [1]]
    ])("follows the present rules for a changed booking: %s", async (_name, menuChange, revisions) => {
      seedMini(MENU_RESERVATION_ID, { version: 2 });
      seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
      d1.sqlite.exec("UPDATE notification_jobs SET updated_at = '2026-05-01 00:00:00'");
      if (menuChange) seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: 2 });
      await run();
      expect(reminderKeys(d1, MENU_RESERVATION_ID)).toEqual(revisions.map((revision) => revisionKey(MENU_RESERVATION_ID, revision)));
    });

    it.each([
      ["where the free one is on", { push: true, free: true }, ["web"]],
      ["only there", {}, ["keyed", "spent", "web"]]
    ])("leaves the mini app's bookings out of the push reminder %s", async (_name, options, ids) => {
      setReminderOffset(d1, STORE_ID, 30);
      seedMini("keyed", { startAt: RESERVATION_START });
      seedMini("spent", { startAt: RESERVATION_START, key: "" });
      seedMini("web", { startAt: RESERVATION_START, key: null });
      await run(options);
      expect(reminded()).toEqual(ids);
    });

    // A visit 21 hours away left its window an hour ago.
    it.each<[string, Mini, [template: string, hoursBefore: number, recipient: string, deadOf?: string] | null, number]>([
      ["never made", { startAt: hoursAhead(21) }, null, 1],
      ["no key", { startAt: hoursAhead(21), key: "" }, null, 1],
      ["an owner's mail only", { startAt: hoursAhead(21) }, ["reservation_confirmed", 23, "owner"], 1],
      ["reminded", { startAt: hoursAhead(21) }, ["reservation_reminder", 23, "customer"], 0],
      ["a reminder whose senders stopped", { startAt: hoursAhead(21) }, ["reservation_reminder", 23, "customer", "line-service-unknown"], 0],
      ["a confirmation that never arrived", { startAt: hoursAhead(21) }, ["reservation_confirmed", 23, "customer", "line-monthly-quota-exhausted"], 1],
      ["confirmed since the window opened", { startAt: hoursAhead(21) }, ["reservation_confirmed", 23, "customer"], 0],
      ["moved since the window opened", { startAt: hoursAhead(21) }, ["reservation_time_changed", 23, "customer"], 0],
      ["made 23 hours before", { startAt: hoursAhead(21), bookedHoursBefore: 23 }, null, 0],
      ["made outside the mini app", { startAt: hoursAhead(21), key: null }, null, 0],
      ["a visit that is over by now", { startAt: hoursAhead(-1), status: "completed" }, null, 1],
      ["a cancelled booking", { startAt: hoursAhead(21), status: "cancelled_by_admin" }, null, 0],
      ["a window still open", { startAt: hoursAhead(22) }, null, 0],
      ["a window closed more than a day ago", { startAt: hoursAhead(-3) }, null, 0]
    ])("counts the bookings whose window closed without a word to the customer: %s", async (_name, booking, notice, missed) => {
      seedMini("r1", booking);
      if (notice) {
        const [template, hoursBefore, recipient, deadOf] = notice;
        seedNotice("r1", new Date(Date.parse(booking.startAt!) - hoursBefore * HOUR_MS).toISOString(), { template, recipient, ...(deadOf && { status: "dead", lastError: deadOf }) });
      }
      expect(await countMissedFreeReminders(d1 as unknown as D1Database, NOW_MS)).toBe(missed);
    });
  });
});
