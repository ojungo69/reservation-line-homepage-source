import type { ContentfulStatusCode } from "hono/utils/http-status";
import { createAdminReservation } from "../admin/reservation-create";
import {
  commitAdminRescheduleReservation, previewAdminRescheduleReservation, RESCHEDULE_PREVIEW_CONTRACT, type AdminReschedulePreviewRequest
} from "../admin/reservation-reschedule";
import { runAdminReservationAction } from "../admin/reservations";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { sha256Hex } from "../crypto-utils";
import { getString, getStringArray, scheduleQueueKicks, triggerReservationWorkflow } from "../routes/shared";
import { isWorkflowEnabled } from "../runtime-config";
import { answer, refuse, type AppRequest } from "./auth";
import { isAnswerable, readBooking, type Operation } from "./bookings";

// Every write carries one number per press of a button. When no answer comes back the app sends the same thing again,
// so a number that already did its work must say so, whatever has happened to the booking since.

const KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The number as it is stored. With the operation in it, a number cannot report another operation's success. */
const numberFor = (operation: Operation | "create", key: string) => `app:${operation}:${key}`;
const REASON_LIMIT = 300;

const REFUSALS: Record<string, readonly [ContentfulStatusCode, string]> = {
  stale_snapshot: [409, "changed"], version_conflict: [409, "changed"], preview_stale: [409, "changed"],
  invalid_transition: [409, "done"], idempotency_conflict: [409, "done"],
  slot_unavailable: [409, "taken"], customer_time_conflict: [409, "double"], customer_blocked: [409, "blocked"],
  line_not_reachable: [409, "no_line"], line_check_unavailable: [503, "line_unsure"], idempotency_in_progress: [503, "running"],
  outside_business_hours: [400, "closed"], store_closed: [400, "closed"], invalid_time: [400, "closed"],
  not_found: [404, "gone"], forbidden: [403, "forbidden"], write_failed: [500, "failed"], missing_database: [500, "failed"]
};

const succeed = async (request: AppRequest, id: string): Promise<Response> => {
  const found = await readBooking(request, id);
  return found ? answer(request.c, { booking: found.booking, tell: found.tell }) : refuse(request.c, 404, "gone");
};

/** Tells the app why, with the booking as it is now when there is one. */
const fail = async (request: AppRequest, reason: string, id?: string): Promise<Response> => {
  const { c, db, deviceId } = request;
  const [status, error] = REFUSALS[reason] ?? [400, "invalid"];
  if (error === "forbidden") {
    const device = await db.prepare("SELECT stopped_at FROM app_devices WHERE id = ?").bind(deviceId).first<{ stopped_at: string | null }>();
    if (!device || device.stopped_at) return refuse(c, 401, "stopped");
  }
  const found = id ? await readBooking(request, id) : null;
  return refuse(c, status, error, found ? { booking: found.booking } : undefined);
};

/** The booking this number has already produced or changed. */
const settledBy = async ({ db, admin }: AppRequest, number: string): Promise<string | undefined> => {
  const row = await db.prepare(`
    SELECT target_id FROM idempotency_keys WHERE scope = 'admin_action' AND idempotency_key = ?1 AND status = 'succeeded'
    UNION ALL
    SELECT reservation_id FROM reservation_change_operations
    WHERE actor_id = ?2 AND idempotency_key >= ?1 || ':' AND idempotency_key < ?1 || ';' AND status = 'succeeded'
  `).bind(number, admin.id).first<{ target_id: string }>();
  return row?.target_id;
};

const OPERATIONS = ["approve", "reject", "move", "cancel", "create"] as const;

/**
 * What became of a number whose answer never arrived. The booking alone cannot tell: someone else may have changed it
 * since, or made one just like it. Only reads; the app asks once its last request can no longer be on its way.
 */
export const readSent = async (request: AppRequest): Promise<Response> => {
  const { c } = request, operation = OPERATIONS.find((name) => name === c.req.param("operation")), key = c.req.param("key") ?? "";
  if (!operation || !KEY.test(key)) return refuse(c, 400, "invalid");
  const id = await settledBy(request, numberFor(operation, key));
  if (!id) return answer(c, { done: false });
  const found = await readBooking(request, id);
  return found ? answer(c, { done: true, booking: found.booking, tell: found.tell }) : refuse(c, 404, "gone");
};

/** Signals are safe to repeat; a first request cut off after its commit never sent them. */
const kick = ({ c }: AppRequest, id: string, freesOrTakesTime: boolean) =>
  scheduleQueueKicks(c, { google: true, line: true, minimoReservationId: freesOrTakesTime ? id : undefined });

type Change = { id: string; number: string; version: number };

