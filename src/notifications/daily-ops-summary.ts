/**
 * Daily operations summary auto-dispatch.
 *
 * Enqueues one `daily_ops_summary` owner-email job at 20:00 JST
 * (0 11 * * * UTC cron). The summary includes per-store reservation
 * counts for today and tomorrow, open conflict count, recent dead job
 * counts (24h window), and auto-complete observability: still-confirmed
 * past end (N), still confirmed past this morning's sweep cutoff (M),
 * and today's auto-complete count (K).
 *
 * Each row is dedupe'd by `daily_ops_summary:{YYYY-MM-DD}:email:owner`
 * so repeated cron fires within the same JST day are idempotent (INSERT OR
 * IGNORE on dedupe_key).
 *
 * The dispatcher is gated by DAILY_OPS_SUMMARY_DISPATCH_ENABLED.
 */

import type { WorkerBindings } from "../bindings";
import { NOTIFICATION_ACKNOWLEDGEMENT_SQL } from "../admin/sync-recovery";
import { freeNotices, freeReminderPayload } from "../line/service-message";
import { isDailyOpsSummaryDispatchEnabled } from "../runtime-config";
import { OWNER_EMAIL_RECIPIENT_ID } from "./operations-email";
import { FREE_BOOKING_SQL, freeReminderVisits, otherCustomerNoticeSql } from "./reminder-dispatcher";
import { JST_OFFSET_MS } from "../time-utils";
import {
  AUTO_COMPLETE_GRACE_MS,
  AUTO_COMPLETE_SWEEP_JST_MINUTES
} from "../reservations/auto-complete";

export type DailyOpsSummaryResult = {
  enqueued: number;
};

type StoreReservationCount = {
  store_id: string;
  store_name: string;
  count: number;
};

export type DailyOpsStats = {
  today_reservations: StoreReservationCount[];
  tomorrow_reservations: StoreReservationCount[];
  open_conflicts: number;
  dead_notification_jobs_24h: number;
  dead_calendar_sync_jobs_24h: number;
  past_end_still_confirmed: StoreReservationCount[];
  unswept_past_grace: StoreReservationCount[];
  auto_completed_today: number;
  daily_cleanup_last_run_at: string | null;
  /** Absent while no notice goes out as LINE's free service message. */
  service_messages_24h?: { sent: number; unsent: number };
  free_reminders_24h?: { sent: number; unsent: number };
};

export type DailyOpsPayload = {
  stats: DailyOpsStats;
  date_jst: string;
};

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Format a UTC ms timestamp as JST YYYY-MM-DD.
 */
