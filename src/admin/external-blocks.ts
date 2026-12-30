import { actingDevice, adminWriteGuard, adminWriteWasRevoked } from "./write-authorization";
import type { AdminUser } from "./access";
import {
  IDEMPOTENCY_TTL_MS,
  buildCreateContext,
  expiredSettingsIdempotencyStatement,
  fetchAdminActionIdempotency,
  requireOneChange,
  sha256Hex,
  startedIdempotencyStatement,
  succeededIdempotencyStatement,
} from "./settings-common";
import { ACTIVE_EXTERNAL_BLOCK_OVERLAP_SQL } from "../reservations/business-hours";
import { generateSlotTimesForRange, isBookingCatalogGuardError, minimoSlotGuard } from "../reservations/slot-times";
import { classifyReservationWriteError } from "../reservations/write-error";
import { captureBatchWriteFailure } from "../sentry-helpers";
import { isNonEmptyString, parseStartAt, toIso } from "./reservation-time-utils";

export type AdminCreateExternalBlockRequest = {
  idempotencyKey: string;
  storeId: string;
  resourceId: string;
  startAt: string;
  endAt: string;
  title?: string;
};

export type AdminCancelExternalBlockRequest = {
  idempotencyKey: string;
  reason?: string;
};

type AdminExternalBlockSuccess = {
  ok: true;
  externalBlockId: string;
  status: "active" | "cancelled";
  storeId: string;
  startAt: string;
  endAt: string;
  replayed: boolean;
};

type AdminExternalBlockFailure = {
  ok: false;
  reason:
    | "invalid_request"
    | "forbidden"
    | "not_found"
    | "invalid_transition"
    | "closure_linked"
    | "idempotency_conflict"
    | "idempotency_in_progress"
    | "store_not_found"
    | "resource_not_available"
    | "invalid_time"
    | "slot_unavailable"
    | "write_failed";
};

export type AdminExternalBlockResult = AdminExternalBlockSuccess | AdminExternalBlockFailure;

type ExternalBlockContext = {
  storeId: string;
  resourceId: string;
  resourceStoreId: string;
};

type ExternalBlockRow = {
  id: string;
  store_id: string;
  resource_id: string;
  status: "active" | "cancelled";
  start_at: string;
  end_at: string;
};

const SLOT_INTERVAL_MINUTES = 5;

const LINKED_CLOSURE = "EXISTS (SELECT 1 FROM store_closures WHERE store_closures.external_block_id = external_blocks.id)";

// Cap external block duration at 2 days. Each 5-minute slot becomes 2 D1 batch statements
// (slot_locks + slot_lock_history). D1 enforces both a statement-count ceiling AND a ~1MB
// total payload per batch — 2 days = 576 slots = 1152 per-slot statements (plus 5 fixed
// statements outside the loop: external_blocks, calendar_sync_jobs, audit_logs, idempotency_keys×2)
// ≈ 600KB payload, safely under the 1MB cap. Longer closures (weekly renovation, multi-week
// holiday) should be expressed via store_business_hours.active=0 or be split into multiple
// blocks at admin-tool level.
const MAX_EXTERNAL_BLOCK_DURATION_MS = 2 * 24 * 60 * 60 * 1000;

const fetchContext = async (
  db: D1Database,
  storeId: string,
  resourceId: string
): Promise<ExternalBlockContext | AdminExternalBlockFailure> => {
  const context = await db
    .prepare(
      `
        SELECT
          stores.id AS storeId,
          store_resources.id AS resourceId,
          store_resources.store_id AS resourceStoreId
        FROM stores
        JOIN store_resources ON store_resources.id = ?
        WHERE stores.id = ?
          AND store_resources.active = 1
        LIMIT 1
      `
    )
    .bind(resourceId, storeId)
    .first<ExternalBlockContext>();

  if (!context) {
    return {
      ok: false,
      reason: "store_not_found"
    };
  }
  if (context.resourceStoreId !== storeId) {
    return {
      ok: false,
      reason: "resource_not_available"
    };
  }
  return context;
};

