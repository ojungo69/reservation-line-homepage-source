import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { processDueLineNotificationJobs } from "../src/line/notifications";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Spec 011, research.md D7: the sender keeps a reminder job of an earlier
// revision alive when only succeeded menu changes raised the version. A
// customer job is checked by the SQL fragment, an owner job by its JS twin;
// both must answer the same.
const RESERVATION_START = "2026-06-01T10:00:00.000Z";
const NOW_MS = Date.parse("2026-06-01T09:35:00.000Z");
const AVAILABLE_AT = "2026-06-01T09:30:00.000Z";

const STORE_ID = "kyoto";
const CUSTOMER_ID = "customer_menu_reminder_1";
const LINE_IDENTITY_ID = "line_identity_menu_reminder_1";
const CUSTOMER_LINE_USER_ID = "U0000000000000000000000000000041";
const OWNER_LINE_USER_ID = "U0000000000000000000000000000042";

type Recipient = "customer" | "owner";
const RECIPIENTS: Recipient[] = ["customer", "owner"];

const seedBase = (d1: SqliteD1Database) => {
  d1.sqlite.exec(
    `INSERT INTO customers (id, display_name, display_name_kana, phone_hash, block_status)
     VALUES ('${CUSTOMER_ID}', 'Test Menu Reminder', 'テストメニューリマインダー', 'hash_menu_reminder_1', 'active');
     INSERT INTO line_identities (id, customer_id, provider, channel_id, line_user_id)
     VALUES ('${LINE_IDENTITY_ID}', '${CUSTOMER_ID}', 'line', 'ch_menu_reminder', '${CUSTOMER_LINE_USER_ID}')`
  );
};

const seedReservation = (d1: SqliteD1Database, id: string, version: number) => {
  const endAt = new Date(Date.parse(RESERVATION_START) + 60 * 60 * 1000).toISOString();
  d1.sqlite.exec(
    `INSERT INTO reservations (
       id, store_id, service_id, customer_id, resource_id, line_identity_id,
       source, status, start_at, end_at, duration_minutes, idempotency_key, version
     ) VALUES (
       '${id}', '${STORE_ID}', 'service_${STORE_ID}_default_60', '${CUSTOMER_ID}',
       'resource_${STORE_ID}_calendar', '${LINE_IDENTITY_ID}',
       'web_line', 'confirmed', '${RESERVATION_START}', '${endAt}', 60,
       'idem_menu_reminder_${id}', ${version}
     )`
  );
};

