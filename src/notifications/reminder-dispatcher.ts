/**
 * Reservation reminder auto-dispatch.
 *
 * Scans confirmed reservations whose start_at falls within the reminder window
 * and enqueues `reservation_reminder` notification_jobs. Each row is dedupe'd by
 * reservation id + template + version so:
 *
 *   1. Repeated cron ticks are idempotent (INSERT OR IGNORE on dedupe_key).
 *   2. Menu changes and app edits that keep the start reuse the reminder. Web reschedules can send another even for a resize.
 *
 * The push is gated by RESERVATION_REMINDER_DISPATCH_ENABLED and by the
 * per-store offset (reservation_reminder_offset_minutes) being non-null / > 0.
 * The free reminder of a mini app booking has a fixed window, the day before.
 */

import { LINE_SERVICE_UNKNOWN } from "../line/quota";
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
  freePayload?: string | null;
};

const DEFAULT_MAX_CANDIDATES = 500;

type ReminderCandidateRow = {
  reservation_id: string;
  store_id: string;
};

const unchangedStartVersionsSql = (reservationIdSql: string) => `
  SELECT menu_change.applied_version FROM reservation_menu_change_operations menu_change
  WHERE menu_change.reservation_id = ${reservationIdSql} AND menu_change.status = 'succeeded'
  UNION ALL
  SELECT json_extract(edit.metadata_json, '$.version') FROM audit_logs edit
  WHERE edit.target_type = 'reservation' AND edit.target_id = ${reservationIdSql}
    AND edit.action = 'admin_reservation_edited'
    AND json_valid(edit.metadata_json) AND json_type(edit.metadata_json, '$.version') = 'integer'
    AND json_extract(edit.metadata_json, '$.previousStartAt') = json_extract(edit.metadata_json, '$.nextStartAt')`;

// Count each version once across both histories so a duplicate cannot hide a reschedule.
export const reminderStartUnchangedSql = (reservationIdSql: string, revisionSql: string, versionSql: string): string => `
  (${revisionSql} < ${versionSql}
    AND (SELECT COUNT(DISTINCT applied_version) FROM (${unchangedStartVersionsSql(reservationIdSql)})
      WHERE applied_version > ${revisionSql} AND applied_version <= ${versionSql})
      = ${versionSql} - ${revisionSql})`;

// A reminder's dedupe_key is this prefix followed by the version it was made for.
const REMINDER_KEY_PREFIX_SQL = "'reservation:' || r.id || ':template:reservation_reminder:revision:'";
const EARLIER_REVISION_SQL = `CAST(substr(earlier.dedupe_key, length(${REMINDER_KEY_PREFIX_SQL}) + 1) AS INTEGER)`;

export const REMINDED_PREFIX = "reminded:";
const HOUR_MS = 3_600_000;
export const freeReminderVisits = (nowMs: number): [string, string] =>
  [new Date(nowMs + 22 * HOUR_MS).toISOString(), new Date(nowMs + 24 * HOUR_MS).toISOString()];

export const NOTICE_SENT_SQL = "j.status = 'succeeded' AND j.last_error IS NULL";
export const RESERVATION_CHANGED = "superseded_by_reservation_state";
export const FREE_REMINDER_DUE_SQL = `
    r.line_identity_id IS NOT NULL AND r.line_service_token IS NOT NULL
    AND julianday(r.created_at) <= julianday(r.start_at, '-24 hours')
    AND NOT EXISTS (
      SELECT 1 FROM notification_jobs j
      WHERE j.reservation_id = r.id AND j.recipient_type = 'customer'
        AND (j.template_key <> 'reservation_reminder' OR j.payload_json IS NULL)
        AND julianday(j.created_at) >= julianday(r.start_at, '-48 hours')
        -- After the window, a notice says that the booking was confirmed or moved too late, unless a reminder had been made.
        AND (julianday(j.created_at) <= julianday(r.start_at, '-22 hours') OR NOT EXISTS (
          SELECT 1 FROM notification_jobs made
          WHERE made.reservation_id = r.id AND made.template_key = 'reservation_reminder' AND made.payload_json IS NOT NULL
            AND made.last_error IS NOT '${RESERVATION_CHANGED}'))
        AND ((${NOTICE_SENT_SQL}) OR j.last_error = '${LINE_SERVICE_UNKNOWN}'
          OR j.status IN ('queued', 'processing', 'retryable'))
    )`;