const readExternalBlockResult = async (
  db: D1Database,
  externalBlockId: string,
  replayed: boolean
): Promise<AdminExternalBlockResult> => {
  const row = await db
    .prepare(
      `
        SELECT id, store_id, resource_id, status, start_at, end_at
        FROM external_blocks
        WHERE id = ?
        LIMIT 1
      `
    )
    .bind(externalBlockId)
    .first<ExternalBlockRow>();

  if (!row) {
    return {
      ok: false,
      reason: "write_failed"
    };
  }

  return {
    ok: true,
    externalBlockId: row.id,
    status: row.status,
    storeId: row.store_id,
    startAt: row.start_at,
    endAt: row.end_at,
    replayed
  };
};

const createExternalBlockRequestHash = async (
  request: AdminCreateExternalBlockRequest,
  normalizedStartAt: string,
  normalizedEndAt: string
) => {
  return sha256Hex(
    JSON.stringify({
      storeId: request.storeId,
      resourceId: request.resourceId,
      startAt: normalizedStartAt,
      endAt: normalizedEndAt,
      title: request.title?.trim() ?? null
    })
  );
};

const createCancelRequestHash = async (
  externalBlockId: string,
  request: AdminCancelExternalBlockRequest
) => {
  return sha256Hex(
    JSON.stringify({
      externalBlockId,
      reason: request.reason?.trim() ?? null
    })
  );
};

const resolveExternalBlockIdempotency = async (
  db: D1Database,
  idempotencyKey: string,
  requestHash: string,
  nowIso: string
): Promise<AdminExternalBlockResult | undefined> => {
  const idempotency = await fetchAdminActionIdempotency(db, idempotencyKey, nowIso);
  if (!idempotency) {
    return undefined;
  }
  if (idempotency.request_hash !== requestHash) {
    return {
      ok: false,
      reason: "idempotency_conflict"
    };
  }
  if (idempotency.status === "succeeded" && idempotency.target_id) {
    return readExternalBlockResult(db, idempotency.target_id, true);
  }
  return {
    ok: false,
    reason: "idempotency_in_progress"
  };
};

const mapBatchError = (error: unknown): AdminExternalBlockFailure => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("slot_locks")) {
    // Expected: a slot_locks UNIQUE collision means the slot was taken
    // concurrently — a normal booking-contention outcome, not a fault. Silent.
    return {
      ok: false,
      reason: "slot_unavailable"
    };
  }
  if (message.includes("lock_owner_missing")) {
    // Expected: the chair was switched off after it was looked up, so there was no block for the locks to belong to.
    return {
      ok: false,
      reason: "resource_not_available"
    };
  }
  // An idempotency_keys UNIQUE collision is handled by resolveExternalBlockBatchFailure (a
  // TTL-aware re-resolve), not here: a concurrent in-flight request replays
  // cached/idempotency_in_progress, while a post-TTL expired row falls through to this
  // terminal write_failed (F-6.1). See [[idempotency-ttl-invariant]]. A genuine
  // unexpected write failure reaches here — surface it to Sentry.
  captureBatchWriteFailure(error, { component: "external-blocks", op: "batch_write_failed" });
  return {
    ok: false,
    reason: "write_failed"
  };
};

const resolveExternalBlockBatchFailure = async (
  db: D1Database,
  idempotencyKey: string,
  requestHash: string,
  nowIso: string,
  error: unknown
): Promise<AdminExternalBlockResult> => {
  // Re-resolve the idempotency row with the TTL filter so a concurrent in-flight request
  // (valid TTL) still replays cached/idempotency_in_progress, while a post-TTL expired
  // "started" row, no longer in flight, falls through to mapBatchError's terminal
  // write_failed (F-6.1, matching reservations.ts). [[idempotency-ttl-invariant]]
  try {
    const concurrent = await resolveExternalBlockIdempotency(db, idempotencyKey, requestHash, nowIso);
    if (concurrent) {
      return concurrent;
    }
  } catch {
    // fall through to the structured batch-error mapping
  }
  return mapBatchError(error);
};

