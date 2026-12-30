import type { ContentfulStatusCode } from "hono/utils/http-status";
import { commitAdminReservationEdit, transferReservation } from "../admin/reservation-menu-change";
import { createAdminReservation } from "../admin/reservation-create";
import {
  commitAdminRescheduleReservation, previewAdminRescheduleReservation, RESCHEDULE_PREVIEW_CONTRACT, type AdminReschedulePreviewRequest
} from "../admin/reservation-reschedule";
import { parseIsoInstantToCanonical, parseStrictIsoOffsetInstantMs } from "../admin/parse-iso-instant";
import { menusJson, runAdminReservationAction } from "../admin/reservations";
import { businessHoursStatement, weekdayHours, type StoredHour } from "../admin/settings-business-hours";
import { fetchClosure } from "../admin/settings-closures";
import { fetchAdminActionIdempotency } from "../admin/settings-common";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { adminWriteSnapshot } from "../admin/write-authorization";
import { sha256Hex } from "../crypto-utils";
import { errorText } from "../logging";
import { getString, getStringArray, scheduleQueueKicks, triggerReservationWorkflow } from "../routes/shared";
import { isAppApiEnabled, isWorkflowEnabled } from "../runtime-config";
import { answer, refuse, type AppRequest } from "./auth";
import { customerDetails, isAnswerable, readBooking, visitResult, type Operation, type VisitOperation } from "./bookings";
import { BOOKING_COLUMNS, BOOKING_FROM, readBlock, toBooking, toClosure, type BookingRow } from "./desk";
import type { Tell } from "./tell";

// Every write carries one number per press of a button. When no answer comes back the app sends the same thing again,
// so a number that already did its work must say so, whatever has happened to the booking since.

export const KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const OPERATIONS = [
  "approve", "reject", "move", "transfer", "cancel", "create", "series", "adopt", "hold", "unhold", "register", "revise", "rehold", "profile", "withdraw", "close", "reopen",
  "hours", "attendance", "visit_note", "receive", "undo_receipt"
] as const satisfies readonly (Operation | "create" | "series" | "adopt" | "hold" | "unhold" | "register" | "rehold" | "profile" | "withdraw" | "close" | "reopen" | "hours" | VisitOperation)[];

/** The number as it is stored. With the operation in it, a number cannot report another operation's success. */
export const numberFor = (operation: (typeof OPERATIONS)[number], key: string) => `app:${operation}:${key}`;
const REASON_LIMIT = 300;

const REFUSALS: Record<string, readonly [ContentfulStatusCode, string]> = {
  transfer_menu: [409, "menu"], syncing: [409, "syncing"],
  stale_snapshot: [409, "changed"], version_conflict: [409, "changed"], preview_stale: [409, "changed"],
  invalid_transition: [409, "done"], idempotency_conflict: [409, "done"],
  slot_unavailable: [409, "taken"], customer_time_conflict: [409, "double"], customer_blocked: [409, "blocked"],
  line_not_reachable: [409, "no_line"], line_check_unavailable: [503, "line_unsure"], idempotency_in_progress: [503, "running"], operation_not_applied: [409, "changed"],
  outside_business_hours: [400, "closed"], store_closed: [400, "closed"], invalid_time: [400, "closed"],
  not_found: [404, "gone"], write_failed: [500, "failed"], missing_database: [500, "failed"]
};

const succeed = async (request: AppRequest, id: string, revision?: string): Promise<Response> => {
  const found = await readBooking(request, id);
  return found ? answer(request.c, { booking: found.booking, tell: revision ? await toldOf(request, id, found.tell, revision) : found.tell }) : refuse(request.c, 404, "gone");
};

/** A write was forbidden: because the device was stopped meanwhile, or because of the person? */
export const refuseWriter = async ({ c, db, deviceId }: AppRequest, extra?: Parameters<typeof refuse>[3]): Promise<Response> => {
  const device = await db.prepare("SELECT stopped_at FROM app_devices WHERE id = ?").bind(deviceId).first<{ stopped_at: string | null }>();
  return !device || device.stopped_at ? refuse(c, 401, "stopped") : refuse(c, 403, "forbidden", extra);
};

