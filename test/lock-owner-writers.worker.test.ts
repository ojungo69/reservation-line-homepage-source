import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { runAdminReservationAction } from "../src/admin/reservations";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";
import { createPublicReservation, type PublicReservationRequest } from "../src/reservations/public-submit";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/016-db-consistency US3. The booking and import writers insert locks, and none of them can be driven
// by hand on staging (LINE login, Turnstile, a Google Calendar edit). Until now they ran only on the
// node:sqlite shim, so this is the first time D1 itself checks 0067's owner triggers against them.
// Approval only rewrites lock_status, which no 0067 trigger watches; it is here to show on D1 that the
// approved locks keep their owner.
const LOCK_OWNER_TRIGGERS = [
  "trg_customer_time_locks_owner_immutable",
  "trg_customer_time_locks_owner_insert",
  "trg_reservations_delete_requires_released_locks",
  "trg_slot_locks_owner_immutable",
  "trg_slot_locks_owner_insert"
];
const LINE_USER_ID = "line_user_lock_owner";
const CALENDAR_ID = "calendar-lock-owner@example.invalid";

// The fixtures use the kyoto store, menu and resource that the node tests get from seeds/dev.sql.
const devSeed = import.meta.glob<string>("../seeds/dev.sql", { eager: true, query: "?raw", import: "default" });

// File-level and unconditional: each test file gets its own storage in this pool, so no id here
// can collide with another file, and the three writer tests below share these rows on purpose.
beforeAll(async () => {
  for (const name of Object.keys(hotPathMigrations).sort()) {
    const statements = migrationStatements(hotPathMigrations[name]);
    await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
  }
  await env.DB.batch(migrationStatements(Object.values(devSeed)[0]).map((sql) => env.DB.prepare(sql)));
});

const count = async (sql: string, ...values: string[]) => {
  const row = await env.DB.prepare(sql).bind(...values).first<{ count: number }>();
  return row?.count ?? 0;
};

// One Google import run that lists a single opaque timed event on the test calendar.
const runImport = (event: { etag: string; updated: string; start: string; end: string }, nextSyncToken: string) =>
  processDueGoogleCalendarImportJobs({
    db: env.DB,
    env: {
      GOOGLE_SERVICE_ACCOUNT_EMAIL: "calendar-sync@example.iam.gserviceaccount.com",
      GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "unused",
      LINE_OPERATIONS_USER_IDS: "",
      GOOGLE_DRIFT_ALERT_LIVE: "false"
    },
    fetcher: vi.fn(async () => Response.json({
      items: [{
        id: "google_busy_event_lock_owner",
        etag: event.etag,
        status: "confirmed",
        transparency: "opaque",
        updated: event.updated,
        start: { dateTime: event.start, timeZone: "Asia/Tokyo" },
        end: { dateTime: event.end, timeZone: "Asia/Tokyo" }
      }],
      nextSyncToken
    })) as unknown as typeof fetch,
    accessTokenProvider: async () => "google_access_token",
    now: () => 1_800_000_000_000
  });

