import type { AdminUser } from "./access";
import { calendarJobKey, changeWriteAuthorization, fetchAuthorizedRescheduleReservation } from "./reservation-reschedule";
import { addMinutes, isNonEmptyString, toIso } from "./reservation-time-utils";
import { sha256Hex } from "./settings-common";
import { adminWriteGuard } from "./write-authorization";
import { errorText } from "../logging";
import {
  RESERVATION_INTERVAL_MINUTES,
  resolveTotalTreatmentDuration,
  SLOT_LOCK_INTERVAL_MINUTES
} from "../reservations/slot-times";
import { buildLockRewriteStatements } from "../reservations/transitions";
import { isObject } from "../routes/shared";
import { captureBatchWriteFailure } from "../sentry-helpers";

export const MENU_CHANGE_CONTRACT = "reservation-menu-change-v1";

export type MenuChangePreviewRequest = {
  contractVersion: typeof MENU_CHANGE_CONTRACT;
  expectedVersion: number;
  serviceIds: string[];
};

export type MenuChangeCommitRequest = MenuChangePreviewRequest & {
  idempotencyKey: string;
  previewFingerprint: string;
};

type ParseFailure = { ok: false; reason: "invalid_request" | "unsupported_contract" };

// Anchored: `$` without the m flag does not match before a trailing newline.
const MENU_IDEMPOTENCY_KEY = /^menu-v1:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:[0-9a-f]{64}$/;
const PREVIEW_FINGERPRINT = /^[0-9a-f]{64}$/;
const INVALID = { ok: false, reason: "invalid_request" } as const;

// Shape first, contract version last, as the reschedule reader does. Pure: no DB or env.
export function parseMenuChangePreviewRequest(
  body: unknown
): { ok: true; request: MenuChangePreviewRequest } | ParseFailure {
  if (!isObject(body) || Object.keys(body).length !== 3) return INVALID;
  const { contractVersion, expectedVersion, serviceIds } = body;
  if (
    typeof contractVersion !== "string" ||
    typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
    !Array.isArray(serviceIds) || serviceIds.length < 1 || serviceIds.length > 12 ||
    !serviceIds.every((id) => typeof id === "string" && id.length >= 1 && id.length <= 128) ||
    new Set(serviceIds).size !== serviceIds.length
  ) return INVALID;
  if (contractVersion !== MENU_CHANGE_CONTRACT) return { ok: false, reason: "unsupported_contract" };
  return { ok: true, request: { contractVersion, expectedVersion, serviceIds: serviceIds as string[] } };
}

export function parseMenuChangeCommitRequest(
  body: unknown
): { ok: true; request: MenuChangeCommitRequest } | ParseFailure {
  if (!isObject(body) || Object.keys(body).length !== 5) return INVALID;
  const { idempotencyKey, previewFingerprint, ...preview } = body;
  if (
    typeof idempotencyKey !== "string" || !MENU_IDEMPOTENCY_KEY.test(idempotencyKey) ||
    typeof previewFingerprint !== "string" || !PREVIEW_FINGERPRINT.test(previewFingerprint)
  ) return INVALID;
  const parsed = parseMenuChangePreviewRequest(preview);
  if (!parsed.ok) return parsed;
  return { ok: true, request: { ...parsed.request, idempotencyKey, previewFingerprint } };
}

// `?mode=check` asks for a read-only check; any other value is rejected.
export function parseMenuChangeMode(
  mode: string | undefined
): { ok: true; check: boolean } | { ok: false; reason: "invalid_request" } {
  if (mode === undefined) return { ok: true, check: false };
  return mode === "check" ? { ok: true, check: true } : INVALID;
}

type ReservationRow = Extract<Awaited<ReturnType<typeof fetchAuthorizedRescheduleReservation>>, { ok: true }>["reservation"];
type ServiceRow = { id: string; store_id: string; name: string; duration_minutes: number; active: number };
type Menu = { serviceId: string; name: string; durationMinutes: number };

