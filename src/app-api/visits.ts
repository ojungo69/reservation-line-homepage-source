import { cancellationFeeStatements, RECEIPT_FOR_UNDO_SQL } from "../admin/cancellation-fees";
import { ACTION_TO_EVENT, attendanceStatements, listUnpaidCancellationFees, type AttendanceAction } from "../admin/reservations";
import {
  buildCreateContext, expiredSettingsIdempotencyStatement, requireOneChange, startedIdempotencyStatement, succeededIdempotencyStatement
} from "../admin/settings-common";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { readTreatmentNotes, visitNoteStatements } from "../admin/visit-notes";
import { adminWriteGuard, adminWriteWasRevoked } from "../admin/write-authorization";
import { trackEvent } from "../analytics/metrics";
import { isBookingCatalogGuardError, RESERVATION_INTERVAL_MINUTES } from "../reservations/slot-times";
import { getString, isObject, scheduleQueueKicks } from "../routes/shared";
import { isRetryableD1Error } from "../outbound-timeout";
import { captureBatchWriteFailure } from "../sentry-helpers";
import { answer, refuse, type AppRequest } from "./auth";
import { readBooking, visitResult, type VisitOperation } from "./bookings";
import { fail, KEY, numberFor, targetFor, targetHash } from "./writes";

const instant = (value: unknown): value is string =>
  typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export const searchFees = async ({ c, db, admin, body }: AppRequest) => {
  const { after } = body;
  if (Array.isArray(body) || Object.keys(body).some((field) => field !== "after") || (after !== undefined &&
    (!isObject(after) || Object.keys(after).length !== 2 || !instant(after.unpaidAt) || !getString(after, "id", 128)))) {
    return refuse(c, 400, "invalid");
  }
  try {
    const { reservations, truncated } = await listUnpaidCancellationFees({
      db, admin, after: after ? { unpaidAt: after.unpaidAt as string, id: after.id as string } : null
    });
    const items = reservations.map((row) => ({
      bookingId: row.id, version: row.version, storeId: row.storeId, start: row.startAt,
      end: new Date(Date.parse(row.endAt) - RESERVATION_INTERVAL_MINUTES * 60_000).toISOString(),
      customer: { id: row.customerId, name: row.customerDisplayName }, menus: JSON.parse(row.menus!),
      fee: { version: row.feeVersion, unpaidAt: row.cancellationFeeUnpaidAt, receivedAt: null, state: "unpaid" },
      canReceive: row.status === "no_show"
    }));
    const last = items.at(-1);
    return answer(c, { items, next: truncated && last ? { unpaidAt: last.fee.unpaidAt, id: last.bookingId } : null });
  } catch {
    return refuse(c, 500, "failed");
  }
};

const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const parseChange = (operation: VisitOperation, body: AppRequest["body"]) => {
  const { key, version, feeVersion, action, unpaidAt, receiptId } = body;
  if (typeof key !== "string" || !KEY.test(key) || !positive(version)) return null;
  if (operation === "visit_note") {
    const visitId = getString(body, "visitId", 128);
    const notes = readTreatmentNotes({ treatmentNotes: body.note, expectedTreatmentNotes: body.expected });
    return Object.keys(body).length === 5 && visitId && notes.ok && (notes.expected?.length ?? 0) <= 2000
      ? { operation, key, version, visitId, notes } : null;
  }
  if (!positive(feeVersion) || Object.keys(body).length !== 4) return null;
  if (operation === "attendance") {
    const actions: AttendanceAction[] = ["complete", "no-show", "correct-no-show", "restore-completed"];
    const choice = actions.find((item) => item === action);
    return choice ? { operation, key, version, feeVersion, action: choice } : null;
  }
  if (operation === "receive") return instant(unpaidAt) ? { operation, key, version, feeVersion, unpaidAt } : null;
  return typeof receiptId === "string" && KEY.test(receiptId) ? { operation, key, version, feeVersion, receiptId } : null;
};

type Change = NonNullable<ReturnType<typeof parseChange>>;
type Found = NonNullable<Awaited<ReturnType<typeof readBooking>>>;

const refusal = ({ c, nowMs }: AppRequest, change: Change, found: Found) => {
  const { booking, attendance, attendanceActions, fee, visit } = found;
  const extra = { booking, attendance, fee, ...(change.operation === "visit_note" && { visit }) };
  const stale = change.version !== booking.version;
  if (change.operation === "undo_receipt") {
    if (stale || change.feeVersion !== fee.version || !found.receipt) return refuse(c, 409, "receipt_changed");
  } else if (stale) {
    return refuse(c, 409, "changed", extra);
  } else if (change.operation === "visit_note") {
    if (found.row.status !== "completed") return refuse(c, 409, "no_visit");
    if (!visit || visit.id !== change.visitId) return refuse(c, 404, "gone");
    if (!found.canWriteNote) return refuse(c, 400, "closed");
    if (change.notes.expected !== visit.note) return refuse(c, 409, "changed", extra);
  } else {
    if (change.operation === "receive" && !found.canReceive) return refuse(c, 409, fee.state === "received" ? "done" : "changed", extra);
    if (change.feeVersion !== fee.version || (change.operation === "receive" && change.unpaidAt !== fee.unpaidAt)) {
      return refuse(c, 409, "changed", extra);
    }
    if (change.operation === "attendance" && !attendanceActions.includes(change.action)) {
      const came = change.action === "complete" || change.action === "restore-completed";
      if (nowMs < Date.parse(came ? booking.end : booking.start)) return refuse(c, 400, "closed");
      if (found.row.visit_conflict) return refuse(c, 409, "changed", extra);
      return refuse(c, 409, "done", extra);
    }
  }
  return null;
};

