import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { freeReminderPayload } from "../src/line/service-message";
import { dispatchReservationReminders } from "../src/notifications/reminder-dispatcher";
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

  const freePayload = freeReminderPayload({ ENVIRONMENT: "staging" });
  const seedMini = (id: string, hours: number, key = "mini:key", bookedHoursBefore = 48) => {
    const start = NOW_MS + hours * 3_600_000;
    seedReservation(d1, { id, storeId: STORE_ID, startAt: new Date(start).toISOString() });
    d1.sqlite.prepare("UPDATE reservations SET line_service_token = ?, created_at = ? WHERE id = ?")
      .run(key, new Date(start - bookedHoursBefore * 3_600_000).toISOString(), id);
  };

  it("queues only day-ahead mini app bookings in the free window, even without store settings", async () => {
    d1.sqlite.exec("DELETE FROM store_settings");
    seedMini("early", 24);
    seedMini("late", 21.99);
    seedMini("first", 22, "mini:key", 24);
    seedMini("last", 23.99, "");
    seedMini("short", 23, "mini:key", 23);
    seedMini("spent", 23, "reminded:mini:next");
    seedMini("unlinked", 23);
    d1.sqlite.exec("UPDATE reservations SET line_identity_id = NULL WHERE id = 'unlinked'");
    seedMini("cancelled", 23);
    d1.sqlite.exec("UPDATE reservations SET status = 'cancelled_by_admin' WHERE id = 'cancelled'");
    seedReservation(d1, { id: "web", storeId: STORE_ID, startAt: new Date(NOW_MS + 23 * 3_600_000).toISOString() });
    d1.sqlite.exec("UPDATE reservations SET created_at = '2026-05-01' WHERE id = 'web'");
    const run = () => dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS, { freePayload, maxCandidates: 1 });
    expect(await run()).toEqual({ scanned: 1, enqueued: 1 });
    expect(d1.sqlite.prepare("SELECT reservation_id, payload_json FROM notification_jobs").get())
      .toEqual({ reservation_id: "first", payload_json: freePayload });
    expect(await run()).toEqual({ scanned: 1, enqueued: 1 });
    expect(await run()).toEqual({ scanned: 0, enqueued: 0 });
    expect(getNotificationJobDedupeKeys(d1, "reservation_reminder").sort()).toEqual([revisionKey("first", 1), revisionKey("last", 1)]);
  });

  const seedReply = (status: string, error: string | null, hours: number) => {
    d1.sqlite.prepare(`INSERT INTO notification_jobs
      (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, last_error, created_at)
      SELECT 'reply', 'reply', 'reservation_confirmed', 'customer', customer_id, id, ?, ?, datetime(start_at, ?)
      FROM reservations WHERE id = 'mini'`).run(status, error, `-${hours} hours`);
  };

  it.each([
    ["succeeded", null, 48, 0],
    ["succeeded", null, 48.01, 1],
    ["dead", "line-service-unknown", 30, 0],
    ["dead", "line-service-undelivered", 30, 1],
    ["queued", null, 30, 0],
    ["processing", null, 30, 0],
    ["retryable", "line-http-429", 30, 0],
    ["retryable", "line-http-429", 49, 1]
  ])("checks this booking's notice (%s, %s) created %i hours before the visit", async (status, error, hours, expected) => {
    seedMini("mini", 23, "mini:key", 72);
    seedReply(status, error, hours);
    expect(await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS, { freePayload }))
      .toEqual({ scanned: expected, enqueued: expected });
  });

  it("rechecks for notices before inserting a free reminder", async () => {
    seedMini("mini", 23);
    const race = raceAfterSelect(d1, () => seedReply("queued", null, 23));
    expect(await dispatchReservationReminders(race.db, NOW_MS, { freePayload })).toEqual({ scanned: 1, enqueued: 0 });
  });

  it.each([[null, 0], [freePayload, 1]])("only a push reminder of a moved booking counts as another notice (%s)", async (payload, expected) => {
    seedMini("mini", 23);
    seedReminderJob(d1, { reservationId: "mini", revision: 1, status: "queued" });
    d1.sqlite.prepare("UPDATE notification_jobs SET payload_json = ?, created_at = ?").run(payload, new Date(NOW_MS).toISOString());
    d1.sqlite.exec("UPDATE reservations SET version = 2 WHERE id = 'mini'");
    expect((await dispatchReservationReminders(d1 as unknown as D1Database, NOW_MS, { freePayload })).enqueued).toBe(expected);
  });

  it("uses the store's push time for every booking and shares the revision key across switches", async () => {
    setReminderOffset(d1, STORE_ID, 30);
    seedMini("mini", 0.25);
    seedMini("spent", 0.25, "");
    seedMini("tomorrow", 23);
    seedReservation(d1, { id: "web", storeId: STORE_ID });
    const db = d1 as unknown as D1Database;
    expect((await dispatchReservationReminders(db, NOW_MS)).enqueued).toBe(3);
    expect(d1.sqlite.prepare("SELECT COUNT(*) AS n FROM notification_jobs WHERE payload_json IS NULL").get()?.n).toBe(3);
    expect((await dispatchReservationReminders(db, NOW_MS, { freePayload })).enqueued).toBe(1);
    expect((await dispatchReservationReminders(db, NOW_MS + 23 * 3_600_000 - 60_000)).enqueued).toBe(0);
    expect((await dispatchReservationReminders(db, NOW_MS, { freePayload })).enqueued).toBe(0);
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
              const reservationId = String(values.at(-1));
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
          if (!sql.includes("SELECT r.id AS reservation_id")) return statement;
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

  it.each([
    { name: "only an edit", version: 2, editVersion: 2, enqueued: 0 },
    { name: "an edit after a menu change", version: 3, editVersion: 3, menuVersion: 2, enqueued: 0 },
    { name: "an edit that moved the start", version: 2, editVersion: 2, moved: true, enqueued: 1 },
    { name: "one version in both histories and a gap", version: 3, editVersion: 3, menuVersion: 3, enqueued: 1 },
    { name: "another reservation's edit", version: 2, editVersion: 2, other: true, enqueued: 1 }
  ])("checks a delivered reminder against $name", async ({ version, editVersion, menuVersion, moved, other, enqueued }) => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    if (menuVersion) seedMenuChange(d1, { reservationId: MENU_RESERVATION_ID, appliedVersion: menuVersion });
    d1.sqlite.prepare(`INSERT INTO audit_logs (id, actor_type, action, target_type, target_id, metadata_json)
      VALUES ('edit', 'staff', 'admin_reservation_edited', 'reservation', ?, ?)`)
      .run(other ? "res_other" : MENU_RESERVATION_ID, JSON.stringify({
        version: editVersion, previousStartAt: moved ? "2026-06-02T10:00:00.000Z" : RESERVATION_START,
        nextStartAt: RESERVATION_START
      }));

    expect(await run()).toEqual({ scanned: enqueued, enqueued });
  });

  it("ignores unrelated or damaged audit entries when checking an earlier reminder", async () => {
    seedReservation(d1, { id: MENU_RESERVATION_ID, storeId: STORE_ID, version: 2 });
    seedReminderJob(d1, { reservationId: MENU_RESERVATION_ID, revision: 1, status: "succeeded" });
    const audit = d1.sqlite.prepare(`INSERT INTO audit_logs (id, actor_type, action, target_type, target_id, metadata_json)
      VALUES (?, 'staff', ?, ?, ?, ?)`);
    const edit = "admin_reservation_edited";
    const metadata = (version: number) => JSON.stringify({
      version, previousStartAt: RESERVATION_START, nextStartAt: RESERVATION_START
    });
    audit.run("wrong_action", "other", "reservation", MENU_RESERVATION_ID, metadata(2));
    audit.run("wrong_target", edit, "other", MENU_RESERVATION_ID, metadata(2));
    audit.run("malformed", edit, "reservation", MENU_RESERVATION_ID, "{");
    audit.run("fraction", edit, "reservation", MENU_RESERVATION_ID, metadata(1.5));
    audit.run("old", edit, "reservation", MENU_RESERVATION_ID, metadata(1));
    audit.run("future", edit, "reservation", MENU_RESERVATION_ID, metadata(3));

    expect(await run()).toEqual({ scanned: 1, enqueued: 1 });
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
      expect(plan).toContainEqual(expect.stringMatching(/^SEARCH edit USING INDEX idx_audit_logs_target /));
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
});