type MenuChangeSnapshot = {
  services: Menu[];
  treatmentMinutes: number;
  occupancyMinutes: number;
  startAt: string;
  endAt: string;
};

const NOT_NOTIFIED = { kind: "none", reason: "menu_change_not_notified" } as const;

type MenuChangeEffects = {
  notification: typeof NOT_NOTIFIED;
  calendar: { kind: "enqueue_upsert"; jobId: string; status?: string };
  locks: { kind: "unchanged" | "rewritten" };
};

// Check-in keeps status confirmed and sets checked_in_at; the menu change answers it as checked_in.
const answeredStatus = (reservation: ReservationRow) =>
  reservation.status === "confirmed" && reservation.checked_in_at ? "checked_in" as const : reservation.status;

type MenuChangeProposal = {
  ok: true;
  contractVersion: typeof MENU_CHANGE_CONTRACT;
  reservationId: string;
  version: number;
  status: ReturnType<typeof answeredStatus>;
  before: MenuChangeSnapshot;
  after: MenuChangeSnapshot;
  lockPlan: "unchanged" | "rewrite";
  notificationPlan: typeof NOT_NOTIFIED;
  calendarPlan: "enqueue_upsert";
  previewFingerprint: string;
};

type MenuChangePreviewResult = MenuChangeProposal | {
  ok: false;
  reason: "invalid_request" | "forbidden" | "not_found" | "feature_disabled" | "invalid_transition"
    | "service_not_available" | "no_change";
} | {
  ok: false;
  reason: "version_conflict";
  version: number;
  status: ReturnType<typeof answeredStatus>;
};

// The saved menu list in display order. A reservation made before the list existed has only service_id,
// shown with today's name and length (data-model §3).
const readMenus = async (db: D1Database, reservationId: string): Promise<Menu[]> => {
  const saved = await db.prepare(`
    SELECT service_id AS serviceId, name_snapshot AS name, duration_minutes AS durationMinutes
    FROM reservation_services WHERE reservation_id = ? ORDER BY display_order
  `).bind(reservationId).all<Menu>();
  if (saved.results.length > 0) return saved.results;
  const legacy = await db.prepare(`
    SELECT services.id AS serviceId, services.name, services.duration_minutes AS durationMinutes
    FROM reservations JOIN services ON services.id = reservations.service_id
    WHERE reservations.id = ?
  `).bind(reservationId).first<Menu>();
  return legacy ? [legacy] : [];
};

