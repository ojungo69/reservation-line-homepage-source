import type { MinimoAccount } from "./config";
import type { MinimoReservation } from "./schedule";
import { fencedBatch, type StoreLease } from "./state";

// An older Worker recorded the deletion conflict and queued a restore without this flag.
// A full Google sweep can change conflict to deleted without resolving the Minimo booking.
const oldDeletion = `g.status IN ('conflict','deleted')
  AND json_extract(g.google_safe_snapshot_json,'$.status')='cancelled'
  AND EXISTS (SELECT 1 FROM google_calendar_conflicts c
    WHERE c.calendar_id=g.calendar_id AND c.google_event_id=g.google_event_id
      AND c.external_block_id=g.external_block_id AND c.store_id=g.store_id
      AND c.conflict_type='external_block_event_deleted')`;
const flagged = `json_extract(g.google_safe_snapshot_json,'$.pending_minimo_restore')=1`;
export const pendingMinimoRestoreSql = `CASE WHEN json_valid(g.google_safe_snapshot_json) THEN
  ${flagged} OR (json_extract(g.google_safe_snapshot_json,'$.minimo_restore_checked') IS NULL AND ${oldDeletion}) END`;

// Capture the current deletion before reading Minimo. Keep checking bookings with a
// deletion history even after a restore: a stale catalogue can outlive that write.
export const retainedBookingSql = `SELECT minimo_reservation_id AS id, minimo_staff_id AS staffId,
    status, start_at AS startAt, google_event_id IS NOT NULL AS linked,
    (SELECT g.id FROM google_calendar_events g JOIN stores s ON s.id=g.store_id
      WHERE g.external_block_id=external_blocks.id AND g.source_type='external_block'
        AND g.store_id=external_blocks.store_id AND g.calendar_id=s.google_calendar_id
        AND g.google_event_id IS NOT external_blocks.google_event_id
        AND CASE WHEN json_valid(g.google_safe_snapshot_json) THEN ${flagged} OR (${oldDeletion}) END
      ORDER BY CASE WHEN json_valid(g.google_safe_snapshot_json) THEN ${flagged} END DESC,
        g.last_imported_at DESC, g.id LIMIT 1) AS deletion
    FROM external_blocks WHERE store_id=? AND source='minimo'`;

const retireDeletion = `UPDATE google_calendar_events AS g SET status='deleted',
  google_safe_snapshot_json=json_set(json_remove(google_safe_snapshot_json,'$.pending_minimo_restore'),
    '$.minimo_restore_checked',1)
  WHERE source_type='external_block' AND (${pendingMinimoRestoreSql})`;

export function cancelRestore(db: D1Database, blockId: string, storeId: string) {
  return db.prepare(`${retireDeletion} AND external_block_id=? AND store_id=?`).bind(blockId, storeId);
}

// A move may already have queued a write. Check the current owner and consume only
// the observed hold and earlier legacy records, never a deletion that raced this read.
export async function restoreConfirmed(
  context: { db: D1Database; account: MinimoAccount; lease: StoreLease; now: () => number },
  deletion: string, reservation: MinimoReservation
) {
  const { db, account, lease } = context;
  const resource = account.staff.find(s => s.rimaUserId === reservation.staffId);
  const now = context.now();
  if (!resource || !reservation.endAt || Date.parse(reservation.endAt) <= now) return;
  const id = crypto.randomUUID();
  await fencedBatch(db, lease, [
    db.prepare(`${retireDeletion} AND g.store_id=?
      AND (g.id=? OR json_extract(g.google_safe_snapshot_json,'$.pending_minimo_restore') IS NULL)
      AND EXISTS (
        SELECT 1 FROM external_blocks b JOIN stores s ON s.id=b.store_id
        JOIN google_calendar_events observed ON observed.external_block_id=b.id
        WHERE observed.id=? AND observed.calendar_id=g.calendar_id AND observed.store_id=b.store_id
          AND b.id=g.external_block_id AND b.store_id=g.store_id AND s.google_calendar_id=g.calendar_id
          AND b.source='minimo' AND b.status='active' AND b.minimo_reservation_id=?
          AND b.minimo_staff_id=? AND b.resource_id=? AND b.start_at=? AND b.end_at=?
          AND b.google_event_id IS NULL
      )`).bind(account.storeId, deletion, deletion, reservation.id, reservation.staffId,
        resource.resourceId, reservation.startAt, reservation.endAt),
    db.prepare(`INSERT INTO calendar_sync_jobs
      (id,dedupe_key,owner_type,owner_id,google_action,status,available_at)
      SELECT ?, ?, 'external_block', g.external_block_id, 'upsert','queued', ?
        FROM google_calendar_events g WHERE changes()>0 AND g.id=?
        AND NOT EXISTS (SELECT 1 FROM calendar_sync_jobs j WHERE j.owner_type='external_block'
          AND j.owner_id=g.external_block_id AND j.google_action='upsert'
          AND j.status IN ('queued','processing','retryable'))`)
      .bind(id, `minimo:restore:${id}`, new Date(now).toISOString(), deletion)
  ], now);
}
