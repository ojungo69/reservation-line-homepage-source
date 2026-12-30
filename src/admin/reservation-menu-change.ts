import type { AdminUser } from "./access";
import {
  calendarUpsert,
  changeWriteAuthorization,
  fetchAuthorizedRescheduleReservation,
  findPreviewConflict,
  isValidRescheduleTreatmentMinutes,
  planRescheduleNotification,
  timeChangedJob,
  validateRescheduleTime,
  isReservationAccessRefused
} from "./reservation-reschedule";
import { MEMO_OVERLAP, transferSelection } from "./reservation-transfer";
import { blockedPhoneSql, getCustomerById, isBookingBlocked } from "./reservation-create";
import { addMinutes, isNonEmptyString, parseStartAt, toIso } from "./reservation-time-utils";
import { buildCreateContext, expiredSettingsIdempotencyStatement, fetchAdminActionIdempotency, requireOneChange, sha256Hex, startedIdempotencyStatement, succeededIdempotencyStatement } from "./settings-common";
import { actingDevice, adminWriteGuard, adminWriteSnapshot, adminWriteWasRevoked } from "./write-authorization";
import { errorText } from "../logging";
import { ensureBusinessTime, OPEN_BOOKING_WINDOW_SQL, openBookingWindowBindings } from "../reservations/business-hours";
import {
  applyPhotoComboDuration,
  generateSlotTimes,
  isBookingCatalogGuardError,
  MAX_SERVICE_SELECTIONS,
  MAX_TOTAL_SERVICE_DURATION_MINUTES,
  RESERVATION_INTERVAL_MINUTES,
  resolveTotalTreatmentDuration,
  SLOT_LOCK_INTERVAL_MINUTES
} from "../reservations/slot-times";
import { buildLockRewriteStatements } from "../reservations/transitions";
import { classifyReservationWriteError } from "../reservations/write-error";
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
    !Array.isArray(serviceIds) || serviceIds.length < 1 || serviceIds.length > MAX_SERVICE_SELECTIONS ||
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

// `?mode=check` settles the key and can write only the operation row.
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
const answeredStatus = (reservation: Pick<ReservationRow, "status" | "checked_in_at">) =>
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
    | "service_not_available" | "no_change" | "outside_business_hours" | "store_closed"
    | "slot_unavailable" | "customer_time_conflict";
} | {
  ok: false;
  reason: "version_conflict";
  version: number;
  status: ReturnType<typeof answeredStatus>;
};

// The commit also keeps the chosen menus as read, for the batch's catalog check (research D13).
type MenuChangeCheck = Exclude<MenuChangePreviewResult, { ok: true }> | {
  ok: true;
  proposal: MenuChangeProposal;
  chosen: ServiceRow[];
};
type CheckedMenuChange = Extract<MenuChangeCheck, { ok: true }>;

// The saved menu list in display order. A reservation made before the list existed has only service_id,
// shown with today's name and length (data-model §3).
const menuStatements = (db: D1Database, reservationId: string) => [
  db.prepare(`
    SELECT service_id AS serviceId, name_snapshot AS name, duration_minutes AS durationMinutes
    FROM reservation_services WHERE reservation_id = ? ORDER BY display_order
  `).bind(reservationId),
  db.prepare(`
    SELECT services.id AS serviceId, services.name, services.duration_minutes AS durationMinutes
    FROM reservations JOIN services ON services.id = reservations.service_id
    WHERE reservations.id = ?
  `).bind(reservationId),
] as const;

// The legacy row answers only when the saved list is empty.
const pickMenus = (saved: { results: unknown[] }, legacy: { results: unknown[] }) =>
  (saved.results.length > 0 ? saved.results : legacy.results) as Menu[];