// Preview and commit run the same checks in the same order: version, status, menus, length, change.
async function validateMenuChange(
  db: D1Database, admin: AdminUser, reservation: ReservationRow, request: MenuChangePreviewRequest
): Promise<MenuChangePreviewResult> {
  const { expectedVersion, serviceIds } = request;
  const status = answeredStatus(reservation);
  if (reservation.version !== expectedVersion) {
    return { ok: false, reason: "version_conflict", version: reservation.version, status };
  }
  if (reservation.status !== "pending_approval" && reservation.status !== "confirmed") {
    return { ok: false, reason: "invalid_transition" };
  }

  const placeholders = serviceIds.map(() => "?").join(", ");
  const [current, rows] = await Promise.all([
    readMenus(db, reservation.id),
    db.prepare(`SELECT id, store_id, name, duration_minutes, active FROM services WHERE id IN (${placeholders})`)
      .bind(...serviceIds).all<ServiceRow>(),
  ]);
  const byId = new Map(rows.results.map((row) => [row.id, row]));
  // A menu the reservation already has may stay even if it was turned off since (research D5).
  const attached = new Set(current.map((menu) => menu.serviceId));
  const chosen = serviceIds.map((id) => byId.get(id));
  if (!chosen.every((service): service is ServiceRow =>
    service?.store_id === reservation.store_id &&
    service.duration_minutes > 0 &&
    service.duration_minutes % SLOT_LOCK_INTERVAL_MINUTES === 0 &&
    (service.active === 1 || attached.has(service.id)))) {
    return { ok: false, reason: "service_not_available" };
  }

  const total = resolveTotalTreatmentDuration(chosen);
  if (!total.ok) return { ok: false, reason: "invalid_request" };
  if (current.length === serviceIds.length && current.every((menu, index) => menu.serviceId === serviceIds[index])) {
    return { ok: false, reason: "no_change" };
  }

  // durationMinutes already holds the 5-minute cleanup once (research D4).
  const occupancyMinutes = total.durationMinutes;
  const lockPlan = occupancyMinutes === reservation.duration_minutes ? "unchanged" : "rewrite";
  const startAt = new Date(reservation.start_at);
  const before: MenuChangeSnapshot = {
    services: current,
    treatmentMinutes: Math.max(0, reservation.duration_minutes - RESERVATION_INTERVAL_MINUTES),
    occupancyMinutes: reservation.duration_minutes,
    startAt: toIso(startAt),
    endAt: toIso(new Date(reservation.end_at)),
  };
  const after: MenuChangeSnapshot = {
    services: chosen.map((service) => ({ serviceId: service.id, name: service.name, durationMinutes: service.duration_minutes })),
    treatmentMinutes: occupancyMinutes - RESERVATION_INTERVAL_MINUTES,
    occupancyMinutes,
    startAt: before.startAt,
    // The same length leaves end_at as stored.
    endAt: lockPlan === "unchanged" ? before.endAt : toIso(addMinutes(startAt, occupancyMinutes)),
  };
  const notificationPlan = NOT_NOTIFIED;
  const calendarPlan = "enqueue_upsert";
  // Names are for display; the active flag is in so a menu turned off after the preview makes it stale (FR-009).
  const previewFingerprint = await sha256Hex(JSON.stringify({
    contractVersion: MENU_CHANGE_CONTRACT,
    reservationId: reservation.id,
    actorId: admin.id,
    expectedVersion,
    before: { ...before, services: before.services.map((menu) => [menu.serviceId, menu.durationMinutes]) },
    after: { ...after, services: chosen.map((service) => [service.id, service.duration_minutes, service.active]) },
    lockPlan,
    notificationPlan,
    calendarPlan,
  }));
  return {
    ok: true,
    contractVersion: MENU_CHANGE_CONTRACT,
    reservationId: reservation.id,
    version: reservation.version,
    status,
    before,
    after,
    lockPlan,
    notificationPlan,
    calendarPlan,
    previewFingerprint,
  };
}

export async function previewAdminReservationMenuChange(input: {
  db: D1Database;
  admin: AdminUser;
  reservationId: string;
  request: MenuChangePreviewRequest;
  featureEnabled: boolean;
}): Promise<MenuChangePreviewResult> {
  if (!isNonEmptyString(input.reservationId, 128)) return { ok: false, reason: "invalid_request" };
  const target = await fetchAuthorizedRescheduleReservation(input.db, input.admin, input.reservationId, true);
  if (!target.ok) return target;
  if (!input.featureEnabled) return { ok: false, reason: "feature_disabled" };
  return validateMenuChange(input.db, input.admin, target.reservation, input.request);
}

type MenuChangeOperation = {
  operation_id: string;
  reservation_id: string;
  request_hash: string;
} & ({ status: "started" | "not_applied" } | {
  status: "succeeded";
  before_version: number;
  applied_version: number;
  before_snapshot_json: string;
  after_snapshot_json: string;
  effects_json: string;
});

type MenuChangeCommitResult = Exclude<MenuChangePreviewResult, { ok: true }> | {
  ok: false;
  reason: "preview_stale" | "write_failed";
} | {
  ok: true;
  contractVersion: typeof MENU_CHANGE_CONTRACT;
  replayed: boolean;
  operationId: string;
  change: { beforeVersion: number; appliedVersion: number; before: MenuChangeSnapshot; after: MenuChangeSnapshot };
  reservation: {
    id: string; version: number; status: ReturnType<typeof answeredStatus>; storeId: string; resourceId: string;
    startAt: string; endAt: string; occupancyMinutes: number; serviceIds: string[];
  };
  effects: MenuChangeEffects;
};

