/**
 * Reservation reminder auto-dispatch.
 *
 * Scans confirmed reservations whose start_at falls within the per-store
 * reminder window (reservation_reminder_offset_minutes) and enqueues
 * `reservation_reminder` notification_jobs. Each row is dedupe'd by
 * reservation id + template + version so:
 *
 *   1. Repeated cron ticks are idempotent (INSERT OR IGNORE on dedupe_key).
 *   2. A reservation edit (version bump) re-triggers a fresh reminder, unless
 *      only succeeded menu changes raised the version (spec 011): the reminder
 *      reads the date and store, which a menu change keeps, so the earlier
 *      revision's job stays the one to send, as if the menu had not changed.
 *
 * That push reminder is gated by RESERVATION_REMINDER_DISPATCH_ENABLED and by the
 * per-store offset being non-null / > 0. The free reminder of a booking made in the
 * mini app (specs/032-line-mini-app) depends on neither and has a rule of its own, below.
 */

import { safeCaptureException } from "../sentry-helpers";
import { mapConcurrent } from "../concurrency";
import { errorText } from "../logging";

export type ReminderDispatchResult = {
  scanned: number;
  enqueued: number;
};

export type ReminderDispatchOptions = {
  /**
   * Upper bound on rows scanned + inserted per invocation. Keeps the cron
   * tick under D1/Worker time budget at 25K-reservation scale; remaining
   * candidates are picked up by subsequent ticks (every 10 min).
   */
  maxCandidates?: number;
  /** The push reminder, at each store's own time. On unless passed. */
  push?: boolean;
  /** The free reminder of the bookings made in the mini app, which then get no push reminder. Off unless passed. */
  free?: boolean;
};

const DEFAULT_MAX_CANDIDATES = 500;

type ReminderCandidateRow = {
  reservation_id: string;
  store_id: string;
};

/**
 * True when succeeded menu changes alone raised the reservation from version
 * `revisionSql` to `versionSql` (spec 011, research.md D7), so a reminder job of
 * that earlier revision is still the one to send. The sender's eligibility and
 * this dispatcher share it. DISTINCT keeps two rows of one version from hiding
 * a time change. The arguments are SQL expressions from code, never request
 * input; the fragment binds nothing, so it fits statements with fixed binds.
 */
export const raisedOnlyByMenuChangesSql = (reservationIdSql: string, revisionSql: string, versionSql: string): string => `
  (${revisionSql} < ${versionSql}
    AND (SELECT COUNT(DISTINCT menu_only.applied_version) FROM reservation_menu_change_operations menu_only
      WHERE menu_only.reservation_id = ${reservationIdSql} AND menu_only.status = 'succeeded'
        AND menu_only.applied_version > ${revisionSql} AND menu_only.applied_version <= ${versionSql})
      = ${versionSql} - ${revisionSql})`;

// A reminder's dedupe_key is this prefix followed by the version it was made for.
const REMINDER_KEY_PREFIX_SQL = "'reservation:' || r.id || ':template:reservation_reminder:revision:'";
const EARLIER_REVISION_SQL = `CAST(substr(earlier.dedupe_key, length(${REMINDER_KEY_PREFIX_SQL}) + 1) AS INTEGER)`;

/**
 * A reservation is eligible when:
 *   - status = 'confirmed'
 *   - The store has a non-null, positive reservation_reminder_offset_minutes
 *   - start_at is in the future (> nowIso)
 *   - The reminder trigger time has already passed:
 *       datetime(r.start_at, '-' || ss.reservation_reminder_offset_minutes || ' minutes') <= datetime(?)
 *   - The reservation has a line_identity_id (required to send LINE push)
 *   - No notification_jobs row already exists for this reservation+template+version
 *     (NOT EXISTS pre-filter avoids re-touching rows already enqueued by
 *     prior cron ticks; INSERT OR IGNORE is the second line of defense).
 *   - No reminder job of an earlier revision is still the one to send: one
 *     that only succeeded menu changes separate from the current version and
 *     that was not closed as superseded. A delivered, suppressed or dead job
 *     counts too, so a menu change neither repeats nor revives a reminder.
 *     Reservations without a succeeded menu change skip this through the
 *     menu-change index; the earlier jobs are read through the dedupe_key
 *     index range (';' sorts right after ':'), never a notification_jobs scan.
 *
 * `r` is the reservation and `ss` its store_settings row. The candidate SELECT
 * and the INSERT share this text, so the INSERT checks again what the SELECT saw.
 */