/** Tells the app why, with the booking as it is now when there is one. */
export const fail = async (request: AppRequest, reason: string, id?: string): Promise<Response> => {
  const found = id ? await readBooking(request, id) : null, extra = found ? { booking: found.booking } : undefined;
  if (reason === "overlapping_reservations" && found) return refuse(request.c, 409, "overlap", { ...extra, clashes: found.clashes });
  if (reason === "forbidden") return refuseWriter(request, extra);
  const [status, error] = REFUSALS[reason] ?? [400, "invalid"];
  return refuse(request.c, status, error, extra);
};

/** The chair that a booking or a hold takes; only clear in a shop with one. */
export const onlyChair = async ({ db }: AppRequest, storeId: string): Promise<string | undefined> => {
  const { results } = await db.prepare("SELECT id FROM store_resources WHERE store_id = ? AND active = 1 LIMIT 2").bind(storeId).all<{ id: string }>();
  return results.length === 1 ? results[0].id : undefined;
};

/** The booking or the hold this number has already produced or changed. */
export const settledBy = async ({ db, admin }: AppRequest, number: string): Promise<string | undefined> => {
  const row = await db.prepare(`
    SELECT target_id FROM idempotency_keys WHERE scope = 'admin_action' AND idempotency_key = ?1 AND status = 'succeeded'
    UNION ALL
    SELECT reservation_id FROM reservation_change_operations
    WHERE actor_id = ?2 AND idempotency_key >= ?1 || ':' AND idempotency_key < ?1 || ';' AND status = 'succeeded'
  `).bind(number, admin.id).first<{ target_id: string }>();
  return row?.target_id;
};

export const editResult = async ({ db, admin, nowMs }: AppRequest, number: string): Promise<{ id?: string; reason?: string }> => {
  const row = await fetchAdminActionIdempotency(db, number, new Date(nowMs).toISOString());
  if (!row) return {};
  const target = number.startsWith("app:revise:") ? "reservation" : "external_block";
  if (row.request_hash === await sha256Hex(admin.id)) {
    if (row.status === "started") return { reason: "idempotency_in_progress" };
    if (row.status === "succeeded" && row.target_type === target && row.target_id) return { id: row.target_id };
  }
  return { reason: "idempotency_conflict" };
};

export const registrationFor = async ({ db, nowMs }: AppRequest, number: string) => {
  const row = await fetchAdminActionIdempotency(db, number, new Date(nowMs).toISOString());
  if (!row) return null;
  if (row.status === "succeeded" && row.target_type === "customer" && row.target_id) return { customerId: row.target_id };
  return { reason: row.status === "started" ? "idempotency_in_progress" : "idempotency_conflict" };
};

export const targetHash = (request: AppRequest, number: string, id: string) =>
  sha256Hex(JSON.stringify([number, request.admin.id, id]));

export const targetFor = async (request: AppRequest, number: string, type: "customer" | "store_closure" | "store_business_hours" | "reservation") => {
  const row = await fetchAdminActionIdempotency(request.db, number, new Date(request.nowMs).toISOString());
  if (!row) return null;
  if (row.status === "started") return { reason: "idempotency_in_progress" };
  if (row.status !== "succeeded" || row.target_type !== type || !row.target_id ||
      row.request_hash !== await targetHash(request, number, row.target_id)) return { reason: "idempotency_conflict" };
  return { id: row.target_id, auditId: row.id };
};

export const closureResult = async ({ db }: AppRequest, operation: "close" | "reopen", closureId: string) => {
  if (operation === "reopen") return { closureId, closure: null };
  const row = await fetchClosure(db, closureId);
  return { closureId, closure: row && toClosure(row), keptCount: 0 };
};

export const hoursResult = async ({ db }: AppRequest, id: string) => {
  const [storeId, day] = id.split(":"), weekday = Number(day);
  const rows = await businessHoursStatement(db, storeId).all<StoredHour>();
  return { storeId, weekday, current: weekdayHours(rows.results, weekday) };
};