type MenuChangeCommitInput = {
  db: D1Database;
  admin: AdminUser;
  reservationId: string;
  request: MenuChangeCommitRequest;
  featureEnabled: boolean;
};
type MenuChangeCommit = MenuChangeCommitInput & { requestHash: string };

const readCommitTarget = ({ db, admin, reservationId }: MenuChangeCommit) =>
  fetchAuthorizedRescheduleReservation(db, admin, reservationId, true);

const readOperation = ({ db, admin, request }: MenuChangeCommit) => db.prepare(`
  SELECT operation_id, reservation_id, request_hash, status, before_version, applied_version,
         before_snapshot_json, after_snapshot_json, effects_json
  FROM reservation_menu_change_operations WHERE actor_id = ? AND idempotency_key = ?
`).bind(admin.id, request.idempotencyKey).first<MenuChangeOperation>();

const startedOperationCondition = (input: MenuChangeCommit, operationId: string) => ({
  sql: `operation_id = ? AND reservation_id = ? AND actor_id = ?
    AND idempotency_key = ? AND request_hash = ? AND status = 'started'`,
  bindings: [operationId, input.reservationId, input.admin.id, input.request.idempotencyKey, input.requestHash],
});

// The claim re-checks the current actor and the reservation's store (research D15).
const claimOperation = (input: MenuChangeCommit, reservation: ReservationRow, operationId: string) => {
  const authorization = changeWriteAuthorization(input.admin, reservation);
  const nowIso = toIso(new Date());
  return input.db.prepare(`
    INSERT INTO reservation_menu_change_operations (
      operation_id, reservation_id, actor_id, idempotency_key, request_hash, status, created_at, updated_at
    ) SELECT ?, ?, ?, ?, ?, 'started', ?, ? WHERE ${authorization.sql}
    ON CONFLICT (actor_id, idempotency_key) DO NOTHING
  `).bind(operationId, reservation.id, input.admin.id, input.request.idempotencyKey, input.requestHash, nowIso, nowIso,
    ...authorization.bindings).run();
};

const readMenuChangeSuccess = async (
  input: MenuChangeCommit, operation: Extract<MenuChangeOperation, { status: "succeeded" }>
): Promise<MenuChangeCommitResult> => {
  const target = await readCommitTarget(input);
  if (!target.ok) return target;
  const { reservation } = target;
  const menus = await readMenus(input.db, reservation.id);
  return {
    ok: true,
    contractVersion: MENU_CHANGE_CONTRACT,
    replayed: false,
    operationId: operation.operation_id,
    change: {
      beforeVersion: operation.before_version,
      appliedVersion: operation.applied_version,
      before: JSON.parse(operation.before_snapshot_json) as MenuChangeSnapshot,
      after: JSON.parse(operation.after_snapshot_json) as MenuChangeSnapshot,
    },
    reservation: {
      id: reservation.id,
      version: reservation.version,
      status: answeredStatus(reservation),
      storeId: reservation.store_id,
      resourceId: reservation.resource_id,
      startAt: reservation.start_at,
      endAt: reservation.end_at,
      occupancyMinutes: reservation.duration_minutes,
      serviceIds: menus.map((menu) => menu.serviceId),
    },
    effects: JSON.parse(operation.effects_json) as MenuChangeEffects,
  };
};