type BlockSnapshot = ExternalBlockRow & { source: string; title_snapshot: string | null; closes_the_day: number };

export const blockForChange = async (db: D1Database, id: string, keepsClosure = false): Promise<BlockSnapshot | AdminExternalBlockFailure> => {
  const block = await db.prepare(`
    SELECT id, store_id, resource_id, source, status, start_at, end_at, title_snapshot, ${LINKED_CLOSURE} AS closes_the_day
    FROM external_blocks WHERE id = ?
  `).bind(id).first<BlockSnapshot>();
  if (!block) return { ok: false, reason: "not_found" };
  if (block.source !== "admin_block" || block.status !== "active") return { ok: false, reason: "invalid_transition" };
  if (keepsClosure && block.closes_the_day) return { ok: false, reason: "closure_linked" };
  return block;
};

const blockPeriod = (start: string, end: string) => {
  const startAt = parseStartAt(start, SLOT_INTERVAL_MINUTES), endAt = parseStartAt(end, SLOT_INTERVAL_MINUTES);
  if (!startAt || !endAt) return;
  const slotTimes = generateSlotTimesForRange(startAt, endAt, SLOT_INTERVAL_MINUTES, { maxDurationMs: MAX_EXTERNAL_BLOCK_DURATION_MS });
  return slotTimes && { startAt, endAt, slotTimes };
};

type BlockWrite = {
  db: D1Database; admin: AdminUser; externalBlockId: string; storeId: string; resourceId: string;
  startAt: Date; endAt: Date; nowIso: string;
};

const clearExpiredBlockLocks = ({ db, storeId, resourceId, startAt, endAt, nowIso }: BlockWrite, clock: "datetime" | "julianday") => db.prepare(`
  DELETE FROM slot_locks
  WHERE store_id = ? AND resource_id = ? AND slot_at >= ? AND slot_at < ?
    AND lock_status = 'pending' AND expires_at IS NOT NULL AND ${clock}(expires_at) <= ${clock}(?)
`).bind(storeId, resourceId, toIso(startAt), toIso(endAt), nowIso);

const takeBlockLocks = (
  { db, admin, externalBlockId, storeId, resourceId, startAt, endAt, slotTimes, nowMs, nowIso }: BlockWrite & { slotTimes: string[]; nowMs: number },
  reason: "admin_external_block_created" | "admin_external_block_edited"
) => {
  const edited = reason === "admin_external_block_edited";
  const createdColumn = edited ? ", created_at" : "", createdValue = edited ? ", ?" : "", createdBindings = edited ? [nowIso] : [];
  const statements = [
    // A Minimo booking that came in over something else has no locks yet, so the ones below would not meet it.
    minimoSlotGuard({ db, storeId, resourceId, startAt: toIso(startAt), endAt: toIso(endAt) }),
    // Completed visits have given their locks back, but none can span an entire day.
    ...(startAt.getTime() < nowMs ? [db.prepare(`
      INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
      SELECT ?, store_id, resource_id, NULL, 'reservation', id, 'confirmed' FROM reservations
      WHERE store_id = ? AND resource_id = ? AND status = 'completed' AND start_at > ? AND start_at < ? AND end_at > ? LIMIT 1
    `).bind(crypto.randomUUID(), storeId, resourceId, toIso(new Date(startAt.getTime() - 24 * 60 * 60_000)), toIso(endAt), toIso(startAt))] : [])
  ];

  if (edited) {
    statements.push(db.prepare(`
      INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
      SELECT ?, ?, ?, NULL, 'external_block', ?, 'confirmed'
      WHERE EXISTS (${ACTIVE_EXTERNAL_BLOCK_OVERLAP_SQL} AND id <> ? AND source <> 'minimo')
    `).bind(crypto.randomUUID(), storeId, resourceId, externalBlockId, storeId, resourceId, toIso(endAt), toIso(startAt), externalBlockId));
  }

  for (const slotAt of slotTimes) {
    const slotLockId = crypto.randomUUID();
    statements.push(
      db.prepare(`
        INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status, expires_at${createdColumn})
        VALUES (?, ?, ?, ?, 'external_block', ?, 'confirmed', NULL${createdValue})
      `).bind(slotLockId, storeId, resourceId, slotAt, externalBlockId, ...createdBindings),
      db.prepare(`
        INSERT INTO slot_lock_history (id, slot_lock_id, store_id, resource_id, new_slot_at, new_owner_id, action, actor_type, actor_id, reason${createdColumn})
        VALUES (?, ?, ?, ?, ?, ?, 'created', 'staff', ?, ?${createdValue})
      `).bind(crypto.randomUUID(), slotLockId, storeId, resourceId, slotAt, externalBlockId, admin.id, reason, ...createdBindings)
    );
  }

  if (edited) statements.push(db.prepare(`
    INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
    SELECT ?, 'incomplete_edit', 'block_guard', 'started', ?
    WHERE (SELECT COUNT(*) FROM slot_locks WHERE owner_type = 'external_block' AND owner_id = ?) <> ?
  `).bind(crypto.randomUUID(), nowIso, externalBlockId, slotTimes.length));
  return statements;
};