const PUSH_DUE_SQL = `
    r.status = 'confirmed'
    AND r.line_identity_id IS NOT NULL
    AND ss.reservation_reminder_offset_minutes IS NOT NULL
    AND ss.reservation_reminder_offset_minutes > 0
    AND r.start_at > ?
    AND datetime(r.start_at, '-' || ss.reservation_reminder_offset_minutes || ' minutes') <= datetime(?)
`;
// The free reminder shares this half, and the key with it.
const NOT_YET_REMINDED_SQL = `
    AND NOT EXISTS (
      SELECT 1 FROM notification_jobs nj
      WHERE nj.dedupe_key = ${REMINDER_KEY_PREFIX_SQL} || r.version
    )
    AND NOT (
      EXISTS (
        SELECT 1 FROM reservation_menu_change_operations menu_change
        WHERE menu_change.reservation_id = r.id AND menu_change.status = 'succeeded'
      )
      AND EXISTS (
        SELECT 1 FROM notification_jobs earlier
        WHERE earlier.dedupe_key >= ${REMINDER_KEY_PREFIX_SQL}
          AND earlier.dedupe_key < 'reservation:' || r.id || ':template:reservation_reminder:revision;'
          AND earlier.template_key = 'reservation_reminder'
          AND NOT (earlier.status = 'succeeded' AND earlier.last_error IS 'superseded_by_reservation_state')
          AND ${raisedOnlyByMenuChangesSql("r.id", EARLIER_REVISION_SQL, "r.version")}
      )
    )
`;
const ELIGIBLE_RESERVATION_SQL = PUSH_DUE_SQL + NOT_YET_REMINDED_SQL;

/**
 * Find confirmed reservations within each store's reminder window.
 *
 * SQLite datetime arithmetic handles the per-store offset comparison
 * without pulling all rows to JS. ORDER BY r.start_at ASC + LIMIT ?
 * keeps each tick bounded; remaining work drains across subsequent
 * 10-minute cron ticks.
 */
// No JOIN stores: r.store_id is NOT NULL + FK to stores(id) (0001_initial), so
// that join was a pass-through. Re-add if the FK declaration is ever dropped.
const FIND_ELIGIBLE_SQL = `
  SELECT
    r.id AS reservation_id,
    r.store_id AS store_id
  FROM reservations r
  JOIN store_settings ss ON ss.store_id = r.store_id
  WHERE ${ELIGIBLE_RESERVATION_SQL}
    AND (? = 0 OR r.line_service_token IS NULL)
  ORDER BY r.start_at ASC
  LIMIT ?
`;

/**
 * INSERT OR IGNORE ensures idempotency: if the same dedupe_key already exists
 * (from a prior cron tick or a test double-invoke), the row is silently
 * skipped. The `:revision:` segment in the dedupe_key means that if the
 * reservation is edited (version bumps), a new reminder will be enqueued.
 *
 * The key's version and the recipient come from the reservation as this
 * statement reads it, and the eligibility is checked again in the same
 * statement: a change after the SELECT (a menu change, a cancellation) yields
 * one job for the current version, or none, never a job for the version the
 * SELECT saw. Overlapping dispatchers compute the same key, so one job stays.
 */
const ENQUEUE_SQL = `
  INSERT OR IGNORE INTO notification_jobs (
    id,
    dedupe_key,
    template_key,
    recipient_type,
    recipient_id,
    reservation_id,
    status
  )
  SELECT ?, ${REMINDER_KEY_PREFIX_SQL} || r.version, 'reservation_reminder', 'customer', r.line_identity_id, r.id, 'queued'
  FROM store_settings ss
  JOIN reservations r ON r.store_id = ss.store_id
  WHERE ${ELIGIBLE_RESERVATION_SQL}
    AND r.id = ?
    AND (? = 0 OR r.line_service_token IS NULL)
`;

/** Marks the job of a free reminder: it goes out for free or not at all, whatever the settings say by then. */
export const FREE_REMINDER_PAYLOAD = '{"route":"free"}';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The visits a free reminder may announce now: 24 to 22 hours away. So it leaves on the day before, within two hours of the
 * hour of the visit, and never at night. This is the one rule of the cron that makes the job, the sender and the daily mail.
 */
const freeReminderVisits = (nowMs: number): [from: string, to: string] =>
  [new Date(nowMs + 22 * HOUR_MS).toISOString(), new Date(nowMs + DAY_MS).toISOString()];

export const isInFreeReminderWindow = (startAt: string | null, nowMs: number): boolean => {
  const [from, to] = freeReminderVisits(nowMs);
  return startAt !== null && startAt >= from && startAt < to;
};