export const seriesResult = async (request: AppRequest, number: string, target?: { customerId: string; storeId: string }) => {
  const { db, c } = request, saved = await targetFor(request, number, "customer");
  if (!saved) return null;
  if (saved.id === undefined) return target ? fail(request, saved.reason) : null;
  const audit = await db.prepare(`
    SELECT metadata_json FROM audit_logs WHERE id = ? AND actor_id = ? AND action = 'admin_reservation_series_created'
      AND target_type = 'customer' AND target_id = ?
  `).bind(saved.auditId, request.admin.id, saved.id).first<{ metadata_json: string }>();
  if (!audit) return refuse(c, 500, "failed");
  const { bookingIds, storeId, tell }: { bookingIds: string[]; storeId: string; tell: Tell } = JSON.parse(audit.metadata_json);
  if (target && (target.customerId !== saved.id || target.storeId !== storeId)) return refuse(c, 409, "done");
  const { results } = await db.prepare(`
    SELECT ${BOOKING_COLUMNS}, ${menusJson("r")} AS menus ${BOOKING_FROM}
    JOIN json_each(?) ids ON ids.value = r.id ORDER BY ids.key
  `).bind(JSON.stringify(bookingIds)).all<BookingRow & { menus: string }>();
  if (results.length !== bookingIds.length) return refuse(c, 404, "gone");
  if (target && results.some((row) => row.customer_id !== target.customerId)) return refuse(c, 409, "done");
  const visits = isAppApiEnabled(c.env, "visit");
  const bookings = results.map((row) => {
    const menus = JSON.parse(row.menus) as { id: string; name: string }[];
    return toBooking(row, menus.map(({ id, name }) => ({ reservation_id: row.id, service_id: id, name_snapshot: name })), visits);
  });
  return answer(c, { ...(!target && { done: true }), bookings, tell });
};

/**
 * What became of a number whose answer never arrived. The booking alone cannot tell: someone else may have changed it
 * since, or made one just like it. Only reads; the app asks once its last request can no longer be on its way.
 */
export const readSent = async (request: AppRequest): Promise<Response> => {
  const { c } = request, operation = OPERATIONS.find((name) => name === c.req.param("operation")), key = c.req.param("key") ?? "";
  if (!operation || !KEY.test(key)) return refuse(c, 400, "invalid");
  const number = numberFor(operation, key);
  if (operation === "transfer" || operation === "attendance" || operation === "visit_note" || operation === "receive" || operation === "undo_receipt") {
    try {
      const saved = await targetFor(request, number, "reservation");
      if (!saved?.id) return answer(c, { done: false });
      return operation === "transfer" ? await transferResult(request, saved.id, true) : await visitResult(request, operation, saved.id, saved.auditId, true);
    } catch {
      return refuse(c, 500, "failed");
    }
  }
  if (operation === "hours" || operation === "close" || operation === "reopen") {
    try {
      if (operation === "hours") {
        const result = await targetFor(request, number, "store_business_hours");
        return answer(c, result?.id ? { done: true, ...await hoursResult(request, result.id) } : { done: false });
      }
      const result = await targetFor(request, number, "store_closure");
      return answer(c, result?.id ? { done: true, ...await closureResult(request, operation, result.id) } : { done: false });
    } catch {
      return refuse(c, 500, "failed");
    }
  }
  if (operation === "register" || operation === "profile" || operation === "withdraw" || operation === "series") {
    try {
      if (operation === "series") return await seriesResult(request, number) ?? answer(c, { done: false });
      const customerId = operation === "register" ? (await registrationFor(request, number))?.customerId : (await targetFor(request, number, "customer"))?.id;
      if (operation === "profile" && customerId) {
        const details = await customerDetails(request, customerId);
        if (details) return answer(c, { done: true, ...details });
      }
      return answer(c, customerId ? { done: true, customerId } : { done: false });
    } catch {
      console.error("[app-api] reading a registration failed");
      return refuse(c, 500, "failed");
    }
  }
  const id = operation === "revise" || operation === "rehold" ? (await editResult(request, number)).id : await settledBy(request, number);
  if (!id) return answer(c, { done: false });
  if (operation === "hold" || operation === "unhold" || operation === "rehold") return answer(c, { done: true, block: await readBlock(request, id) });
  const found = await readBooking(request, id);
  if (!found) return refuse(c, 404, "gone");
  const tell = operation === "adopt" || operation === "create" || operation === "revise"
    ? await toldOf(request, id, found.tell, operation === "revise" ? number : undefined) : found.tell;
  return answer(c, { done: true, booking: found.booking, tell });
};