const releaseBlockLocks = (db: D1Database, adminId: string, blockId: string, editAt: string | null, cancel?: { sql: string; id: string }) => {
  const where = `FROM slot_locks WHERE owner_type = 'external_block' AND owner_id = ?${cancel ? ` AND EXISTS (${cancel.sql})` : ""}`;
  const bindings = cancel ? [blockId, cancel.id, blockId] : [blockId];
  return [
    db.prepare(`
      INSERT INTO slot_lock_history (id, slot_lock_id, store_id, resource_id, old_slot_at, old_owner_id, action, actor_type, actor_id, reason${editAt ? ", created_at" : ""})
      SELECT lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(6))),
        id, store_id, resource_id, slot_at, owner_id, 'released', 'staff', ?, ?${editAt ? ", ?" : ""} ${where}
    `).bind(adminId, cancel ? "admin_external_block_cancelled" : "admin_external_block_edited", ...(editAt ? [editAt] : []), ...bindings),
    db.prepare(`DELETE ${where}`).bind(...bindings)
  ];
};

const recordBlockWrite = (
  { db, admin, externalBlockId, storeId, resourceId, startAt, endAt, nowIso, idempotencyId }: BlockWrite & { idempotencyId: string },
  before?: BlockSnapshot
) => [
  db.prepare(`
    INSERT INTO calendar_sync_jobs (id, dedupe_key, owner_type, owner_id, google_action, status, available_at${before ? ", created_at, updated_at" : ""})
    VALUES (?, ?, 'external_block', ?, 'upsert', 'queued', ?${before ? ", datetime(?), ?" : ""})
  `).bind(crypto.randomUUID(), `external_block:${externalBlockId}:google:upsert:${before ? idempotencyId : "created"}`, externalBlockId, nowIso, ...(before ? [nowIso, nowIso] : [])),
  ...(before ? [requireOneChange(db, nowIso)] : []),
  db.prepare(`
    INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json${before ? ", created_at" : ""})
    VALUES (?, 'staff', ?, ?, 'external_block', ?, ?${before ? ", ?" : ""})
  `).bind(before ? idempotencyId : crypto.randomUUID(), admin.id, before ? "admin_external_block_edited" : "admin_external_block_created", externalBlockId, JSON.stringify({
    storeId, resourceId, startAt: toIso(startAt), endAt: toIso(endAt),
    ...(before && { oldStartAt: before.start_at, oldEndAt: before.end_at }), ...actingDevice(admin)
  }), ...(before ? [nowIso] : [])),
  ...(before ? [requireOneChange(db, nowIso)] : []),
  succeededIdempotencyStatement({ db, idempotencyId, targetType: "external_block", targetId: externalBlockId, nowIso })
];