const eligibleReservationsSql = (free: boolean) => `
  FROM reservations r
  ${free ? "" : "JOIN store_settings ss ON ss.store_id = r.store_id"}
  WHERE r.status = 'confirmed'
    AND ${free ? `r.start_at >= ? AND r.start_at < ? AND r.line_service_token NOT LIKE '${REMINDED_PREFIX}%'
      AND ${FREE_REMINDER_DUE_SQL}` : `
      r.line_identity_id IS NOT NULL AND ss.reservation_reminder_offset_minutes > 0
      AND r.start_at > ?
      AND datetime(r.start_at, '-' || ss.reservation_reminder_offset_minutes || ' minutes') <= datetime(?)`}
    AND NOT EXISTS (
      SELECT 1 FROM notification_jobs nj
      WHERE nj.dedupe_key = ${REMINDER_KEY_PREFIX_SQL} || r.version
    )
    AND NOT (
      EXISTS (${unchangedStartVersionsSql("r.id")})
      AND EXISTS (
        SELECT 1 FROM notification_jobs earlier
        WHERE earlier.dedupe_key >= ${REMINDER_KEY_PREFIX_SQL}
          -- ';' sorts immediately after ':', so the range covers every revision.
          AND earlier.dedupe_key < 'reservation:' || r.id || ':template:reservation_reminder:revision;'
          AND earlier.template_key = 'reservation_reminder'
          AND NOT (earlier.status = 'succeeded' AND earlier.last_error IS '${RESERVATION_CHANGED}')
          AND ${reminderStartUnchangedSql("r.id", EARLIER_REVISION_SQL, "r.version")}
      )
    )
`;

export async function dispatchReservationReminders(
  db: D1Database,
  nowMs: number,
  options: ReminderDispatchOptions = {}
): Promise<ReminderDispatchResult> {
  const nowIso = new Date(nowMs).toISOString();
  const { freePayload = null, maxCandidates = DEFAULT_MAX_CANDIDATES } = options;
  const eligible = eligibleReservationsSql(!!freePayload);
  const window = freePayload ? freeReminderVisits(nowMs) : [nowIso, nowIso];

  const { results: candidates } = await db
    .prepare(`SELECT r.id AS reservation_id, r.store_id AS store_id ${eligible} ORDER BY r.start_at ASC LIMIT ?`)
    .bind(...window, maxCandidates)
    .all<ReminderCandidateRow>();

  const result: ReminderDispatchResult = {
    scanned: candidates.length,
    enqueued: 0
  };

  await mapConcurrent(candidates, async (row) => {
    try {
      // Recheck eligibility and read the current version together so overlapping ticks insert the same key or nothing.
      const insertResult = await db
        .prepare(`INSERT OR IGNORE INTO notification_jobs (
            id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, payload_json
          )
          SELECT ?, ${REMINDER_KEY_PREFIX_SQL} || r.version, 'reservation_reminder', 'customer', r.line_identity_id, r.id, 'queued', ?
          ${eligible} AND r.id = ?`)
        .bind(crypto.randomUUID(), freePayload, ...window, row.reservation_id)
        .run();
      // D1 meta.changes is 1 when the row was inserted, 0 when OR IGNORE
      // triggered (dedupe_key already exists) or the reservation stopped
      // being eligible after the SELECT.
      if (insertResult.meta.changes > 0) result.enqueued += 1;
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

  if (result.enqueued > 0) {
    console.log("reservation_reminder_dispatch", {
      scanned: result.scanned,
      enqueued: result.enqueued
    });
  }

  return result;
}