// A time change shares its job ID with its own operation so a later move cannot make a quiet edit look noisy.
const toldOf = async ({ db }: AppRequest, id: string, tell: Tell, revision?: string): Promise<Tell> => {
  const job = revision ? db.prepare(`
    SELECT 1 FROM notification_jobs n JOIN idempotency_keys k ON k.id = n.id
    WHERE k.scope = 'admin_action' AND k.idempotency_key = ? AND n.reservation_id = ? AND n.template_key = 'reservation_time_changed'
  `).bind(revision, id) : db.prepare("SELECT 1 FROM notification_jobs WHERE reservation_id = ? AND template_key = 'reservation_confirmed' LIMIT 1").bind(id);
  return await job.first() ? tell : "none";
};

/** Signals are safe to repeat; a first request cut off after its commit never sent them. */
const kick = ({ c }: AppRequest, id: string, freesOrTakesTime: boolean) =>
  scheduleQueueKicks(c, { google: true, line: true, minimoReservationId: freesOrTakesTime ? id : undefined });

type Change = { id: string; number: string; version: number; seenClashIds?: string[] };

/** Why the booking does not take this operation now. */
const notOffered = (operation: Operation, row: BookingRow, nowMs: number) => {
  if (operation !== "approve") return "invalid_transition";
  // A request nobody answered in time is not one that somebody else has settled. Otherwise it is LINE that is in the way.
  if (row.status === "expired") return "invalid_time";
  if (row.status !== "pending_approval") return "invalid_transition";
  return isAnswerable(row, nowMs) ? "line_not_reachable" : "invalid_time";
};

/** What every change to an existing booking has in common; `apply` runs only for an operation the app may offer now. */
const change = (operation: Operation, apply: (request: AppRequest, change: Change) => Promise<string | null>) => async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request;
  const id = getString({ id: c.req.param("id") }, "id", 128), key = getString(body, "key", 36), { version } = body;
  if (!id || !key || !KEY.test(key) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const number = numberFor(operation, key), revision = operation === "revise" ? number : undefined;
  const previous = async () => revision ? editResult(request, revision) : { id: await settledBy(request, number), reason: undefined };
  const { id: again, reason: refusal } = await previous();
  if (refusal) return fail(request, refusal);
  if (again) {
    if (again !== id) return revision ? fail(request, "idempotency_conflict") : refuse(c, 400, "invalid");
    kick(request, id, operation !== "reject" && operation !== "cancel");
    return succeed(request, id, revision);
  }
  const found = await readBooking(request, id);
  if (!found) return refuse(c, 404, "gone");
  // `revise` is not offered for a customer who is blocked, but the service must say so: here it would read as already done.
  const isOffered = operation in found.can || (operation === "revise" && !!found.can.move);
  const seen = Array.isArray(body.clashes) ? body.clashes.filter((item) => typeof item === "string") : [];
  // Something else sits on that time, and the person was not shown it before deciding.
  if (isOffered && operation === "approve" && found.clashes.some((clash) => !seen.includes(clash.id))) return refuse(c, 409, "overlap", { booking: found.booking, clashes: found.clashes });
  const reason = isOffered ? await apply(request, { id, number, version, seenClashIds: operation === "approve" ? seen : undefined }) : notOffered(operation, found.row, nowMs);
  if (reason === null) return succeed(request, id, revision);
  if (operation === "move") await closeMoves(request, number);
  // The same number may have succeeded in an overlapping request, or before the answer could be built.
  const late = await previous();
  if (late.id === id) {
    if (revision) kick(request, id, true);
    return succeed(request, id, revision);
  }
  return fail(request, revision && late.id ? "idempotency_conflict" : late.reason ?? reason, id);
};