async function readMenuSelection(db: D1Database, reservation: ReservationRow, serviceIds: string[]) {
  const placeholders = serviceIds.map(() => "?").join(", ");
  // One batch, so the version, the menus and the chosen services are one snapshot: a save landing between the
  // reservation read and these reads shows as a changed version, never as a table that mixes two versions.
  const [fresh, saved, legacy, rows] = await db.batch([
    db.prepare("SELECT status, version, checked_in_at FROM reservations WHERE id = ?").bind(reservation.id),
    ...menuStatements(db, reservation.id),
    db.prepare(`SELECT id, store_id, name, duration_minutes, active FROM services WHERE id IN (${placeholders})`)
      .bind(...serviceIds),
  ]);
  const now = fresh.results[0] as Pick<ReservationRow, "status" | "version" | "checked_in_at"> | undefined;
  if (!now) return { ok: false, reason: "not_found" } as const;
  if (now.version !== reservation.version) {
    return { ok: false, reason: "version_conflict", version: now.version, status: answeredStatus(now) } as const;
  }
  const current = pickMenus(saved, legacy);
  const byId = new Map((rows.results as ServiceRow[]).map((row) => [row.id, row]));
  // A menu the reservation already has may stay even if it was turned off since (research D5).
  const attached = new Set(current.map((menu) => menu.serviceId));
  const chosen = serviceIds.map((id) => byId.get(id));
  if (!chosen.every((service): service is ServiceRow =>
    service?.store_id === reservation.store_id &&
    service.duration_minutes > 0 &&
    service.duration_minutes % SLOT_LOCK_INTERVAL_MINUTES === 0 &&
    (service.active === 1 || attached.has(service.id)))) {
    return { ok: false, reason: "service_not_available" } as const;
  }

  const sameMenus = current.length === serviceIds.length && current.every((menu, index) => menu.serviceId === serviceIds[index]);
  const savedIds = (saved.results as Menu[]).map((menu) => menu.serviceId);
  return { ok: true, current, chosen, sameMenus, savedIds } as const;
}