const buildMenuChangeStatements = (
  input: MenuChangeCommit, reservation: ReservationRow, proposal: MenuChangeProposal, operationId: string
) => {
  const { db, admin, request } = input;
  const { before, after } = proposal;
  const rewrite = proposal.lockPlan === "rewrite";
  const confirmed = reservation.status === "confirmed";
  const nextVersion = request.expectedVersion + 1;
  const nowIso = toIso(new Date());
  // A batch-local value lets the later statements tell our UPDATE from a concurrent writer at the same version.
  const updatedBy = `reservation-menu-change:${operationId}`;
  const started = startedOperationCondition(input, operationId);
  const updated = `EXISTS (SELECT 1 FROM reservations WHERE id = ? AND version = ? AND updated_by = ?)`;
  const updatedBindings = [reservation.id, nextVersion, updatedBy];
  const marked = `EXISTS (SELECT 1 FROM audit_logs WHERE id = ? AND target_type = 'reservation' AND target_id = ?)`;
  const markedBindings = [operationId, reservation.id];
  // Every statement after the mark writes only if our UPDATE landed (research D16).
  const applied = { sql: `${updated} AND ${marked}`, bindings: [...updatedBindings, ...markedBindings] };
  const menuCount = `(SELECT COUNT(*) FROM reservation_services WHERE reservation_id = ?) = ?`;
  const menuCountBindings = [reservation.id, after.services.length];
  const effects: MenuChangeEffects = {
    notification: NOT_NOTIFIED,
    calendar: { kind: "enqueue_upsert", jobId: crypto.randomUUID() },
    locks: { kind: rewrite ? "rewritten" : "unchanged" },
  };

  // The length columns stay out of SET when the length holds: the closure trigger fires on the column, not the value.
  const updateReservation = db.prepare(`
    UPDATE reservations
    SET service_id = ?, ${rewrite ? "duration_minutes = ?, end_at = ?," : ""}
        google_sync_state = 'pending', version = version + 1, updated_by = ?, updated_at = ?
    WHERE id = ? AND store_id = ? AND status = ? AND version = ? AND resource_id = ? AND customer_id = ?
      AND line_identity_id IS ? AND pending_expires_at IS ?
      AND EXISTS (SELECT 1 FROM reservation_menu_change_operations WHERE ${started.sql})
  `).bind(after.services[0].serviceId, ...(rewrite ? [after.occupancyMinutes, after.endAt] : []), updatedBy, nowIso,
    reservation.id, reservation.store_id, reservation.status, request.expectedVersion, reservation.resource_id,
    reservation.customer_id, reservation.line_identity_id, reservation.pending_expires_at, ...started.bindings);

  const mark = db.prepare(`
    INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json)
    SELECT ?, 'staff', ?, 'admin_reservation_menu_changed', 'reservation', ?, ?
    WHERE changes() = 1 AND ${updated}
  `).bind(operationId, admin.id, reservation.id, JSON.stringify({
    previousServices: before.services,
    nextServices: after.services,
    previousDurationMinutes: before.occupancyMinutes,
    nextDurationMinutes: after.occupancyMinutes,
    previousEndAt: before.endAt,
    nextEndAt: after.endAt,
  }), ...updatedBindings);

  const locks = rewrite ? buildLockRewriteStatements({
    db,
    reservationId: reservation.id,
    customerId: reservation.customer_id,
    storeId: reservation.store_id,
    resourceId: reservation.resource_id,
    newStartAt: after.startAt,
    newEndAt: after.endAt,
    newLockStatus: confirmed ? "confirmed" : "pending",
    newLockExpiresAt: confirmed ? null : reservation.pending_expires_at,
    adminId: admin.id,
    reason: "admin_menu_change",
    applied,
  }) : [];

  const menus = [
    db.prepare(`DELETE FROM reservation_services WHERE reservation_id = ? AND ${applied.sql}`)
      .bind(reservation.id, ...applied.bindings),
    ...after.services.map((menu, order) => db.prepare(`
      INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
      SELECT ?, ?, ?, ?, ? WHERE ${applied.sql}
    `).bind(reservation.id, menu.serviceId, order, menu.name, menu.durationMinutes, ...applied.bindings)),
  ];

  const calendarJob = db.prepare(`
    INSERT INTO calendar_sync_jobs (id, dedupe_key, owner_type, owner_id, google_action, status, available_at)
    SELECT ?, ?, 'reservation', ?, 'upsert', 'queued', ? WHERE ${applied.sql}
  `).bind(effects.calendar.jobId, calendarJobKey(reservation.id, nextVersion), reservation.id, nowIso, ...applied.bindings);

  const succeedOperation = db.prepare(`
    UPDATE reservation_menu_change_operations
    SET status = 'succeeded', updated_at = ?, before_version = ?, applied_version = ?,
        before_snapshot_json = ?, after_snapshot_json = ?, effects_json = ?
    WHERE ${started.sql} AND ${applied.sql}
      AND EXISTS (SELECT 1 FROM calendar_sync_jobs WHERE id = ?) AND ${menuCount}
  `).bind(nowIso, request.expectedVersion, nextVersion, JSON.stringify(before), JSON.stringify(after),
    JSON.stringify(effects), ...started.bindings, ...applied.bindings, effects.calendar.jobId, ...menuCountBindings);

  // Restore the actor only after checking every durable record. Version zero violates the reservations CHECK and
  // rolls back the batch if our UPDATE ran but the mark, the success record or the menu list is missing.
  const restoreActor = db.prepare(`
    UPDATE reservations SET updated_by = ?, version = CASE WHEN version = ? AND ${marked} AND ${menuCount} AND EXISTS (
      SELECT 1 FROM reservation_menu_change_operations
      WHERE operation_id = ? AND status = 'succeeded' AND applied_version = ?
    ) THEN version ELSE 0 END
    WHERE id = ? AND updated_by = ?
  `).bind(admin.id, nextVersion, ...markedBindings, ...menuCountBindings, operationId, nextVersion,
    reservation.id, updatedBy);

  return [adminWriteGuard(db, admin), updateReservation, mark, ...locks, ...menus, calendarJob, succeedOperation, restoreActor];
};