describe("lock owner triggers with the real lock writers on D1", () => {
  // Shared by the booking and approval tests: the second one approves what the first one created.
  let reservationId = "";

  it("has the five 0067 triggers on env.DB", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN (?, ?, ?, ?, ?) ORDER BY name"
    ).bind(...LOCK_OWNER_TRIGGERS).all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual(LOCK_OWNER_TRIGGERS);
  });

  it("createPublicReservation writes locks owned by the pending reservation", async () => {
    const request: PublicReservationRequest = {
      idempotencyKey: "lock_owner_writer_1",
      storeId: "kyoto",
      serviceId: "service_kyoto_default_60",
      resourceId: "resource_kyoto_calendar",
      startAt: "2026-06-01T01:00:00.000Z",
      customer: { displayName: "予約 太郎", displayNameKana: "ヨヤク タロウ", phone: "075-123-4567" },
      consents: {
        noticeVersion: "notice-terms-2026-06",
        cancellationPolicyVersion: "cancel-2026-08-31",
        privacyPolicyVersion: "privacy-2026-06",
        duplicateReservationWarningVersion: "dup-warning-2026-08-31"
      }
    };
    const result = await createPublicReservation({
      db: env.DB,
      request,
      line: { lineUserId: LINE_USER_ID, channelId: "line_channel_id" },
      now: () => Date.parse("2026-05-09T23:00:00.000Z")
    });
    if (!result.ok) throw new Error(result.reason);
    reservationId = result.reservationId;

    await expect(env.DB.prepare("SELECT status FROM reservations WHERE id = ?").bind(reservationId).first())
      .resolves.toEqual({ status: "pending_approval" });
    for (const table of ["slot_locks", "customer_time_locks"]) {
      const sql = `SELECT COUNT(*) AS count FROM ${table} WHERE owner_type = 'reservation' AND owner_id = ?`;
      // Same count as the node test: 13 five-minute slots for the 65-minute menu plus buffer.
      expect(await count(sql, reservationId)).toBe(13);
    }
  });

  it("runAdminReservationAction approve confirms the reservation and keeps the lock owner", async () => {
    expect(reservationId).not.toBe("");
    // The writer re-reads admin_users when the batch fails, so the admin must exist as a real row.
    await env.DB.prepare(`INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token, updated_at)
      VALUES ('admin_owner_1', 'owner@example.com', 'access-subject-1', 'owner', 1, 0, '2026-05-09T00:00:00.000Z')`).run();
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `https://api.line.me/v2/bot/profile/${LINE_USER_ID}`) return Response.json({ userId: LINE_USER_ID });
      return Response.json({ message: "unexpected test URL" }, { status: 404 });
    }) as unknown as typeof fetch;

    const result = await runAdminReservationAction({
      db: env.DB,
      env: { LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "line_bot_token" },
      admin: { id: "admin_owner_1", email: "owner@example.com", role: "owner", staff_member_id: null, store_id: null },
      reservationId,
      action: "approve",
      request: { idempotencyKey: "lock-owner-approve-1" },
      fetcher,
      now: () => Date.parse("2026-05-09T23:05:00.000Z")
    });
    expect(result).toMatchObject({ ok: true, status: "confirmed", reservationId });

    await expect(env.DB.prepare("SELECT status FROM reservations WHERE id = ?").bind(reservationId).first())
      .resolves.toEqual({ status: "confirmed" });
    for (const table of ["slot_locks", "customer_time_locks"]) {
      expect(await count(
        `SELECT COUNT(*) AS count FROM ${table} WHERE owner_type = 'reservation' AND owner_id = ? AND lock_status = 'confirmed'`,
        reservationId
      )).toBe(13);
      expect(await count(`SELECT COUNT(*) AS count FROM ${table} WHERE owner_id = ? AND lock_status != 'confirmed'`, reservationId)).toBe(0);
    }
  });

  it("processDueGoogleCalendarImportJobs writes slot locks owned by the new external block", async () => {
    await env.DB.batch([
      env.DB.prepare("UPDATE stores SET google_calendar_id = NULL WHERE id <> 'kyoto'"),
      env.DB.prepare("UPDATE stores SET google_calendar_id = ? WHERE id = 'kyoto'").bind(CALENDAR_ID),
      env.DB.prepare("UPDATE store_settings SET google_controlled_edit_mode = 1 WHERE store_id = 'kyoto'"),
      env.DB.prepare(`INSERT INTO calendar_auth_connections (id, store_id, provider, calendar_id, service_account_email, status)
        VALUES ('calendar_auth_lock_owner', 'kyoto', 'google', ?, 'calendar-sync@example.iam.gserviceaccount.com', 'active')`).bind(CALENDAR_ID),
      env.DB.prepare(`INSERT INTO google_calendar_channels (id, store_id, calendar_auth_connection_id, calendar_id, channel_id,
          resource_id, channel_token_hash, channel_token_hash_alg, sync_token, sync_query_version, status)
        VALUES ('google_channel_lock_owner', 'kyoto', 'calendar_auth_lock_owner', ?, 'google_channel_lock_owner_ch',
          'google_resource_lock_owner', 'token_hash', 'sha256', NULL, 1, 'active')`).bind(CALENDAR_ID),
      env.DB.prepare(`INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
        VALUES ('google_import_job_lock_owner', 'kyoto', ?, 'full_reconcile', 'queued', '2026-05-09T00:00:00.000Z', ?)`)
        .bind(CALENDAR_ID, `${CALENDAR_ID}:full_reconcile:test`)
    ]);
    const result = await runImport({
      etag: "google_busy_etag_lock_owner",
      updated: "2026-06-01T00:00:00.000Z",
      start: "2026-06-01T03:00:00.000Z",
      end: "2026-06-01T04:00:00.000Z"
    }, "sync_token_lock_owner");
    expect(result).toMatchObject({ processed: 1, succeeded: 1, failed: 0 });

    const block = await env.DB.prepare("SELECT id FROM external_blocks WHERE google_event_id = 'google_busy_event_lock_owner'")
      .first<{ id: string }>();
    expect(block).not.toBeNull();
    expect(await count(
      "SELECT COUNT(*) AS count FROM slot_locks WHERE owner_type = 'external_block' AND owner_id = ?", block!.id
    )).toBe(12);
  });

  // The nightly full reconcile takes this branch for every imported event: it updates the block, deletes its
  // locks and inserts them again in one batch, so the owner row exists for every insert. It reuses the
  // block the previous test imported, like the approval test reuses the booking.
  it("processDueGoogleCalendarImportJobs rewrites the locks of an existing block under the same owner", async () => {
    const block = await env.DB.prepare("SELECT id FROM external_blocks WHERE google_event_id = 'google_busy_event_lock_owner'")
      .first<{ id: string }>();
    expect(block).not.toBeNull();
    await env.DB.prepare(`INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key)
      VALUES ('google_import_job_lock_owner_2', 'kyoto', ?, 'full_reconcile', 'queued', '2026-05-09T00:00:00.000Z', ?)`)
      .bind(CALENDAR_ID, `${CALENDAR_ID}:full_reconcile:test-2`).run();
    const result = await runImport({
      etag: "google_busy_etag_lock_owner_2",
      updated: "2026-06-01T01:00:00.000Z",
      start: "2026-06-01T05:00:00.000Z",
      end: "2026-06-01T06:00:00.000Z"
    }, "sync_token_lock_owner_2");
    expect(result).toMatchObject({ processed: 1, succeeded: 1, failed: 0 });

    const lockedSlots = await env.DB.prepare(
      "SELECT MIN(slot_at) AS first, COUNT(*) AS count FROM slot_locks WHERE owner_type = 'external_block' AND owner_id = ?"
    ).bind(block!.id).first<{ first: string; count: number }>();
    expect(lockedSlots).toEqual({ first: "2026-06-01T05:00:00.000Z", count: 12 });
    expect(await count("SELECT COUNT(*) AS count FROM external_blocks WHERE google_event_id = 'google_busy_event_lock_owner'")).toBe(1);
  });

  // The D1 rejection tests in db-integrity-triggers.worker.test.ts use reservation owners only.
  it("refuses on D1 a slot lock whose external block does not exist", async () => {
    const error = await env.DB.prepare(`INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
      VALUES ('lock_owner_missing_block', 'kyoto', 'resource_kyoto_calendar', '2026-06-02T03:00:00.000Z', 'external_block',
        'no_such_block', 'confirmed')`).run().then(() => null, (failure: unknown) => failure);
    expect(String(error)).toMatch(/lock_owner_missing/);
    expect(await count("SELECT COUNT(*) AS count FROM slot_locks WHERE id = 'lock_owner_missing_block'")).toBe(0);
  });
});