// Preview and commit run the same checks in the same order: version, status, menus, length, change, then the hours
// and overlaps of a new length.
async function validateMenuChange(
  db: D1Database, admin: AdminUser, reservation: ReservationRow, request: MenuChangePreviewRequest
): Promise<MenuChangeCheck> {
  const { expectedVersion, serviceIds } = request;
  const status = answeredStatus(reservation);
  if (reservation.version !== expectedVersion) {
    return { ok: false, reason: "version_conflict", version: reservation.version, status };
  }
  if (reservation.status !== "pending_approval" && reservation.status !== "confirmed") {
    return { ok: false, reason: "invalid_transition" };
  }

  const selection = await readMenuSelection(db, reservation, serviceIds);
  if (!selection.ok) return selection;
  const { current, chosen, sameMenus } = selection;
  const total = resolveTotalTreatmentDuration(chosen);
  if (!total.ok) return { ok: false, reason: "invalid_request" };
  if (sameMenus) return { ok: false, reason: "no_change" };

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
  // Only a new length is judged again; the stored range stands, even past closing or over a later block (research D6).
  if (lockPlan === "rewrite") {
    const endAt = new Date(after.endAt);
    // Without serviceIds: the men's menu hours are not applied to a change of menus.
    const businessTimeError = await ensureBusinessTime(db, reservation.store_id, reservation.timezone, startAt, endAt);
    if (businessTimeError) return businessTimeError;
    // The same slots the batch's lock rewrite inserts.
    const slotTimes = generateSlotTimes(after.startAt, after.endAt, SLOT_LOCK_INTERVAL_MINUTES);
    const conflict = await findPreviewConflict(db, reservation, slotTimes, startAt, endAt);
    if (conflict) return { ok: false, reason: conflict };
  }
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
  const proposal: MenuChangeProposal = {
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
  return { ok: true, proposal, chosen };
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
  const checked = await validateMenuChange(input.db, input.admin, target.reservation, input.request);
  return checked.ok ? checked.proposal : checked;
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
  reason: "idempotency_conflict" | "idempotency_in_progress" | "operation_not_applied" | "preview_stale" | "write_failed";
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
  // `?mode=check`: settle the key as saved or not applied; never write the change.
  check: boolean;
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

// Every operation-row write re-checks the current actor and the reservation's store: the claim's started row, and the
// check's not_applied insert and update (research D15).
const insertOperation = (
  input: MenuChangeCommit, reservation: ReservationRow, operationId: string, status: "started" | "not_applied"
) => {
  const authorization = changeWriteAuthorization(input.admin, reservation);
  const nowIso = toIso(new Date());
  return input.db.prepare(`
    INSERT INTO reservation_menu_change_operations (
      operation_id, reservation_id, actor_id, idempotency_key, request_hash, status, created_at, updated_at
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${authorization.sql}
    ON CONFLICT (actor_id, idempotency_key) DO NOTHING
  `).bind(operationId, reservation.id, input.admin.id, input.request.idempotencyKey, input.requestHash, status,
    nowIso, nowIso, ...authorization.bindings).run();
};

const setOperationNotApplied = (input: MenuChangeCommit, reservation: ReservationRow, operationId: string) => {
  const authorization = changeWriteAuthorization(input.admin, reservation);
  const started = startedOperationCondition(input, operationId);
  return input.db.prepare(`
    UPDATE reservation_menu_change_operations SET status = 'not_applied', updated_at = ?
    WHERE ${started.sql} AND ${authorization.sql}
  `).bind(toIso(new Date()), ...started.bindings, ...authorization.bindings).run();
};

// A saved change answers again only to an actor who may still see the reservation (contracts §3). The actor and the
// store are checked in the same read that returns the reservation, so a right lost meanwhile never shows the snapshot.
const readMenuChangeSuccess = async (
  input: MenuChangeCommit, operation: Extract<MenuChangeOperation, { status: "succeeded" }>, replayed: boolean
): Promise<MenuChangeCommitResult> => {
  const effects = JSON.parse(operation.effects_json) as MenuChangeEffects;
  const authorization = adminWriteSnapshot(input.admin);
  // One batch, so the reservation and its menus are one snapshot even if another save lands meanwhile.
  const [row, saved, legacy, job] = await input.db.batch([
    input.db.prepare(`
      SELECT id, store_id, resource_id, status, start_at, end_at, duration_minutes, version, checked_in_at,
             ${authorization.sql} AS actor_authorized
      FROM reservations WHERE id = ?
    `).bind(...authorization.bindings, input.reservationId),
    ...menuStatements(input.db, input.reservationId),
    input.db.prepare("SELECT status FROM calendar_sync_jobs WHERE id = ?").bind(effects.calendar.jobId),
  ]);
  const reservation = row.results[0] as Pick<ReservationRow,
    "id" | "store_id" | "resource_id" | "status" | "start_at" | "end_at" | "duration_minutes" | "version" | "checked_in_at"
  > & { actor_authorized: number } | undefined;
  if (!reservation) return { ok: false, reason: "not_found" };
  if (isReservationAccessRefused(input.admin, reservation, reservation.actor_authorized)) {
    return { ok: false, reason: "forbidden" };
  }
  const menus = pickMenus(saved, legacy);
  const calendar = job.results[0] as { status: string } | undefined;
  // The Google job's state as it is now; the operation row keeps only its ID (data-model §4).
  if (calendar) effects.calendar.status = calendar.status;
  return {
    ok: true,
    contractVersion: MENU_CHANGE_CONTRACT,
    replayed,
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
    effects,
  };
};

// This actor's row for the key answers before the switch and every check (contracts §3 step 3). Undefined leaves the
// request to go on: no row, or a started row that a check with the switch on is about to settle.
const resolveOperation = async (
  input: MenuChangeCommit, operation: MenuChangeOperation | null
): Promise<MenuChangeCommitResult | undefined> => {
  if (!operation) return undefined;
  if (operation.reservation_id !== input.reservationId || operation.request_hash !== input.requestHash) {
    return { ok: false, reason: "idempotency_conflict" };
  }
  if (operation.status === "succeeded") return readMenuChangeSuccess(input, operation, true);
  if (operation.status === "started") {
    // With the switch off even a check leaves a started row alone.
    if (input.featureEnabled && input.check) return undefined;
    return { ok: false, reason: "idempotency_in_progress" };
  }
  return { ok: false, reason: input.featureEnabled ? "operation_not_applied" : "feature_disabled" };
};

// A conditional operation-row write changed nothing: the actor's current right first, then the row as it now stands.
const readAfterOperationWrite = async (input: MenuChangeCommit) => {
  const authorized = await readCommitTarget(input);
  if (!authorized.ok) return authorized;
  return resolveOperation({ ...input, check: false }, await readOperation(input));
};

// The result check settles the key without any business check (ADR 0001 invariants 3 and 7): no row gets a not_applied
// row, a started row turns not_applied, and a commit that won the race is replayed.
const checkOperation = async (
  input: MenuChangeCommit, reservation: ReservationRow, operation: MenuChangeOperation | null
): Promise<MenuChangeCommitResult> => {
  if (!operation) {
    const inserted = await insertOperation(input, reservation, crypto.randomUUID(), "not_applied");
    if (inserted.meta.changes === 1) return { ok: false, reason: "operation_not_applied" };

    const authorized = await readCommitTarget(input);
    if (!authorized.ok) return authorized;
    operation = await readOperation(input);
    const existing = await resolveOperation(input, operation);
    if (existing) return existing;
  }
  // Still no row although the actor may write: the outcome stays unknown (008 contract §6).
  if (operation?.status !== "started") return { ok: false, reason: "write_failed" };

  const updated = await setOperationNotApplied(input, reservation, operation.operation_id);
  if (updated.meta.changes === 1) return { ok: false, reason: "operation_not_applied" };
  return await readAfterOperationWrite(input) ?? { ok: false, reason: "write_failed" };
};

// Our reservation UPDATE matched nothing, so the batch wrote nothing: the claimer settles its own row (ADR 0001
// invariant 3). Unlike 008 it answers operation_not_applied even when another write moved the version (research D16).
const finishUnappliedCommit = async (input: MenuChangeCommit, operationId: string): Promise<MenuChangeCommitResult> => {
  const target = await readCommitTarget(input);
  if (!target.ok) return target;
  const updated = await setOperationNotApplied(input, target.reservation, operationId);
  if (updated.meta.changes === 1) return { ok: false, reason: "operation_not_applied" };
  return await readAfterOperationWrite(input) ?? { ok: false, reason: "write_failed" };
};

const insertMenus = (
  db: D1Database, id: string, chosen: ServiceRow[], applied: { sql: string; bindings: (string | number)[] }, createdAt?: string
) => chosen.map((menu, order) => db.prepare(`
  INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes${createdAt ? ", created_at" : ""})
  SELECT ?, ?, ?, ?, ${createdAt ? "(SELECT duration_minutes FROM services WHERE id = ?), ?" : "?"} WHERE ${applied.sql}
`).bind(id, menu.id, order, menu.name, ...(createdAt ? [menu.id, createdAt] : [menu.duration_minutes]), ...applied.bindings));

const deleteMenus = (db: D1Database, id: string, applied: { sql: string; bindings: (string | number)[] }) =>
  db.prepare(`DELETE FROM reservation_services WHERE reservation_id = ? AND ${applied.sql}`).bind(id, ...applied.bindings);

const buildMenuChangeStatements = (
  input: MenuChangeCommit, reservation: ReservationRow, { proposal, chosen }: CheckedMenuChange, operationId: string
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
  // Likewise only a new length must clear the external blocks; one over the kept range never stops it (research D6).
  const updateReservation = db.prepare(`
    UPDATE reservations
    SET service_id = ?, ${rewrite ? "duration_minutes = ?, end_at = ?," : ""}
        google_sync_state = 'pending', version = version + 1, updated_by = ?, updated_at = ?
    WHERE id = ? AND store_id = ? AND status = ? AND version = ? AND resource_id = ? AND customer_id = ?
      AND line_identity_id IS ? AND pending_expires_at IS ?
      AND EXISTS (SELECT 1 FROM reservation_menu_change_operations WHERE ${started.sql})
      ${rewrite ? `AND ${OPEN_BOOKING_WINDOW_SQL}` : ""}
  `).bind(after.services[0].serviceId, ...(rewrite ? [after.occupancyMinutes, after.endAt] : []), updatedBy, nowIso,
    reservation.id, reservation.store_id, reservation.status, request.expectedVersion, reservation.resource_id,
    reservation.customer_id, reservation.line_identity_id, reservation.pending_expires_at, ...started.bindings,
    ...(rewrite ? openBookingWindowBindings(reservation.store_id, reservation.resource_id, reservation.timezone, after.startAt, after.endAt) : []));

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

  const menus = [deleteMenus(db, reservation.id, applied), ...insertMenus(db, reservation.id, chosen, applied)];

  // A menu turned off or changed between the checks and this batch rolls it all back through the scope CHECK, as
  // bookingCatalogGuard does (research D13). Each menu must still read as checked: a new one was active, a kept one
  // may stay off only if it already was. Seats are not looked at: the change keeps the seat.
  const catalogGuard = db.prepare(`
    INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
    SELECT ?, 'menu_change_catalog_unavailable', 'menu_change_catalog_guard', 'started', ?
    WHERE ${applied.sql} AND (
      SELECT COUNT(*) FROM services
      WHERE (${chosen.map(() => "(id = ? AND duration_minutes = ? AND active = ?)").join(" OR ")}) AND store_id = ?
    ) <> ?
  `).bind(crypto.randomUUID(), nowIso, ...applied.bindings,
    ...chosen.flatMap((service) => [service.id, service.duration_minutes, service.active]),
    reservation.store_id, chosen.length);

  const calendarJob = calendarUpsert(db, reservation.id, nextVersion, effects.calendar.jobId, applied, nowIso);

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

  return [
    adminWriteGuard(db, admin), updateReservation, mark, ...locks, ...menus, catalogGuard, calendarJob,
    succeedOperation, restoreActor,
  ];
};

async function applyMenuChange(
  input: MenuChangeCommit, reservation: ReservationRow, checked: CheckedMenuChange, operationId: string
): Promise<MenuChangeCommitResult> {
  let applied: number | undefined;
  try {
    const results = await input.db.batch(buildMenuChangeStatements(input, reservation, checked, operationId));
    // The reservation UPDATE follows the authorization guard and precedes the audit mark.
    applied = results[1]?.meta.changes;
  } catch (error) {
    // Refusals the batch itself proved, after rolling everything back: the actor's lost right, the catalog check, a
    // lock another booking took, a closure over the new range. The operation row stays started, as in 008.
    if (await adminWriteWasRevoked(input.db, input.admin, error)) return { ok: false, reason: "forbidden" };
    if (isBookingCatalogGuardError(error)) return { ok: false, reason: "service_not_available" };
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed: (?:slot_locks|customer_time_locks)\./.test(message) ||
      /(?:^|:\s)store_closed(?:$|:\s)/.test(message)) {
      const reason = classifyReservationWriteError(error);
      if (reason) return { ok: false, reason };
    }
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
  if (applied === 0) return finishUnappliedCommit(input, operationId);
  if (applied !== 1) return { ok: false, reason: "write_failed" };

  const operation = await readOperation(input);
  return operation?.status === "succeeded"
    ? readMenuChangeSuccess(input, operation, false)
    : { ok: false, reason: "write_failed" };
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
  // Rows written before the switch went off still answer by their own state (contracts §1).
  const prior = await readOperation(commit);
  const existing = await resolveOperation(commit, prior);
  if (existing) return existing;
  if (!input.featureEnabled) return { ok: false, reason: "feature_disabled" };
  const fingerprintHash = await sha256Hex(request.previewFingerprint);
  if (!request.idempotencyKey.endsWith(`:${fingerprintHash}`)) return { ok: false, reason: "idempotency_conflict" };
  if (input.check) return checkOperation(commit, target.reservation, prior);
  return commitNewMenuChange(commit, target.reservation);
}

async function commitNewMenuChange(commit: MenuChangeCommit, reservation: ReservationRow): Promise<MenuChangeCommitResult> {
  const { db, admin, request } = commit;
  const checked = await validateMenuChange(db, admin, reservation, request);
  // Our own earlier send of this key may have saved after the first lookup of its row, and any check can then refuse
  // what that save changed (the version, the menus, the hours, the locks, the fingerprint): the saved result stands
  // (contracts §3 step 4, FR-010). Only a key with no row that settles it gets the refusal.
  const refuse = async (refusal: MenuChangeCommitResult) =>
    await resolveOperation(commit, await readOperation(commit)) ?? refusal;
  if (!checked.ok) return refuse(checked);
  if (checked.proposal.previewFingerprint !== request.previewFingerprint) return refuse({ ok: false, reason: "preview_stale" });
  if (request.expectedVersion === Number.MAX_SAFE_INTEGER) return { ok: false, reason: "write_failed" };

  const operationId = crypto.randomUUID();
  const claim = await insertOperation(commit, reservation, operationId, "started");
  // Nothing claimed and no row of ours: the actor or the store check refused the write (contracts §3 step 5).
  if (claim.meta.changes !== 1) return await readAfterOperationWrite(commit) ?? { ok: false, reason: "forbidden" };
  return applyMenuChange(commit, reservation, checked, operationId);
}

type Edit = {
  db: D1Database; admin: AdminUser; nowMs: number; reservationId: string; idempotencyKey: string;
  expectedVersion: number; startAt: string; serviceIds: string[]; minutes: number; quiet?: boolean;
};

type EditTarget = Pick<Edit, "db" | "admin" | "nowMs" | "reservationId" | "expectedVersion" | "startAt">;
type Transfer = Exclude<Awaited<ReturnType<typeof transferSelection>>, string>;

async function editTarget({ db, admin, reservationId, expectedVersion, nowMs, startAt }: EditTarget) {
  const start = parseStartAt(startAt, SLOT_LOCK_INTERVAL_MINUTES);
  if (!start) return "invalid_request";
  const target = await fetchAuthorizedRescheduleReservation(db, admin, reservationId);
  if (!target.ok) return target.reason;
  const { reservation: r } = target;
  if (r.version !== expectedVersion) return "version_conflict";
  if (expectedVersion === Number.MAX_SAFE_INTEGER) return "write_failed";
  if (r.status !== "confirmed" || r.checked_in_at || Date.parse(r.start_at) <= nowMs) return "invalid_transition";
  return { r, start };
}

export async function commitAdminReservationEdit(input: Edit): Promise<string | null> {
  if (!isValidRescheduleTreatmentMinutes(input.minutes)) return "invalid_request";
  const target = await editTarget(input);
  if (typeof target === "string") return target;
  const { r, start } = target;
  const time = validateRescheduleTime(r, start, input.minutes + RESERVATION_INTERVAL_MINUTES, input.nowMs);
  if (!time.ok) return time.reason;
  const selection = await readMenuSelection(input.db, r, input.serviceIds);
  if (!selection.ok) return selection.reason;
  if (!selection.sameMenus && !resolveTotalTreatmentDuration(selection.chosen).ok) return "invalid_request";
  return applyEdit(input, r, start, time, selection);
}

export async function transferReservation(input: EditTarget & {
  storeId: string; resourceId: string; commit?: { idempotencyKey: string; requestHash: string; seen: string }
}) {
  const target = await editTarget(input);
  if (typeof target === "string") return target;
  const { r, start } = target, { db, storeId, resourceId, commit } = input;
  if (storeId === r.store_id) return "invalid_request";
  const [saved, legacy] = await db.batch([...menuStatements(db, r.id)]);
  const current = pickMenus(saved, legacy);
  const transfer = await transferSelection(db, r, current, saved.results.length === 0, storeId, resourceId, start);
  if (typeof transfer === "string") return transfer;
  const { preview, chosen } = transfer;
  if (commit && commit.seen !== preview.seen) return "preview_stale";
  const time = validateRescheduleTime(r, start, preview.minutes + RESERVATION_INTERVAL_MINUTES, input.nowMs);
  if (!time.ok) return time.reason;
  const selection = { current, chosen, savedIds: (saved.results as Menu[]).map((m) => m.serviceId), sameMenus: false };
  if (!commit) return await unavailable(db, r, start, time, true, transfer) ?? preview;
  return applyEdit({ ...input, ...commit, minutes: preview.minutes, serviceIds: preview.menuIds, quiet: true }, r, start, time, selection, transfer);
}

type EditTime = Extract<ReturnType<typeof validateRescheduleTime>, { ok: true }>;

async function unavailable(db: D1Database, r: ReservationRow, start: Date, time: EditTime, rewrite: boolean, transfer?: Transfer) {
  const customer = await getCustomerById(db, r.customer_id);
  if (!customer || await isBookingBlocked(db, customer, customer.phone_hash)) return "customer_blocked";
  if (!rewrite) return;
  const destination = transfer ? { ...r, store_id: transfer.storeId, resource_id: transfer.resourceId, timezone: transfer.timezone } : r;
  const hours = await ensureBusinessTime(db, destination.store_id, destination.timezone, start, time.endAt);
  if (hours) return hours.reason;
  if (transfer && await db.prepare(MEMO_OVERLAP).bind(transfer.storeId, toIso(time.endAt), toIso(start)).first()) return "slot_unavailable";
  return findPreviewConflict(db, destination, time.slotTimes, start, time.endAt);
}

async function applyEdit(
  input: Edit & { requestHash?: string }, r: ReservationRow, start: Date, time: EditTime,
  selection: { current: Menu[]; chosen: ServiceRow[]; savedIds: string[]; sameMenus: boolean }, transfer?: Transfer
): Promise<string | null> {
  const { db, admin, nowMs, reservationId: id, idempotencyKey: key, expectedVersion, serviceIds, minutes } = input;
  const { current, chosen, sameMenus } = selection;
  const duration = minutes + RESERVATION_INTERVAL_MINUTES;
  const rewrite = !!transfer || !time.startUnchanged || duration !== r.duration_minutes;
  if (!rewrite && sameMenus) return "no_change";
  const storeId = transfer?.storeId ?? r.store_id, resourceId = transfer?.resourceId ?? r.resource_id, customerId = r.customer_id;
  const startAt = toIso(start), endAt = toIso(time.endAt);
  const refusal = await unavailable(db, r, start, time, rewrite, transfer);
  if (refusal) return refusal;

  const { nowIso, expiresAt, idempotencyId } = buildCreateContext(() => nowMs);
  const identity = { db, key, requestHash: input.requestHash ?? await sha256Hex(admin.id), nowIso };
  const version = expectedVersion + 1;
  const timezone = transfer?.timezone ?? r.timezone;
  const previous = current.map((menu) => menu.serviceId);
  const durations = applyPhotoComboDuration(chosen.map((menu) => ({ id: menu.id, durationMinutes: menu.duration_minutes })));
  const counted = serviceIds.filter((_, index) => durations[index] > 0);
  const notify = planRescheduleNotification(r, time.startUnchanged || input.quiet === true).kind === "time_changed";
  const applied = { sql: "EXISTS (SELECT 1 FROM audit_logs WHERE id = ? AND target_id = ?)", bindings: [idempotencyId, id] };
  const statements = [
    adminWriteGuard(db, admin),
    expiredSettingsIdempotencyStatement({ ...identity, targetType: "reservation" }),
    startedIdempotencyStatement({ ...identity, id: idempotencyId, expiresAt }),
    // The store trigger checks every attached menu, so a transfer must detach them first.
    ...(transfer ? [transfer.guard(selection.savedIds.length ? current : [], nowIso), deleteMenus(db, id, { sql: "1", bindings: [] })] : []),
    db.prepare(`
      UPDATE reservations SET ${transfer ? "store_id = ?, resource_id = ?," : ""}
        ${transfer?.remove ? "google_event_id = NULL, google_event_etag = NULL," : ""}
        ${sameMenus ? "" : "service_id = ?,"}
        ${rewrite ? "start_at = ?, end_at = ?, duration_minutes = ?," : ""}
        google_sync_state = 'pending', version = version + 1, updated_by = ?, updated_at = ?
      WHERE id = ? AND version = ? AND status = 'confirmed' AND checked_in_at IS NULL
        AND store_id = ? AND resource_id = ? AND customer_id = ? AND line_identity_id IS ?
        AND start_at = ? AND end_at = ? AND service_id = ?
        AND (line_identity_id IS NULL OR EXISTS (
          SELECT 1 FROM line_identities li WHERE li.id = reservations.line_identity_id AND li.customer_id = reservations.customer_id
        ))
        AND EXISTS (
          SELECT 1 FROM customers c WHERE c.id = reservations.customer_id AND c.merged_into_id IS NULL
            AND c.archived_at IS NULL AND c.block_status <> 'blocked' AND NOT EXISTS (${blockedPhoneSql("c.phone_hash")})
        )
        ${transfer ? "AND duration_minutes = ?" : ""}
        AND (SELECT json_group_array(service_id) FROM (
          SELECT service_id FROM reservation_services WHERE reservation_id = ? ORDER BY display_order
        )) = ?
        ${transfer ? "" : `AND EXISTS (SELECT COUNT(*) FROM services WHERE store_id = ?
          AND (${chosen.map(() => "(id = ? AND name = ?)").join(" OR ")})
          AND (active = 1 OR id IN (SELECT value FROM json_each(?)))
          HAVING COUNT(*) = ? AND (? OR SUM(duration_minutes) FILTER (WHERE id IN (SELECT value FROM json_each(?))) <= ?))`}
        ${rewrite ? `AND ${OPEN_BOOKING_WINDOW_SQL}` : ""}
    `).bind(...(transfer ? [storeId, resourceId] : []), ...(sameMenus ? [] : [serviceIds[0]]), ...(rewrite ? [startAt, endAt, duration] : []), admin.id, nowIso,
      id, expectedVersion, r.store_id, r.resource_id, customerId, r.line_identity_id, r.start_at, r.end_at, previous[0],
      ...(transfer ? [r.duration_minutes, id, "[]"] : [id, JSON.stringify(selection.savedIds), storeId,
        ...chosen.flatMap((menu) => [menu.id, menu.name]), JSON.stringify(previous), serviceIds.length,
        Number(sameMenus), JSON.stringify(counted), MAX_TOTAL_SERVICE_DURATION_MINUTES]),
      ...(rewrite ? openBookingWindowBindings(storeId, resourceId, timezone, startAt, endAt) : [])),
    requireOneChange(db, nowIso),
    db.prepare(`
      INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
      VALUES (?, 'staff', ?, '${transfer ? "admin_reservation_transferred" : "admin_reservation_edited"}', 'reservation', ?, ?, ?)
    `).bind(idempotencyId, admin.id, id, JSON.stringify({
      ...(transfer && { previousStoreId: r.store_id, nextStoreId: storeId }),
      previousServices: previous, nextServices: serviceIds, previousStartAt: toIso(new Date(r.start_at)), nextStartAt: startAt,
      previousMinutes: r.duration_minutes - RESERVATION_INTERVAL_MINUTES, nextMinutes: minutes,
      previousVersion: expectedVersion, version, notify, ...actingDevice(admin)
    }), nowIso)
  ];
  if (rewrite) statements.push(...buildLockRewriteStatements({
    db, reservationId: id, customerId, storeId, resourceId, newStartAt: startAt, newEndAt: endAt, newLockStatus: "confirmed",
    newLockExpiresAt: null, adminId: admin.id, reason: transfer ? "admin_reservation_transfer" : "admin_reservation_edit", createdAt: nowIso, applied
  }));
  if (!sameMenus) {
    if (!transfer) statements.push(deleteMenus(db, id, applied));
    statements.push(...insertMenus(db, id, chosen, applied, nowIso));
  }
  if (notify) statements.push(
    db.prepare(`
      UPDATE notification_jobs SET status = 'succeeded', locked_until = NULL, last_error = 'superseded_by_reservation_state', updated_at = ?
      WHERE reservation_id = ? AND recipient_type = 'customer' AND template_key IN ('reservation_confirmed', 'reservation_time_changed')
        AND status IN ('queued', 'retryable')
    `).bind(nowIso, id),
    timeChangedJob(db, r, version, idempotencyId, applied, nowIso), requireOneChange(db, nowIso)
  );
  statements.push(
    ...(transfer?.calendarStatements(nowIso) ?? []),
    calendarUpsert(db, id, version, crypto.randomUUID(), applied, nowIso, nowIso),
    requireOneChange(db, nowIso),
    db.prepare(`
      INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
      SELECT ?, 'incomplete_edit', 'edit_guard', 'started', ?
      WHERE (SELECT COUNT(*) FROM reservation_services WHERE reservation_id = ?) <> ?
        OR (SELECT COUNT(*) FROM slot_locks WHERE owner_type = 'reservation' AND owner_id = ?) <> ?
        OR (SELECT COUNT(*) FROM customer_time_locks WHERE owner_id = ?) <> ?
    `).bind(crypto.randomUUID(), nowIso, id, sameMenus ? selection.savedIds.length : chosen.length,
      id, time.slotTimes.length, id, time.slotTimes.length),
    succeededIdempotencyStatement({ db, idempotencyId, targetType: "reservation", targetId: id, nowIso }),
    requireOneChange(db, nowIso)
  );
  try {
    await db.batch(statements);
    return null;
  } catch (error) {
    if (await adminWriteWasRevoked(db, admin, error)) return "forbidden";
    if (isBookingCatalogGuardError(error)) {
      if (await transfer?.isSyncing()) return "syncing";
      return await unavailable(db, r, start, time, rewrite, transfer) ?? "version_conflict";
    }
    const conflict = classifyReservationWriteError(error);
    if (conflict) return conflict;
    if (!await fetchAdminActionIdempotency(db, key, nowIso).catch(() => null)) {
      captureBatchWriteFailure(error, { component: "reservation-menu-change", op: "batch_write_failed", helper: "commitAdminReservationEdit" });
    }
    return "write_failed";
  }
}