const changeVisit = async (request: AppRequest, operation: VisitOperation): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request, id = getString({ id: c.req.param("id") }, "id", 128);
  const change = parseChange(operation, body);
  if (!id || !change) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");
  const number = numberFor(operation, change.key);
  const success = (auditId: string) => {
    if (operation === "attendance") scheduleQueueKicks(c, { google: true, line: true });
    return visitResult(request, operation, id, auditId);
  };
  const previous = async () => {
    const saved = await targetFor(request, number, "reservation");
    if (!saved) return null;
    if (saved.reason) return fail(request, saved.reason);
    return saved.id === id ? success(saved.auditId) : refuse(c, 409, "done");
  };
  try {
    const again = await previous();
    if (again) return again;
    const found = await readBooking(request, id, operation === "visit_note");
    if (!found) return refuse(c, 404, "gone");
    const denied = refusal(request, change, found);
    if (denied) return await previous() ?? denied;
    const { nowIso, expiresAt, idempotencyId: auditId } = buildCreateContext(() => nowMs);
    const requestHash = await targetHash(request, number, id);
    const { row } = found;
    const statements = change.operation === "attendance"
      ? attendanceStatements(db, admin, row, change.action, { auditId, nowIso, feeVersion: change.feeVersion, unpaidAt: row.unpaid_at, visitId: row.visit_id })
      : change.operation === "visit_note"
        ? visitNoteStatements(db, admin, row.customer_id, change.visitId, change.notes, { id, version: change.version, storeId: row.store_id, nowIso, auditId })
        : cancellationFeeStatements(db, admin, id, change.operation === "undo_receipt", nowIso, {
          auditId, version: change.version, feeVersion: change.feeVersion,
          unpaidAt: change.operation === "receive" ? change.unpaidAt : found.receipt!.unpaidAt,
          receiptId: change.operation === "receive" ? auditId : change.receiptId
        });
    try {
      await db.batch([
        adminWriteGuard(db, admin),
        expiredSettingsIdempotencyStatement({ db, key: number, requestHash, targetType: "reservation", nowIso }),
        startedIdempotencyStatement({ db, id: auditId, key: number, requestHash, expiresAt, nowIso }),
        ...statements,
        requireOneChange(db, nowIso),
        succeededIdempotencyStatement({ db, idempotencyId: auditId, targetType: "reservation", targetId: id, nowIso }),
        requireOneChange(db, nowIso)
      ]);
    } catch (error) {
      if (await adminWriteWasRevoked(db, admin, error)) return await fail(request, "forbidden");
      const replay = await previous();
      if (replay) return replay;
      const current = await readBooking(request, id, operation === "visit_note");
      if (!current) return refuse(c, 404, "gone");
      const conflict = refusal(request, change, current);
      if (conflict) return conflict;
      if (change.operation === "undo_receipt" && isBookingCatalogGuardError(error)) {
        const receipt = await db.prepare(`SELECT 1 FROM reservations WHERE id = ? AND EXISTS (${RECEIPT_FOR_UNDO_SQL})`)
          .bind(id, change.receiptId, admin.id, change.feeVersion, found.receipt!.unpaidAt, nowIso).first();
        if (!receipt) return refuse(c, 409, "receipt_changed");
      }
      const after = current.row;
      if (row.customer_id !== after.customer_id || row.store_id !== after.store_id || row.start_at !== after.start_at ||
          row.visit_id !== after.visit_id || row.end_at !== after.end_at || row.checked_in_at !== after.checked_in_at || row.unpaid_at !== after.unpaid_at) {
        const { booking, attendance, fee, visit } = current;
        return refuse(c, 409, "changed", { booking, attendance, fee, ...(operation === "visit_note" && { visit }) });
      }
      throw error;
    }
    if (change.operation === "attendance") {
      trackEvent(c.env, { type: ACTION_TO_EVENT[change.action], storeId: row.store_id, source: "admin", environment: c.env.ENVIRONMENT ?? "local" });
    }
    return await success(auditId);
  } catch (error) {
    // A database error can quote what the operator typed. Only a passing D1 fault keeps its own text, to be told apart.
    captureBatchWriteFailure(isRetryableD1Error(error) ? error : new Error("Visit write failed"),
      { component: "app-api", op: "request_failed", helper: operation });
    return refuse(c, 500, "failed");
  }
};

export const recordAttendance = (request: AppRequest) => changeVisit(request, "attendance");
export const writeVisitNote = (request: AppRequest) => changeVisit(request, "visit_note");
export const receiveFee = (request: AppRequest) => changeVisit(request, "receive");
export const undoReceipt = (request: AppRequest) => changeVisit(request, "undo_receipt");