const seedReminderJob = (
  d1: SqliteD1Database,
  opts: { reservationId: string; revision: number; recipient: Recipient; status: "queued" | "retryable" }
) => {
  d1.sqlite
    .prepare(
      `INSERT INTO notification_jobs (
         id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, attempts, available_at
       ) VALUES (?, ?, 'reservation_reminder', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      `job_${opts.reservationId}`,
      `reservation:${opts.reservationId}:template:reservation_reminder:revision:${opts.revision}`,
      opts.recipient,
      opts.recipient === "customer" ? LINE_IDENTITY_ID : OWNER_LINE_USER_ID,
      opts.reservationId,
      opts.status,
      opts.status === "retryable" ? 1 : 0,
      AVAILABLE_AT
    );
};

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
      "b".repeat(64),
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

const readJob = (d1: SqliteD1Database, reservationId: string) =>
  d1.sqlite
    .prepare("SELECT status, last_error FROM notification_jobs WHERE reservation_id = ?")
    .get(reservationId) as { status: string; last_error: string | null };

const send = (d1: SqliteD1Database, fetcher: typeof fetch) =>
  processDueLineNotificationJobs({
    db: d1 as unknown as D1Database,
    env: { RESERVATION_REMINDER_DISPATCH_ENABLED: "true", LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "test_token_menu_reminder" },
    fetcher,
    now: () => NOW_MS
  });

const okFetch = () =>
  vi.fn(async () => Response.json({ sentMessages: [{ id: "line_msg_menu_reminder_1" }] })) as unknown as typeof fetch;

describe("reminder sender after a menu change", () => {
  let d1: SqliteD1Database;
  const RESERVATION_ID = "res_menu_sender";

  beforeEach(() => {
    d1 = createMigratedSqliteD1();
    seedBase(d1);
  });

  afterEach(() => {
    d1.sqlite.close();
  });

  describe.each(RECIPIENTS)("%s reminder across edits", (recipient) => {
    it.each([
      { previousStartAt: RESERVATION_START, sends: 1 },
      { previousStartAt: "2026-06-02T10:00:00.000Z", sends: 0 }
    ])("checks an edit from $previousStartAt followed by a menu change", async ({ previousStartAt, sends }) => {
      seedReservation(d1, RESERVATION_ID, 3);
      seedReminderJob(d1, { reservationId: RESERVATION_ID, revision: 1, recipient, status: "queued" });
      d1.sqlite.prepare(`INSERT INTO audit_logs (id, actor_type, action, target_type, target_id, metadata_json)
        VALUES ('edit', 'staff', 'admin_reservation_edited', 'reservation', ?, ?)`)
        .run(RESERVATION_ID, JSON.stringify({ version: 2, previousStartAt, nextStartAt: RESERVATION_START }));
      seedMenuChange(d1, { reservationId: RESERVATION_ID, appliedVersion: 3 });
      const fetcher = okFetch();

      await send(d1, fetcher);

      expect(fetcher).toHaveBeenCalledTimes(sends);
      expect(readJob(d1, RESERVATION_ID)).toEqual({
        status: "succeeded", last_error: sends ? null : "superseded_by_reservation_state"
      });
    });
  });

  it.each(RECIPIENTS)("sends a queued %s job of the earlier revision after a menu change, without closing it", async (recipient) => {
    seedReservation(d1, RESERVATION_ID, 2);
    seedReminderJob(d1, { reservationId: RESERVATION_ID, revision: 1, recipient, status: "queued" });
    seedMenuChange(d1, { reservationId: RESERVATION_ID, appliedVersion: 2 });
    const fetcher = okFetch();

    const result = await send(d1, fetcher);

    expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [, init] = vi.mocked(fetcher).mock.calls[0] ?? [];
    const body = (await new Response(init?.body).json()) as { to: string };
    expect(body.to).toBe(recipient === "customer" ? CUSTOMER_LINE_USER_ID : OWNER_LINE_USER_ID);
    expect(readJob(d1, RESERVATION_ID)).toEqual({ status: "succeeded", last_error: null });
  });

  it.each(RECIPIENTS)(
    "closes a retryable %s job as delivered when LINE answers 409, and sends no second message",
    async (recipient) => {
      seedReservation(d1, RESERVATION_ID, 2);
      seedReminderJob(d1, { reservationId: RESERVATION_ID, revision: 1, recipient, status: "retryable" });
      seedMenuChange(d1, { reservationId: RESERVATION_ID, appliedVersion: 2 });
      const fetcher = vi.fn(
        async () => new Response(null, { status: 409, headers: { "x-line-accepted-request-id": "req-prior-accept" } })
      ) as unknown as typeof fetch;

      const result = await send(d1, fetcher);

      expect(result).toEqual({ processed: 1, succeeded: 1, failed: 0 });
      // One request, carrying the job's own retry key, so LINE can recognise the first attempt.
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [, init] = vi.mocked(fetcher).mock.calls[0] ?? [];
      expect(new Headers(init?.headers).get("X-Line-Retry-Key")).toBe(`job_${RESERVATION_ID}`);
      expect(readJob(d1, RESERVATION_ID)).toEqual({ status: "succeeded", last_error: null });
      expect(
        d1.sqlite
          .prepare("SELECT provider_message_id FROM notification_logs WHERE notification_job_id = ?")
          .get(`job_${RESERVATION_ID}`)
      ).toEqual({ provider_message_id: "accepted:req-prior-accept" });
    }
  );

  // Each case: job revision r, the reservation's current version, the menu-change rows, and whether the
  // job may still be sent. The SQL fragment (customer) and its JS twin (owner) must agree on every row.
  const cases: Array<{
    name: string;
    revision: number;
    version: number;
    rows: Array<{ appliedVersion: number; operationId?: string; status?: string }>;
    other?: boolean;
    sends: boolean;
  }> = [
    { name: "the version is the job's revision", revision: 2, version: 2, rows: [], sends: true },
    { name: "one menu change raised the version", revision: 1, version: 2, rows: [{ appliedVersion: 2 }], sends: true },
    {
      name: "two menu changes in a row raised the version",
      revision: 1,
      version: 3,
      rows: [{ appliedVersion: 2 }, { appliedVersion: 3 }],
      sends: true
    },
    { name: "no menu change explains the new version", revision: 1, version: 2, rows: [], sends: false },
    {
      name: "a time change came before the menu change",
      revision: 1,
      version: 3,
      rows: [{ appliedVersion: 3 }],
      sends: false
    },
    {
      name: "a time change came after the menu change",
      revision: 1,
      version: 3,
      rows: [{ appliedVersion: 2 }],
      sends: false
    },
    {
      name: "two rows share a version and a time change is mixed in",
      revision: 1,
      version: 3,
      rows: [
        { appliedVersion: 3, operationId: "op_dup_a" },
        { appliedVersion: 3, operationId: "op_dup_b" }
      ],
      sends: false
    },
    {
      name: "the only row is not succeeded",
      revision: 1,
      version: 2,
      rows: [{ appliedVersion: 2, status: "started" }],
      sends: false
    },
    {
      name: "the menu change belongs to another reservation",
      revision: 1,
      version: 2,
      rows: [],
      other: true,
      sends: false
    }
  ];

  describe.each(RECIPIENTS)("%s job", (recipient) => {
    it.each(cases)("$name", async ({ revision, version, rows, other, sends }) => {
      seedReservation(d1, RESERVATION_ID, version);
      seedReminderJob(d1, { reservationId: RESERVATION_ID, revision, recipient, status: "queued" });
      for (const row of rows) seedMenuChange(d1, { reservationId: RESERVATION_ID, ...row });
      if (other) {
        seedReservation(d1, "res_menu_other", 2);
        seedMenuChange(d1, { reservationId: "res_menu_other", appliedVersion: 2 });
      }
      const fetcher = okFetch();

      await send(d1, fetcher);

      expect(fetcher).toHaveBeenCalledTimes(sends ? 1 : 0);
      expect(readJob(d1, RESERVATION_ID)).toEqual(
        sends
          ? { status: "succeeded", last_error: null }
          : { status: "succeeded", last_error: "superseded_by_reservation_state" }
      );
    });
  });
});