const formatJstDate = (utcMs: number): string => {
  const jst = new Date(utcMs + JST_OFFSET_MS);
  const y = jst.getUTCFullYear();
  const m = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(jst.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

const collectStoreReservationCounts = async (
  db: D1Database,
  rangeStartIso: string,
  rangeEndIso: string
): Promise<StoreReservationCount[]> => {
  const { results } = await db
    .prepare(
      `
      SELECT
        r.store_id AS store_id,
        s.name AS store_name,
        COUNT(*) AS count
      FROM reservations r
      JOIN stores s ON s.id = r.store_id
      WHERE r.status IN ('pending_approval', 'confirmed')
        AND r.start_at >= ?
        AND r.start_at < ?
      GROUP BY r.store_id
      ORDER BY s.name ASC
      `
    )
    .bind(rangeStartIso, rangeEndIso)
    .all<StoreReservationCount>();
  return results;
};

const collectOpenConflicts = async (db: D1Database): Promise<number> => {
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM google_calendar_conflicts WHERE resolution_status = 'open'")
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
};

const collectDeadNotificationJobs = async (db: D1Database, sinceIso: string): Promise<number> => {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM notification_jobs
       WHERE status = 'dead' AND datetime(updated_at) >= datetime(?)
         AND NOT EXISTS (${NOTIFICATION_ACKNOWLEDGEMENT_SQL})`
    )
    .bind(sinceIso)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
};

const collectDeadCalendarSyncJobs = async (db: D1Database, sinceIso: string): Promise<number> => {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM calendar_sync_jobs
       WHERE status = 'dead' AND datetime(updated_at) >= datetime(?)`
    )
    .bind(sinceIso)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
};

/**
 * How the notices of bookings made in the mini app ended. A customer's success that counts no push went out as LINE's
 * free service message (src/line/notifications.ts); a push and a dead job did not. Left out: a notice that the booking
 * had outgrown, and what is always pushed, a notice without a template and a refusal that gives its reason.
 */
const collectServiceMessages = async (db: D1Database, templateKeys: string[], sinceIso: string): Promise<{ sent: number; unsent: number }> => {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(free), 0) AS sent, COALESCE(SUM(NOT free), 0) AS unsent FROM (
         SELECT EXISTS (
           SELECT 1 FROM notification_logs l
           WHERE l.notification_job_id = j.id AND l.status = 'succeeded' AND l.sent_count = 0
         ) AS free
         FROM notification_jobs j JOIN reservations r ON r.id = j.reservation_id
         WHERE j.recipient_type = 'customer' AND r.line_service_token IS NOT NULL
           AND (j.status IN ('succeeded', 'dead') OR
             (j.template_key = 'reservation_reminder' AND j.status = 'processing'
               AND j.email_inflight_at LIKE 'free:%' AND datetime(j.locked_until) < datetime(?, '+1 day')))
           -- Reclaiming an expired job tomorrow must not report today's miss again.
           AND CASE
             WHEN j.template_key <> 'reservation_reminder' THEN datetime(j.updated_at)
             WHEN j.email_inflight_at LIKE 'free:%' THEN datetime(substr(j.email_inflight_at, 6))
             ELSE MIN(datetime(j.updated_at), datetime(r.start_at, '-22 hours'))
           END >= datetime(?)
           AND j.last_error IS NOT 'superseded_by_reservation_state'
           AND j.template_key IN (SELECT value FROM json_each(?))
           AND (j.template_key <> 'reservation_reminder' OR j.payload_json IS NOT NULL)
           AND (j.template_key <> 'reservation_rejected' OR TRIM(COALESCE(r.rejection_reason, '')) = '')
       )`
    )
    .bind(sinceIso, sinceIso, JSON.stringify(templateKeys))
    .first<{ sent: number; unsent: number }>();
  return row ?? { sent: 0, unsent: 0 };
};

// Count a closed window once, whether the cron made no job or the sender never took it.
const countMissedFreeReminders = async (db: D1Database, nowMs: number): Promise<number> => {
  const [from] = freeReminderVisits(nowMs - MILLISECONDS_PER_DAY);
  const [to] = freeReminderVisits(nowMs);
  const row = await db.prepare(`
    SELECT COUNT(*) AS missed FROM reservations r
    WHERE r.start_at >= ? AND r.start_at < ? AND r.status IN ('confirmed', 'completed', 'no_show')
      AND r.line_identity_id IS NOT NULL AND ${FREE_BOOKING_SQL}
      AND NOT EXISTS (
        SELECT 1 FROM notification_jobs heard
        WHERE heard.template_key <> 'reservation_reminder' AND ${otherCustomerNoticeSql("julianday(r.start_at, '-22 hours')")}
      )
      AND NOT EXISTS (
        SELECT 1 FROM notification_jobs j WHERE j.reservation_id = r.id AND j.recipient_type = 'customer'
          AND j.template_key = 'reservation_reminder' AND j.status IN ('succeeded', 'dead')
          AND j.last_error IS NOT 'superseded_by_reservation_state'
          AND julianday(j.updated_at) >= julianday(r.start_at, '-24 hours')
      )
  `).bind(from, to).first<{ missed: number }>();
  return row?.missed ?? 0;
};

/**
 * Confirmed reservations whose end_at is at or before `cutoffIso`, grouped by
 * store. N and M share this shape but not the cutoff: merging them into one
 * query would hide a stopped sweep behind "still in grace" rows.
 */
const collectConfirmedEndedByStore = async (
  db: D1Database,
  cutoffIso: string
): Promise<StoreReservationCount[]> => {
  const { results } = await db
    .prepare(
      `
      SELECT
        r.store_id AS store_id,
        s.name AS store_name,
        COUNT(*) AS count
      FROM reservations r
      JOIN stores s ON s.id = r.store_id
      WHERE r.status = 'confirmed'
        AND r.end_at <= ?
      GROUP BY r.store_id
      ORDER BY s.name ASC
      `
    )
    .bind(cutoffIso)
    .all<StoreReservationCount>();
  return results;
};

const collectAutoCompletedToday = async (
  db: D1Database,
  jstDayStartIso: string
): Promise<number> => {
  // datetime() on both sides: audit_logs.created_at is DEFAULT CURRENT_TIMESTAMP
  // (space-separated). A lexical >= against an ISO bound drops those rows
  // because ' ' (0x20) < 'T' (0x54). The writer in auto-complete.ts stays
  // unchanged so a cutover day still counts mixed-format rows.
  const row = await db
    .prepare(
      // target_type は idx_audit_logs_target の先頭列。等値で絞ってから
       // datetime() で正確に判定する。created_at の素の範囲比較を前段に足しては
       // いけない (空白形式の行が境界で落ちる)。
      `SELECT COUNT(*) AS cnt FROM audit_logs
       WHERE target_type = 'reservation'
         AND action = 'system_reservation_auto_completed'
         AND datetime(created_at) >= datetime(?)`
    )
    .bind(jstDayStartIso)
    .first<{ cnt: number }>();
  return row?.cnt ?? 0;
};

const collectDailyCleanupLastRunAt = async (db: D1Database): Promise<string | null> => {
  // The completion marker, not the pre-work lock `retention_sweep_phase1`: the
  // lock is written before the sweep and only released when the sweep *rejects*,
  // so a hung sweep leaves it in place and would read as success — precisely the
  // stall this heartbeat exists to surface (src/retention-sweep.ts).
  // `runRetentionSweepPhase1` is called from exactly one place, the 01:05 JST
  // daily-cleanup cron branch (src/index.ts), so this attests that cron.
  const row = await db
    .prepare(
      `SELECT completed_at FROM google_calendar_history_maintenance_runs
       WHERE task_key = 'retention_sweep_phase1_completed'
       ORDER BY completed_at DESC
       LIMIT 1`
    )
    .first<{ completed_at: string }>();
  return row?.completed_at ?? null;
};

const collectDailyStats = async (
  db: D1Database,
  todayStartIso: string,
  tomorrowStartIso: string,
  dayAfterIso: string,
  dead24hStartIso: string,
  nowIso: string,
  sweepCutoffIso: string
): Promise<DailyOpsStats> => {
  const [
    todayRes,
    tomorrowRes,
    openConflicts,
    deadNotif,
    deadSync,
    pastEndStillConfirmed,
    unsweptPastGrace,
    autoCompletedToday,
    dailyCleanupLastRunAt
  ] = await Promise.all([
    collectStoreReservationCounts(db, todayStartIso, tomorrowStartIso),
    collectStoreReservationCounts(db, tomorrowStartIso, dayAfterIso),
    collectOpenConflicts(db),
    collectDeadNotificationJobs(db, dead24hStartIso),
    collectDeadCalendarSyncJobs(db, dead24hStartIso),
    collectConfirmedEndedByStore(db, nowIso),
    collectConfirmedEndedByStore(db, sweepCutoffIso),
    collectAutoCompletedToday(db, todayStartIso),
    collectDailyCleanupLastRunAt(db)
  ]);
  return {
    today_reservations: todayRes,
    tomorrow_reservations: tomorrowRes,
    open_conflicts: openConflicts,
    dead_notification_jobs_24h: deadNotif,
    dead_calendar_sync_jobs_24h: deadSync,
    past_end_still_confirmed: pastEndStillConfirmed,
    unswept_past_grace: unsweptPastGrace,
    auto_completed_today: autoCompletedToday,
    daily_cleanup_last_run_at: dailyCleanupLastRunAt
  };
};

export async function dispatchDailyOpsSummary(input: {
  db: D1Database;
  env: Partial<Pick<WorkerBindings, "DAILY_OPS_SUMMARY_DISPATCH_ENABLED" | "ENVIRONMENT" | "RESERVATION_REMINDER_DISPATCH_ENABLED">>;
  nowMs: number;
}): Promise<DailyOpsSummaryResult> {
  // Module-level flag-off guard (caller also checks, this is defence-in-depth)
  if (!isDailyOpsSummaryDispatchEnabled(input.env)) {
    return { enqueued: 0 };
  }
  // JST day boundaries in UTC
  const nowJst = new Date(input.nowMs + JST_OFFSET_MS);
  const todayJstStartUtcMs =
    Date.UTC(nowJst.getUTCFullYear(), nowJst.getUTCMonth(), nowJst.getUTCDate()) - JST_OFFSET_MS;
  const tomorrowJstStartUtcMs = todayJstStartUtcMs + MILLISECONDS_PER_DAY;
  const dayAfterJstStartUtcMs = tomorrowJstStartUtcMs + MILLISECONDS_PER_DAY;

  const todayStartIso = new Date(todayJstStartUtcMs).toISOString();
  const tomorrowStartIso = new Date(tomorrowJstStartUtcMs).toISOString();
  const dayAfterIso = new Date(dayAfterJstStartUtcMs).toISOString();
  const dead24hStartIso = new Date(input.nowMs - MILLISECONDS_PER_DAY).toISOString();
  const nowIso = new Date(input.nowMs).toISOString();
  // The cutoff this morning's sweep actually used. Both halves come from
  // auto-complete.ts so the monitor cannot drift away from the thing it
  // monitors. `nowMs - grace` is 20:00 JST minus grace and would flag
  // in-grace rows as unswept on a healthy night.
  const sweepCutoffIso = new Date(
    todayJstStartUtcMs + AUTO_COMPLETE_SWEEP_JST_MINUTES * 60 * 1000 - AUTO_COMPLETE_GRACE_MS
  ).toISOString();

  const stats = await collectDailyStats(
    input.db,
    todayStartIso,
    tomorrowStartIso,
    dayAfterIso,
    dead24hStartIso,
    nowIso,
    sweepCutoffIso
  );
  const notices = freeNotices(input.env.ENVIRONMENT);
  const templateKeys = notices.filter((key) => key !== "reservation_reminder");
  if (templateKeys.length > 0) {
    stats.service_messages_24h = await collectServiceMessages(input.db, templateKeys, dead24hStartIso);
  }
  if (notices.includes("reservation_reminder")) {
    const reminders = await collectServiceMessages(input.db, ["reservation_reminder"], dead24hStartIso);
    const active = freeReminderPayload(input.env);
    if (active) reminders.unsent += await countMissedFreeReminders(input.db, input.nowMs);
    if (active || reminders.sent || reminders.unsent) stats.free_reminders_24h = reminders;
  }
  const dateJst = formatJstDate(todayJstStartUtcMs);
  const payload: DailyOpsPayload = { stats, date_jst: dateJst };
  const payloadJson = JSON.stringify(payload);

  const insert = await input.db
    .prepare(
      `
      INSERT OR IGNORE INTO notification_jobs (
        id, dedupe_key, template_key, recipient_type, recipient_id,
        reservation_id, status, attempts, available_at, payload_json
      ) VALUES (?, ?, 'daily_ops_summary', 'owner', ?, NULL, 'queued', 0, ?, ?)
      `
    )
    .bind(
      crypto.randomUUID(),
      `daily_ops_summary:${dateJst}:${OWNER_EMAIL_RECIPIENT_ID}`,
      OWNER_EMAIL_RECIPIENT_ID,
      nowIso,
      payloadJson
    )
    .run();

  const enqueued = insert.meta.changes;

  if (enqueued > 0) {
    console.log("daily_ops_summary_dispatch", {
      date_jst: dateJst,
      enqueued
    });
  }

  return { enqueued };
}