export async function createAdminExternalBlock(input: {
  db: D1Database;
  admin: AdminUser;
  request: AdminCreateExternalBlockRequest;
  /** The earliest start it takes; now, unless said otherwise. */
  earliestMs?: number;
  now?: () => number;
}): Promise<AdminExternalBlockResult> {
  if (input.admin.role === "staff") {
    return {
      ok: false,
      reason: "forbidden"
    };
  }
  const now = input.now ?? Date.now;
  if (
    !isNonEmptyString(input.request.idempotencyKey, 256) ||
    !isNonEmptyString(input.request.storeId, 64) ||
    !isNonEmptyString(input.request.resourceId, 128) ||
    !isNonEmptyString(input.request.startAt, 64) ||
    !isNonEmptyString(input.request.endAt, 64) ||
    (input.request.title !== undefined && !isNonEmptyString(input.request.title, 120))
  ) {
    return {
      ok: false,
      reason: "invalid_request"
    };
  }

  const period = blockPeriod(input.request.startAt, input.request.endAt);
  if (!period || period.startAt.getTime() < (input.earliestMs ?? now())) return { ok: false, reason: "invalid_time" };
  const { startAt, endAt } = period;

  const context = await fetchContext(input.db, input.request.storeId, input.request.resourceId);
  if ("ok" in context) {
    return context;
  }

  const requestHash = await createExternalBlockRequestHash(input.request, toIso(startAt), toIso(endAt));
  // Single clock stamps expires_at on write AND filters the TTL read (F-6.1).
  const nowMs = now();
  const nowIso = toIso(new Date(nowMs));
  const idempotencyResult = await resolveExternalBlockIdempotency(
    input.db,
    input.request.idempotencyKey,
    requestHash,
    nowIso
  );
  if (idempotencyResult) {
    return idempotencyResult;
  }

  const idempotencyId = crypto.randomUUID();
  const externalBlockId = crypto.randomUUID();
  const expiresAt = toIso(new Date(nowMs + IDEMPOTENCY_TTL_MS));
  const titleSnapshot = input.request.title?.trim() ?? "Admin block";
  const write = { db: input.db, admin: input.admin, ...context, ...period, externalBlockId, nowMs, nowIso, idempotencyId };
  const statements: D1PreparedStatement[] = [
    adminWriteGuard(input.db, input.admin),
    startedIdempotencyStatement({
      db: input.db,
      id: idempotencyId,
      key: input.request.idempotencyKey,
      requestHash,
      expiresAt,
      nowIso
    }),
    clearExpiredBlockLocks(write, "datetime"),
    input.db
      .prepare(
        `
          INSERT INTO external_blocks (
            id,
            store_id,
            resource_id,
            source,
            title_snapshot,
            start_at,
            end_at,
            status,
            created_by,
            updated_at
          )
          SELECT ?, store_id, id, 'admin_block', ?, ?, ?, 'active', ?, ?
          FROM store_resources WHERE id = ? AND store_id = ? AND active = 1
        `
      )
      .bind(
        externalBlockId,
        titleSnapshot,
        toIso(startAt),
        toIso(endAt),
        input.admin.id,
        nowIso,
        // Read again here: without the row, the locks below have no owner and nothing is written.
        context.resourceId,
        context.storeId
      ),
    ...takeBlockLocks(write, "admin_external_block_created"),
    ...recordBlockWrite(write)
  ];

  try {
    await input.db.batch(statements);
  } catch (error) {
    if (await adminWriteWasRevoked(input.db, input.admin, error)) return { ok: false, reason: "forbidden" };
    return resolveExternalBlockBatchFailure(input.db, input.request.idempotencyKey, requestHash, nowIso, error);
  }

  return readExternalBlockResult(input.db, externalBlockId, false);
}