const act = (action: "approve" | "reject" | "cancel") => change(action, async (request, { id, number, version, seenClashIds }) => {
  const { c, db, admin, body } = request;
  const result = await runAdminReservationAction({
    db, env: c.env, admin, reservationId: id, action, seenClashIds,
    request: { idempotencyKey: number, expectedVersion: version, reason: action === "reject" ? getString(body, "reason", REASON_LIMIT) : undefined }
  });
  if (!result.ok) return result.reason;
  if (action === "approve" && !result.replayed && isWorkflowEnabled(c.env)) {
    triggerReservationWorkflow(c, id, result.version);
    scheduleQueueKicks(c, { minimoReservationId: id });
  } else {
    kick(request, id, action === "approve");
  }
  return null;
});

export const approveBooking = act("approve");
export const cancelBooking = act("cancel");
const reject = act("reject");
export const rejectBooking = async (request: AppRequest): Promise<Response> => {
  const { reason } = request.body;
  return reason === undefined || (typeof reason === "string" && reason.length <= REASON_LIMIT) ? await reject(request) : refuse(request.c, 400, "invalid");
};

/**
 * After this no send of the number that has written its row can move the booking: its write needs the row to be "started".
 * One that has not come that far still can (contracts/app-api.md).
 */
const closeMoves = ({ db, admin }: AppRequest, number: string) => {
  const current = adminWriteSnapshot(admin);
  return db.prepare(`
    UPDATE reservation_change_operations SET status = 'not_applied', updated_at = ?
    WHERE actor_id = ? AND idempotency_key >= ? || ':' AND idempotency_key < ? || ';' AND status = 'started' AND ${current.sql}
  `).bind(new Date().toISOString(), admin.id, number, number, ...current.bindings).run();
};

/**
 * The service previews, then commits under a number that ends with the preview's hash, and leaves that number "started"
 * for good if it is cut off in between. So each send commits under a number of its own below the app's. The version
 * check lets only one of them through, and `settledBy` finds the one that did. A refusal is final: it closes the others first.
 */
export const moveBooking = change("move", async (request, { id, number, version }) => {
  const { c, db, admin, body } = request, startAt = getString(body, "start", 40);
  if (!startAt) return "invalid_request";
  const proposal: AdminReschedulePreviewRequest = { contractVersion: RESCHEDULE_PREVIEW_CONTRACT, expectedVersion: version, intent: { kind: "move", startAt } };
  const shared = { db, admin, reservationId: id, featureEnabled: true, direct: false };
  const preview = await previewAdminRescheduleReservation({ ...shared, request: proposal });
  if (!preview.ok) return preview.reason;
  const attempt = crypto.randomUUID().slice(0, 8);
  const result = await commitAdminRescheduleReservation({
    ...shared, check: false,
    request: { ...proposal, previewFingerprint: preview.previewFingerprint, idempotencyKey: `${number}:${attempt}:${await sha256Hex(preview.previewFingerprint)}` }
  });
  if (!result.ok) return result.reason;
  scheduleQueueKicks(c, { google: true, line: true, minimoReservationId: id });
  return null;
});

export const reviseBooking = change("revise", async (request, { id, number, version }) => {
  const { db, admin, body, nowMs } = request, { minutes, quiet } = body;
  const serviceIds = getStringArray(body, "menuIds", 12, 128), startAt = getString(body, "start", 40);
  if (Object.keys(body).some((field) => !["key", "version", "start", "menuIds", "minutes", "quiet"].includes(field)) ||
      !serviceIds || serviceIds.length !== (body.menuIds as unknown[]).length || !startAt || parseStrictIsoOffsetInstantMs(startAt) === null ||
      typeof minutes !== "number" || (quiet !== undefined && typeof quiet !== "boolean")) return "invalid_request";
  const reason = await commitAdminReservationEdit({
    db, admin, nowMs, reservationId: id, idempotencyKey: number, expectedVersion: version, startAt, serviceIds, minutes, quiet
  });
  if (!reason) kick(request, id, true);
  return reason;
});

const transferResult = async (request: AppRequest, id: string, sent = false) => {
  if (!sent) scheduleQueueKicks(request.c, { google: true, minimoReservationId: id });
  const found = await readBooking(request, id);
  return found ? answer(request.c, { ...(sent && { done: true }), booking: found.booking, tell: "none" }) : refuse(request.c, 404, "gone");
};

