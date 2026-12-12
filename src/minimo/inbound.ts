import { generateSlotTimesForRange, SLOT_LOCK_INTERVAL_MINUTES } from "../reservations/slot-times";
import { classifyReservationWriteError } from "../reservations/write-error";
import type { MinimoAccount } from "./config";
import type { MinimoReservation, MinimoSchedule } from "./schedule";
import { fencedBatch, recordSyncConflict, syncConflictAudit, type StoreLease } from "./state";

export const GOOGLE_MINIMO_COPY_SQL = `source = 'google_calendar'
  AND (title_snapshot LIKE '%minimo%' OR title_snapshot LIKE '%ミニモ%')`;

type ImportedBlock = {
  id: string; resource_id: string; minimo_staff_id: string; start_at: string; end_at: string; status: string;
  locks: number; interval_locks: number;
};
export type InboundResult = { imported: number; updated: number; cancelled: number; conflicts: number };
type ImportContext = {
  db: D1Database; account: MinimoAccount; lease: StoreLease;
  mode: "preview" | "apply"; now: () => number;
};

type KeptInterval = { resourceId: string; startAt: string; endAt: string };

/** Releases the block's locks, except those inside any `kept` interval on its resource. */
function releaseBlockLocks(db: D1Database, blockId: string, kept: KeptInterval[] = []): D1PreparedStatement[] {
  const where = ["owner_type = 'external_block' AND owner_id = ?",
    ...kept.map(() => "NOT (resource_id = ? AND slot_at >= ? AND slot_at < ?)")].join(" AND ");
  const values = [blockId, ...kept.flatMap((interval) => [interval.resourceId, interval.startAt, interval.endAt])];
  return [
    db.prepare(`INSERT INTO slot_lock_history
      (id, slot_lock_id, store_id, resource_id, old_slot_at, old_owner_id, action, actor_type, actor_id, reason)
      SELECT lower(hex(randomblob(16))), id, store_id, resource_id, slot_at, owner_id,
        'released', 'system', 'minimo_sync', 'minimo_sync'
      FROM slot_locks WHERE ${where}`).bind(...values),
    db.prepare(`DELETE FROM slot_locks WHERE ${where}`).bind(...values)
  ];
}

function googleJob(db: D1Database, blockId: string, action: "upsert" | "delete", nowIso: string): D1PreparedStatement {
  const id = crypto.randomUUID();
  return db.prepare(`INSERT INTO calendar_sync_jobs
    (id, dedupe_key, owner_type, owner_id, google_action, status, available_at)
    VALUES (?, ?, 'external_block', ?, ?, 'queued', ?)`).bind(id, `minimo:${blockId}:${id}`, blockId, action, nowIso);
}