export async function editAdminExternalBlock(input: {
  db: D1Database; admin: AdminUser; block: BlockSnapshot; key: string; nowMs: number;
  start: string; end: string; title?: string;
}): Promise<AdminExternalBlockFailure["reason"] | "stale_snapshot" | null> {
  const { db, admin, block, key, nowMs, title } = input;
  if (admin.role === "staff") return "forbidden";
  const period = blockPeriod(input.start, input.end);
  if (!period) return "invalid_time";
  const startAt = toIso(period.startAt), endAt = toIso(period.endAt);
  const moved = startAt !== block.start_at || endAt !== block.end_at;
  if (!moved && (title === undefined || title === block.title_snapshot)) return "invalid_request";
  if ("ok" in await fetchContext(db, block.store_id, block.resource_id)) return "invalid_request";

  const { nowIso, expiresAt, idempotencyId } = buildCreateContext(() => nowMs);
  const identity = { db, key, requestHash: await sha256Hex(admin.id), nowIso };
  const write = { db, admin, externalBlockId: block.id, storeId: block.store_id, resourceId: block.resource_id, ...period, nowIso, nowMs, idempotencyId };
  try {
    await db.batch([
      adminWriteGuard(db, admin),
      expiredSettingsIdempotencyStatement({ ...identity, targetType: "external_block" }),
      startedIdempotencyStatement({ ...identity, id: idempotencyId, expiresAt }),
      db.prepare(`
        UPDATE external_blocks SET start_at = ?, end_at = ?, title_snapshot = ?, updated_at = ?
        WHERE id = ? AND source = 'admin_block' AND status = 'active' AND NOT ${LINKED_CLOSURE}
          AND store_id = ? AND resource_id = ? AND start_at = ? AND end_at = ? AND title_snapshot IS ?
          AND EXISTS (SELECT 1 FROM store_resources r WHERE r.id = external_blocks.resource_id AND r.store_id = external_blocks.store_id AND r.active = 1)
      `).bind(startAt, endAt, title ?? block.title_snapshot, nowIso, block.id, block.store_id, block.resource_id, block.start_at, block.end_at, block.title_snapshot),
      requireOneChange(db, nowIso),
      ...(moved ? [...releaseBlockLocks(db, admin.id, block.id, nowIso), clearExpiredBlockLocks(write, "julianday"), ...takeBlockLocks(write, "admin_external_block_edited")] : []),
      ...recordBlockWrite(write, block),
      requireOneChange(db, nowIso)
    ]);
    return null;
  } catch (error) {
    if (await adminWriteWasRevoked(db, admin, error)) return "forbidden";
    if (isBookingCatalogGuardError(error)) return "stale_snapshot";
    if (classifyReservationWriteError(error) === "slot_unavailable") return "slot_unavailable";
    if (!await fetchAdminActionIdempotency(db, key, nowIso).catch(() => null)) {
      captureBatchWriteFailure(error, { component: "external-blocks", op: "batch_write_failed", helper: "editAdminExternalBlock" });
    }
    return "write_failed";
  }
}