const transfer = async (request: AppRequest, preview: boolean): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request, { key, version, storeId, start, seen } = body;
  if (!isAppApiEnabled(c.env, "change")) return refuse(c, 404, "off");
  const id = getString({ id: c.req.param("id") }, "id", 128);
  if (!id || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 ||
      typeof storeId !== "string" || !storeId.trim() || storeId.length > 64 ||
      typeof start !== "string" || parseIsoInstantToCanonical(start) !== start ||
      Object.keys(body).length !== (preview ? 3 : 5)) return refuse(c, 400, "invalid");
  if (!preview && (typeof key !== "string" || !KEY.test(key) || typeof seen !== "string" || !/^[0-9a-f]{64}$/.test(seen))) {
    return refuse(c, 400, "invalid");
  }
  const number = preview ? null : numberFor("transfer", key as string);
  const previous = async () => {
    if (!number) return null;
    const saved = await targetFor(request, number, "reservation");
    if (!saved) return null;
    if (saved.reason) return fail(request, saved.reason);
    return saved.id === id ? transferResult(request, id) : refuse(c, 409, "done");
  };
  try {
    if (number && await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");
    const replay = await previous();
    if (replay) return replay;
    const resourceId = await onlyChair(request, storeId);
    if (!resourceId) return refuse(c, 400, "invalid");
    const commit = number ? { idempotencyKey: number, requestHash: await targetHash(request, number, id), seen: seen as string } : undefined;
    const result = await transferReservation({ db, admin, nowMs, reservationId: id, expectedVersion: version, startAt: start, storeId, resourceId, commit });
    if (typeof result === "string") return await previous() ?? await fail(request, result, id);
    return result ? answer(c, result) : await transferResult(request, id);
  } catch (error) {
    console.error("[app-api] transfer failed", { error: errorText(error) });
    return refuse(c, 500, "failed");
  }
};

export const previewTransfer = (request: AppRequest) => transfer(request, true);
export const transferBooking = (request: AppRequest) => transfer(request, false);

/**
 * The booking that a number has made, now or before. The number has it, whatever has happened to it since, and whatever was
 * corrected before sending it again. The app compares it with what it asked for.
 */
export const answerMade = async (request: AppRequest, id: string, customerId: string): Promise<Response> => {
  kick(request, id, true);
  const found = await readBooking(request, id);
  if (found?.booking.customer.id !== customerId) return fail(request, "idempotency_conflict", id);
  return answer(request.c, { booking: found.booking, tell: await toldOf(request, id, found.tell) });
};

/** Only for a customer who is already registered, and only where one chair makes clear which one is meant. */
export const createBooking = async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body } = request;
  const key = getString(body, "key", 36), customerId = getString(body, "customerId", 64), storeId = getString(body, "storeId", 64);
  const serviceIds = getStringArray(body, "menuIds", 12, 128), start = getString(body, "start", 40);
  if (body.quiet !== undefined && typeof body.quiet !== "boolean") return refuse(c, 400, "invalid");
  if (!key || !KEY.test(key) || !customerId || !storeId || !start || parseStrictIsoOffsetInstantMs(start) === null) return refuse(c, 400, "invalid");
  // The helper leaves out what it cannot read, and the booking would come out shorter than what was asked for.
  if (!serviceIds || serviceIds.length !== (body.menuIds as unknown[]).length) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const number = numberFor("create", key), again = await settledBy(request, number);
  if (again) return answerMade(request, again, customerId);

  const resourceId = await onlyChair(request, storeId);
  if (!resourceId) return refuse(c, 400, "invalid");
  const result = await createAdminReservation({
    db, admin, lineChannelId: c.env.LINE_CHANNEL_ID, quiet: body.quiet, now: () => request.nowMs,
    request: { idempotencyKey: number, source: "phone_admin", origin: "walk_in", storeId, serviceIds, resourceId, startAt: start, customerId }
  });
  if (!result.ok) {
    const late = await settledBy(request, number);
    return late ? answerMade(request, late, customerId) : fail(request, result.reason);
  }
  return answerMade(request, result.reservationId, customerId);
};