/** With skipTaken, a slot another owner holds is left out instead of failing the batch. */
function createLocks(db: D1Database, storeId: string, resourceId: string, blockId: string, slots: string[],
  skipTaken = false): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  // D1 allows 100 bound parameters per statement; fifteen rows use 75.
  for (let offset = 0; offset < slots.length; offset += 15) {
    const chunk = slots.slice(offset, offset + 15);
    const ids = chunk.map(() => crypto.randomUUID());
    statements.push(db.prepare(`INSERT ${skipTaken ? "OR IGNORE " : ""}INTO slot_locks
      (id, store_id, resource_id, slot_at, owner_id, owner_type, lock_status)
      VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, 'external_block', 'confirmed')").join(",")}`)
      .bind(...chunk.flatMap((slot, index) => [ids[index], storeId, resourceId, slot, blockId])),
    // Only the rows this statement inserted get a history entry.
    db.prepare(`INSERT INTO slot_lock_history
      (id, slot_lock_id, store_id, resource_id, new_slot_at, new_owner_id, action, actor_type, actor_id, reason)
      SELECT lower(hex(randomblob(16))), id, store_id, resource_id, slot_at, owner_id,
        'created', 'system', 'minimo_sync', 'minimo_sync'
      FROM slot_locks WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids));
  }
  return statements;
}

async function recordConflict(context: ImportContext, reason: string, id: string): Promise<"conflicts"> {
  if (context.mode === "apply") await recordSyncConflict(context.db, context.lease, reason, id, context.now());
  return "conflicts";
}

async function cancelImport(context: ImportContext, existing: ImportedBlock | null, nowIso: string): Promise<"cancelled" | null> {
  if (existing?.status !== "active") return null;
  const { db, account, lease, mode, now } = context;
  if (mode === "apply") await fencedBatch(db, lease, [
    ...releaseBlockLocks(db, existing.id),
    db.prepare("UPDATE external_blocks SET status = 'cancelled', updated_at = ? WHERE id = ? AND store_id = ? AND source = 'minimo'")
      .bind(nowIso, existing.id, account.storeId),
    googleJob(db, existing.id, "delete", nowIso)
  ], now());
  return "cancelled";
}

function blockWrite(db: D1Database, storeId: string, reservation: MinimoReservation, existing: ImportedBlock | null,
  blockId: string, resourceId: string, nowIso: string): D1PreparedStatement {
  return existing
    ? db.prepare(`UPDATE external_blocks SET resource_id = ?, minimo_staff_id = ?, start_at = ?, end_at = ?, status = 'active',
        updated_at = ? WHERE id = ? AND store_id = ? AND source = 'minimo'`)
      .bind(resourceId, reservation.staffId, reservation.startAt, reservation.endAt, nowIso, blockId, storeId)
    : db.prepare(`INSERT INTO external_blocks
        (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status,
         minimo_reservation_id, minimo_staff_id, created_by, updated_at)
        VALUES (?, ?, ?, 'minimo', 'minimo予約', ?, ?, 'active', ?, ?, 'minimo_sync', ?)`)
      .bind(blockId, storeId, resourceId, reservation.startAt, reservation.endAt, reservation.id, reservation.staffId, nowIso);
}

/**
 * A slot conflict still locks the free part of the booking's interval, so less of it stays bookable locally. An active
 * block keeps its interval and locks until the whole new one is free, and drops the locks of any earlier proposed
 * interval; a new or cancelled block takes the new interval.
 */
async function conflictImport(
  context: ImportContext, reservation: MinimoReservation, existing: ImportedBlock | null,
  resourceId: string, slots: string[], nowIso: string
): Promise<"conflicts"> {
  const { db, account, lease, now } = context;
  if (context.mode === "apply") {
    const blockId = existing?.id ?? crypto.randomUUID();
    // The audit row shares the locks' batch, so a failed write leaves neither the partial locks nor the audit.
    const audit = await syncConflictAudit(db, lease, "slot_conflict", reservation.id);
    await fencedBatch(db, lease, [
      ...(existing?.status === "active" ? releaseBlockLocks(db, blockId, [
        { resourceId: existing.resource_id, startAt: existing.start_at, endAt: existing.end_at },
        { resourceId, startAt: reservation.startAt!, endAt: reservation.endAt! }
      ]) : [blockWrite(db, account.storeId, reservation, existing, blockId, resourceId, nowIso),
        googleJob(db, blockId, "upsert", nowIso)]),
      ...createLocks(db, account.storeId, resourceId, blockId, slots, true),
      audit
    ], now());
  }
  return "conflicts";
}

async function writeImport(
  context: ImportContext, reservation: MinimoReservation, existing: ImportedBlock | null,
  resourceId: string, slots: string[], nowIso: string
): Promise<keyof InboundResult> {
  const { db, account, lease, now } = context;
  const blockId = existing?.id ?? crypto.randomUUID();
  try {
    await fencedBatch(db, lease, [
      ...(existing ? releaseBlockLocks(db, blockId) : []),
      blockWrite(db, account.storeId, reservation, existing, blockId, resourceId, nowIso),
      ...createLocks(db, account.storeId, resourceId, blockId, slots),
      googleJob(db, blockId, "upsert", nowIso)
    ], now());
  } catch (error) {
    if (classifyReservationWriteError(error) !== "slot_unavailable") throw error;
    return conflictImport(context, reservation, existing, resourceId, slots, nowIso);
  }
  return existing ? "updated" : "imported";
}

async function applyReservation(context: ImportContext, reservation: MinimoReservation): Promise<keyof InboundResult | null> {
  const { db, account, now } = context;
  // Only confirmed and cancelled rows import or release; held and unknown rows never change imports.
  if (reservation.status !== "confirmed" && reservation.status !== "cancelled") return null;
  const mapping = account.staff.find((staff) => staff.rimaUserId === reservation.staffId);
  // A cancellation releases the stored block even after its stylist has left the mapping; an import or move needs one.
  if (!mapping && reservation.status !== "cancelled") return null;
  const existing = await db.prepare(`SELECT id, resource_id, minimo_staff_id, start_at, end_at, status,
      (SELECT COUNT(*) FROM slot_locks WHERE owner_type = 'external_block' AND owner_id = external_blocks.id) AS locks,
      (SELECT COUNT(*) FROM slot_locks WHERE owner_type = 'external_block' AND owner_id = external_blocks.id
        AND resource_id = external_blocks.resource_id AND slot_at >= external_blocks.start_at AND slot_at < external_blocks.end_at) AS interval_locks
    FROM external_blocks WHERE store_id = ? AND source = 'minimo' AND minimo_reservation_id = ?`)
    .bind(account.storeId, reservation.id).first<ImportedBlock>();
  // A booking Minimo moved to another mapped stylist (confirmed by detail in the poller) moves its block with it in one
  // fenced batch. The same stylist on another resource is a configuration remap that needs review, but only for an
  // active block that has not ended: the remap review accepts a mapping over cancelled and ended ones, so they follow it.
  if (mapping && existing?.status === "active" && Date.parse(existing.end_at) > now() && existing.minimo_staff_id === reservation.staffId
    && existing.resource_id !== mapping.resourceId) {
    return recordConflict(context, "mapping_changed", reservation.id);
  }
  const nowIso = new Date(now()).toISOString();
  if (reservation.status === "cancelled") return cancelImport(context, existing, nowIso);
  if (!mapping) return null;
  return applyConfirmedReservation(context, reservation, existing, mapping.resourceId, nowIso);
}

async function applyConfirmedReservation(
  context: ImportContext, reservation: MinimoReservation, existing: ImportedBlock | null, resourceId: string, nowIso: string
): Promise<keyof InboundResult | null> {
  const { db, account, mode, now } = context;
  const slots = reservation.startAt && reservation.endAt ? generateSlotTimesForRange(
    new Date(reservation.startAt), new Date(reservation.endAt), SLOT_LOCK_INTERVAL_MINUTES,
    { maxDurationMs: 720 * 60_000 }
  ) : undefined;
  if (!slots?.length) throw new Error("minimo_invalid_reservation");
  // Unchanged only while the block holds exactly this interval's locks for this stylist; a partial set left by a
  // conflict, or a stylist move at the same time, tries again.
  if (existing?.status === "active" && existing.start_at === reservation.startAt && existing.end_at === reservation.endAt
    && existing.minimo_staff_id === reservation.staffId && existing.resource_id === resourceId
    && existing.locks === slots.length && existing.interval_locks === slots.length) return null;
  // A time that has already ended cannot conflict with availability, so an active block follows the booking there in one
  // fenced batch that releases its locks and takes none. The poller never newly imports an ended booking.
  if (existing?.status === "active" && Date.parse(reservation.endAt!) <= now()) {
    return mode === "preview" ? "updated" : writeImport(context, reservation, existing, resourceId, [], nowIso);
  }
  if (existing?.status !== "active" && await coveredByManualCopy(context, reservation, resourceId, slots.length)) {
    return null;
  }
  const conflict = await db.prepare(`SELECT id FROM slot_locks
    WHERE store_id = ? AND resource_id = ? AND slot_at >= ? AND slot_at < ?
      AND NOT (owner_type = 'external_block' AND owner_id = ?) LIMIT 1`)
    .bind(account.storeId, resourceId, reservation.startAt, reservation.endAt, existing?.id ?? "")
    .first<{ id: string }>();
  if (conflict) return conflictImport(context, reservation, existing, resourceId, slots, nowIso);
  if (mode === "preview") return existing ? "updated" : "imported";
  return writeImport(context, reservation, existing, resourceId, slots, nowIso);
}


// A manual copy may stand in only while that one owner holds the entire interval.
async function coveredByManualCopy(
  { db, account, mode, lease, now }: ImportContext, reservation: MinimoReservation, resourceId: string, slotCount: number
): Promise<boolean> {
  const scope = [account.storeId, resourceId, reservation.startAt, reservation.endAt];
  const mirror = await db.prepare(`SELECT 1 FROM (
      SELECT id, 'reservation' AS kind FROM reservations
      WHERE store_id = ? AND resource_id = ? AND start_at <= ? AND end_at >= ?
        AND status = 'confirmed' AND reservation_origin = 'minimo'
      UNION ALL
      SELECT id, 'external_block' AS kind FROM external_blocks
      WHERE store_id = ? AND resource_id = ? AND start_at <= ? AND end_at >= ?
        AND status = 'active' AND ${GOOGLE_MINIMO_COPY_SQL}
    ) AS manual
    WHERE (SELECT COUNT(*) FROM slot_locks WHERE store_id = ? AND resource_id = ?
      AND slot_at >= ? AND slot_at < ? AND owner_type = manual.kind AND owner_id = manual.id) = ?
    LIMIT 1`).bind(...scope, ...scope, ...scope, slotCount).first();
  if (!mirror) return false;
  if (mode === "apply") await recordSyncConflict(db, lease, "mirror_covered", reservation.id, now());
  return true;
}

export async function applyInboundDay(
  db: D1Database, account: MinimoAccount, schedule: MinimoSchedule,
  lease: StoreLease, mode: "preview" | "apply", now: () => number
): Promise<InboundResult> {
  const result: InboundResult = { imported: 0, updated: 0, cancelled: 0, conflicts: 0 };
  const context = { db, account, lease, mode, now };
  for (const entry of schedule.entries) {
    for (const reservation of entry.reservations) {
      const action = await applyReservation(context, reservation);
      if (action) result[action] += 1;
    }
  }
  return result;
}