export async function cancelAdminExternalBlock(input: {
  db: D1Database;
  admin: AdminUser;
  externalBlockId: string;
  request: AdminCancelExternalBlockRequest;
  /** Refuse the copy of an all-day closure: the closure goes with it (a trigger), and the day opens again. */
  keepsClosure?: boolean;
  now?: () => number;
}): Promise<AdminExternalBlockResult> {
  if (input.admin.role === "staff") {
    return {
      ok: false,
      reason: "forbidden"
    };
  }
  const now = input.now ?? Date.now;
  if (
    !isNonEmptyString(input.externalBlockId, 128) ||
    !isNonEmptyString(input.request.idempotencyKey, 256) ||
    (input.request.reason !== undefined && !isNonEmptyString(input.request.reason, 500))
  ) {
    return {
      ok: false,
      reason: "invalid_request"
    };
  }

  const requestHash = await createCancelRequestHash(input.externalBlockId, input.request);
  // Single clock stamps expires_at on write AND filters the TTL read (F-6.1).
  const nowMs = now();
  const nowIso = toIso(new Date(nowMs));
  const idempotencyResult = await resolveExternalBlockIdempotency(
    input.db,
    input.request.idempotencyKey,
    requestHash,
    nowIso
  );
  if (idempotencyResult) {
    return idempotencyResult;
  }

  const block = await blockForChange(input.db, input.externalBlockId, input.keepsClosure);
  if ("reason" in block) return block;

  const idempotencyId = crypto.randomUUID();
  const expiresAt = toIso(new Date(nowMs + IDEMPOTENCY_TTL_MS));
  const transitionMarkerGuardSql = `
    SELECT 1
    FROM idempotency_keys
    WHERE id = ?
      AND scope = 'admin_action'
      AND target_type = 'external_block_cancel_transition'
      AND target_id = ?
  `;
  const statements: D1PreparedStatement[] = [
    adminWriteGuard(input.db, input.admin),
    startedIdempotencyStatement({
      db: input.db,
      id: idempotencyId,
      key: input.request.idempotencyKey,
      requestHash,
      expiresAt,
      nowIso
    }),
    input.db
      .prepare(
        `
          UPDATE external_blocks
          SET status = 'cancelled',
              updated_at = ?
          WHERE id = ?
            AND source = 'admin_block'
            AND status = 'active'
            ${input.keepsClosure ? `AND NOT ${LINKED_CLOSURE}` : ""}
        `
      )
      .bind(nowIso, block.id),
    input.db
      .prepare(
        `
          UPDATE idempotency_keys
          SET target_type = 'external_block_cancel_transition',
              target_id = ?,
              updated_at = ?
          WHERE id = ?
            AND changes() = 1
        `
      )
      .bind(block.id, nowIso, idempotencyId),
    ...releaseBlockLocks(input.db, input.admin.id, block.id, null, { sql: transitionMarkerGuardSql, id: idempotencyId }),
    input.db
      .prepare(
        `
          INSERT OR IGNORE INTO calendar_sync_jobs (
            id,
            dedupe_key,
            owner_type,
            owner_id,
            google_action,
            status,
            available_at
          )
          SELECT ?, ?, 'external_block', ?, 'delete', 'queued', ?
          WHERE EXISTS (${transitionMarkerGuardSql})
        `
      )
      .bind(
        crypto.randomUUID(),
        `external_block:${block.id}:google:delete:cancelled`,
        block.id,
        nowIso,
        idempotencyId,
        block.id
      ),
    input.db
      .prepare(
        `
          INSERT INTO audit_logs (
            id,
            actor_type,
            actor_id,
            action,
            target_type,
            target_id,
            metadata_json
          )
          SELECT ?, 'staff', ?, 'admin_external_block_cancelled', 'external_block', ?, ?
          WHERE EXISTS (${transitionMarkerGuardSql})
        `
      )
      .bind(
        crypto.randomUUID(),
        input.admin.id,
        block.id,
        JSON.stringify({
          reason: input.request.reason?.trim() ?? null,
          storeId: block.store_id,
          resourceId: block.resource_id,
          ...actingDevice(input.admin)
        }),
        idempotencyId,
        block.id
      ),
    input.db
      .prepare(
        `
          DELETE FROM idempotency_keys
          WHERE id = ?
            AND status = 'started'
            AND NOT EXISTS (${transitionMarkerGuardSql})
        `
      )
      .bind(idempotencyId, idempotencyId, block.id),
    input.db
      .prepare(
        `
          UPDATE idempotency_keys
          SET status = 'succeeded',
              target_type = 'external_block',
              target_id = ?,
              updated_at = ?
          WHERE id = ?
            AND EXISTS (${transitionMarkerGuardSql})
        `
      )
      .bind(block.id, nowIso, idempotencyId, idempotencyId, block.id)
  ];

  try {
    await input.db.batch(statements);
  } catch (error) {
    if (await adminWriteWasRevoked(input.db, input.admin, error)) return { ok: false, reason: "forbidden" };
    return resolveExternalBlockBatchFailure(input.db, input.request.idempotencyKey, requestHash, nowIso, error);
  }

  const transitioned = await input.db
    .prepare(
      `
        SELECT 1 AS value
        FROM idempotency_keys
        WHERE id = ?
          AND status = 'succeeded'
          AND target_type = 'external_block'
          AND target_id = ?
        LIMIT 1
      `
    )
    .bind(idempotencyId, block.id)
    .first<{ value: number }>();

  if (!transitioned) {
    return {
      ok: false,
      reason: "invalid_transition"
    };
  }

  return readExternalBlockResult(input.db, block.id, false);
}