// The bookings made in the mini app with a visit in the bound range, whose customers have not heard from the shop
// since the window opened: that notice is the reminder itself, or a confirmation or a new time that is as good as one. For
// the same reason a booking made less than a day before its visit gets no reminder.
const UNREMINDED_SQL = `
    r.line_identity_id IS NOT NULL
    AND r.line_service_token IS NOT NULL
    AND r.start_at >= ? AND r.start_at < ?
    AND datetime(r.created_at) <= datetime(r.start_at, '-24 hours')
    AND NOT EXISTS (
      SELECT 1 FROM notification_jobs heard
      WHERE heard.reservation_id = r.id AND heard.recipient_type = 'customer'
        AND heard.last_error IS NOT 'superseded_by_reservation_state'
        AND (heard.status IN ('queued', 'processing', 'retryable')
          OR (heard.last_error IS NULL OR heard.template_key = 'reservation_reminder')
            AND datetime(heard.updated_at) >= datetime(r.start_at, '-24 hours'))
    )
`;

// One statement for all of them. The id has the form of a UUID, as LINE wants a retry key to be.
const ENQUEUE_FREE_SQL = `
  INSERT OR IGNORE INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, payload_json)
  SELECT
    lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(6))),
    ${REMINDER_KEY_PREFIX_SQL} || r.version, 'reservation_reminder', 'customer', r.line_identity_id, r.id, 'queued', '${FREE_REMINDER_PAYLOAD}'
  FROM reservations r
  WHERE ${UNREMINDED_SQL}
    AND r.status = 'confirmed' AND r.line_service_token <> ''
    ${NOT_YET_REMINDED_SQL}
  ORDER BY r.start_at
  LIMIT ?
`;

/** The bookings whose window closed within the last day without a reminder: they had no key, or the cron did not run. */
export const countMissedFreeReminders = async (db: D1Database, nowMs: number): Promise<number> => {
  const [closedNow] = freeReminderVisits(nowMs);
  const [closedYesterday] = freeReminderVisits(nowMs - DAY_MS);
  // Some of these visits are over by the time of the mail.
  const row = await db.prepare(`
    SELECT COUNT(*) AS missed FROM reservations r
    WHERE ${UNREMINDED_SQL}
      AND r.status IN ('confirmed', 'completed', 'no_show')
  `).bind(closedYesterday, closedNow).first<{ missed: number }>();
  return row?.missed ?? 0;
};

export async function dispatchReservationReminders(
  db: D1Database,
  nowMs: number,
  options: ReminderDispatchOptions = {}
): Promise<ReminderDispatchResult> {
  const nowIso = new Date(nowMs).toISOString();
  const { push = true, free = false, maxCandidates = DEFAULT_MAX_CANDIDATES } = options;
  const miniAppExcluded = Number(free);

  const { results: candidates } = push
    ? await db
        .prepare(FIND_ELIGIBLE_SQL)
        .bind(nowIso, nowIso, miniAppExcluded, maxCandidates)
        .all<ReminderCandidateRow>()
    : { results: [] };

  const result: ReminderDispatchResult = {
    scanned: candidates.length,
    enqueued: 0
  };

  await mapConcurrent(candidates, async (row) => {
    try {
      const insertResult = await db
        .prepare(ENQUEUE_SQL)
        .bind(crypto.randomUUID(), nowIso, nowIso, row.reservation_id, miniAppExcluded)
        .run();
      // D1 meta.changes is 1 when the row was inserted, 0 when OR IGNORE
      // triggered (dedupe_key already exists) or the reservation stopped
      // being eligible after the SELECT.
      if (Number(insertResult.meta?.changes ?? 0) > 0) {
        result.enqueued += 1;
      }
    } catch (error) {
      // Log and continue — a single row failure should not abort the batch.
      console.error("reservation_reminder_enqueue_failed", {
        reservation_id: row.reservation_id,
        store_id: row.store_id,
        error: errorText(error)
      });
      // B1: per-row enqueue failure — no PII in contexts (line_identity_id excluded)
      safeCaptureException(error, {
        tags: { dispatcher: "reminder" },
        contexts: {
          reservation: {
            id: row.reservation_id,
            store_id: row.store_id
          }
        }
      });
    }
  });

  // After the others: a free reminder has two hours to be made in.
  if (free) {
    const made = await db.prepare(ENQUEUE_FREE_SQL).bind(...freeReminderVisits(nowMs), maxCandidates - candidates.length).run();
    const jobs = Number(made.meta?.changes ?? 0);
    result.scanned += jobs;
    result.enqueued += jobs;
  }

  if (result.enqueued > 0) {
    console.log("reservation_reminder_dispatch", {
      scanned: result.scanned,
      enqueued: result.enqueued
    });
  }

  return result;
}