/** What every change to an existing booking has in common; `apply` runs only for an operation the app may offer now. */
const change = (operation: Operation, apply: (request: AppRequest, change: Change) => Promise<string | null>) => async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request;
  const id = getString({ id: c.req.param("id") }, "id", 128), key = getString(body, "key", 36), { version } = body;
  if (!id || !key || !KEY.test(key) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const number = numberFor(operation, key), again = await settledBy(request, number);
  if (again) {
    if (again !== id) return refuse(c, 400, "invalid");
    kick(request, id, operation !== "reject" && operation !== "cancel");
    return succeed(request, id);
  }
  const found = await readBooking(request, id);
  if (!found) return refuse(c, 404, "gone");
  if (!(operation in found.can)) {
    // A request nobody answered in time is not one that somebody else has settled. Otherwise it is LINE that is in the way.
    const { status } = found.row, late = status === "expired" || (status === "pending_approval" && !isAnswerable(found.row, nowMs));
    return fail(request, operation !== "approve" ? "invalid_transition" : late ? "invalid_time" : status === "pending_approval" ? "line_not_reachable" : "invalid_transition", id);
  }
  // Something else sits on that time, and the person was not shown it before deciding.
  const seen: unknown[] = Array.isArray(body.clashes) ? body.clashes : [];
  if (operation === "approve" && found.clashes.some((clash) => !seen.includes(clash.id))) return refuse(c, 409, "overlap", { booking: found.booking, clashes: found.clashes });
  const reason = await apply(request, { id, number, version });
  // The same number may have succeeded in an overlapping request, or before the answer could be built.
  return reason === null || await settledBy(request, number) === id ? succeed(request, id) : fail(request, reason, id);
};

const act = (action: "approve" | "reject" | "cancel") => change(action, async (request, { id, number, version }) => {
  const { c, db, admin, body } = request;
  const result = await runAdminReservationAction({
    db, env: c.env, admin, reservationId: id, action,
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
  return reason === undefined || (typeof reason === "string" && reason.length <= REASON_LIMIT) ? reject(request) : refuse(request.c, 400, "invalid");
};

/** After this no send of the number that is still running can move the booking: its write needs the row to be "started". */
const closeMoves = ({ db, admin }: AppRequest, number: string) => db.prepare(`
  UPDATE reservation_change_operations SET status = 'not_applied', updated_at = ?3
  WHERE actor_id = ?2 AND idempotency_key >= ?1 || ':' AND idempotency_key < ?1 || ';' AND status = 'started'
`).bind(number, admin.id, new Date().toISOString()).run();

/**
 * The service previews, then commits under a number that ends with the preview's hash, and leaves that number "started"
 * for good if it is cut off in between. So each send commits under a number of its own below the app's. The version
 * check lets only one of them through, and `settledBy` finds the one that did. A refusal is final: it closes the others first.
 */
export const moveBooking = change("move", async (request, change) => {
  const reason = await tryMove(request, change);
  if (reason !== null) await closeMoves(request, change.number);
  return reason;
});

const tryMove = async (request: AppRequest, { id, number, version }: Change): Promise<string | null> => {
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
};

/** Only for a customer who is already registered, and only where one chair makes clear which one is meant. */
export const createBooking = async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body } = request;
  const key = getString(body, "key", 36), customerId = getString(body, "customerId", 64), storeId = getString(body, "storeId", 64);
  const serviceIds = getStringArray(body, "menuIds", 12, 128), start = getString(body, "start", 40);
  if (!key || !KEY.test(key) || !customerId || !storeId || !serviceIds || !start || Number.isNaN(Date.parse(start))) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const answerAgain = async (id: string) => {
    const found = await readBooking(request, id);
    // The draft was corrected and sent again under its number, but the first one had gone in.
    const same = found?.booking.customer.id === customerId && found.booking.storeId === storeId && Date.parse(found.booking.start) === Date.parse(start)
      && found.booking.menus.map((menu) => menu.id).sort().join() === [...serviceIds].sort().join();
    if (!same) return fail(request, "idempotency_conflict", id);
    kick(request, id, true);
    return succeed(request, id);
  };
  const number = numberFor("create", key), again = await settledBy(request, number);
  if (again) return answerAgain(again);

  const { results: chairs } = await db.prepare("SELECT id FROM store_resources WHERE store_id = ? AND active = 1 LIMIT 2").bind(storeId).all<{ id: string }>();
  if (chairs.length !== 1) return refuse(c, 400, "invalid");
  const result = await createAdminReservation({
    db, admin, lineChannelId: c.env.LINE_CHANNEL_ID,
    request: { idempotencyKey: number, source: "phone_admin", origin: "walk_in", storeId, serviceIds, resourceId: chairs[0].id, startAt: start, customerId }
  });
  if (!result.ok) {
    const late = await settledBy(request, number);
    return late ? answerAgain(late) : fail(request, result.reason);
  }
  kick(request, result.reservationId, true);
  return succeed(request, result.reservationId);
};