async function applyMenuChange(
  input: MenuChangeCommit, reservation: ReservationRow, proposal: MenuChangeProposal, operationId: string
): Promise<MenuChangeCommitResult> {
  let applied: number | undefined;
  try {
    const results = await input.db.batch(buildMenuChangeStatements(input, reservation, proposal, operationId));
    // The reservation UPDATE follows the authorization guard and precedes the audit mark.
    applied = results[1]?.meta.changes;
  } catch (error) {
    console.error("reservation menu change batch failed", {
      reservationId: reservation.id,
      operationId,
      reason: "write_failed",
      error: errorText(error)
    });
    captureBatchWriteFailure(error, {
      component: "reservation-menu-change", op: "batch_write_failed", helper: "commitAdminReservationMenuChange",
    });
    return { ok: false, reason: "write_failed" };
  }
  if (applied !== 1) return { ok: false, reason: "write_failed" };

  const operation = await readOperation(input);
  return operation?.status === "succeeded" ? readMenuChangeSuccess(input, operation) : { ok: false, reason: "write_failed" };
}

export async function commitAdminReservationMenuChange(input: MenuChangeCommitInput): Promise<MenuChangeCommitResult> {
  if (!isNonEmptyString(input.reservationId, 128)) return { ok: false, reason: "invalid_request" };

  const { request } = input;
  const commit: MenuChangeCommit = {
    ...input,
    requestHash: await sha256Hex(JSON.stringify({
      contractVersion: request.contractVersion,
      reservationId: input.reservationId,
      expectedVersion: request.expectedVersion,
      serviceIds: request.serviceIds,
      previewFingerprint: request.previewFingerprint,
    })),
  };
  const target = await readCommitTarget(commit);
  if (!target.ok) return target;
  if (!input.featureEnabled) return { ok: false, reason: "feature_disabled" };

  const { reservation } = target;
  const proposal = await validateMenuChange(input.db, input.admin, reservation, request);
  if (!proposal.ok) return proposal;
  if (proposal.previewFingerprint !== request.previewFingerprint) return { ok: false, reason: "preview_stale" };
  if (request.expectedVersion === Number.MAX_SAFE_INTEGER) return { ok: false, reason: "write_failed" };

  const operationId = crypto.randomUUID();
  const claim = await claimOperation(commit, reservation, operationId);
  if (claim.meta.changes !== 1) return { ok: false, reason: "write_failed" };
  return applyMenuChange(commit, reservation, proposal, operationId);
}
