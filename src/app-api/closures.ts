import {
  CLOSURE_BOOKINGS, CLOSURE_MINIMO, createClosureStatements, deleteClosureStatements, fetchClosure, parseAdminClosureUpdateRequest,
  type AdminClosureUpdateRequest, type ClosureRow
} from "../admin/settings-closures";
import {
  buildCreateContext, expiredSettingsIdempotencyStatement, isAdminAllowedForStoreSettings, MAX_ID_LENGTH, requireOneChange,
  startedIdempotencyStatement, storeExists, succeededIdempotencyStatement, trimAndCap
} from "../admin/settings-common";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { adminWriteGuard, adminWriteWasRevoked } from "../admin/write-authorization";
import { SLOT_LOCK_INTERVAL_MINUTES } from "../reservations/slot-times";
import { isAppApiEnabled } from "../runtime-config";
import { isRetryableD1Error } from "../outbound-timeout";
import { captureBatchWriteFailure } from "../sentry-helpers";
import { answer, refuse, type AppRequest } from "./auth";
import {
  BLOCKS, BOOKING_COLUMNS, BOOKING_FROM, closuresStatement, ROW_LIMIT, shownRange, subtract, toBlock, toBooking, toClosure,
  type BlockRow, type BookingRow, type DeskClosureRow, type MenuRow
} from "./desk";
import { closureResult, fail, KEY, numberFor, targetFor, targetHash } from "./writes";

const parseClosure = ({ storeId, start, end, label, ...rest }: AppRequest["body"]) => {
  if (Object.keys(rest).some((field) => field !== "key") || (label !== undefined && typeof label !== "string")) return null;
  const fields = parseAdminClosureUpdateRequest({ storeId, startsAt: start, endsAt: end, reason: label });
  const step = SLOT_LOCK_INTERVAL_MINUTES * 60_000;
  if (!fields || fields.startsAt !== start || fields.endsAt !== end || Date.parse(start) % step || Date.parse(end) % step) return null;
  return fields;
};

export const conflictStatements = (db: D1Database, bookings: string, blocks: string, args: (string | number)[], blockArgs = args) => {
  const where = `WHERE ${bookings} ORDER BY r.start_at, r.id LIMIT ${ROW_LIMIT + 1}`;
  return [
    db.prepare(`SELECT ${BOOKING_COLUMNS} ${BOOKING_FROM} ${where}`).bind(...args),
    db.prepare(`SELECT reservation_id, service_id, name_snapshot FROM reservation_services
      WHERE reservation_id IN (SELECT r.id FROM reservations r ${where}) ORDER BY reservation_id, display_order`).bind(...args),
    db.prepare(`${BLOCKS} WHERE ${blocks} ORDER BY b.start_at, b.id LIMIT ${ROW_LIMIT + 1}`).bind(...blockArgs)
  ];
};

export const bookedFailure = ({ c }: AppRequest, [booked, menus, minimo]: D1Result[]) => {
  if (booked.results.length > ROW_LIMIT || minimo.results.length > ROW_LIMIT) return refuse(c, 500, "incomplete");
  if (booked.results.length || minimo.results.length) {
    const bookings = (booked.results as BookingRow[]).map((row) =>
      toBooking(row, (menus.results as MenuRow[]).filter((menu) => menu.reservation_id === row.id), isAppApiEnabled(c.env, "visit")));
    const blocks = (minimo.results as BlockRow[]).map(toBlock);
    return refuse(c, 409, "booked", { bookings, ...(blocks.length && { blocks }) });
  }
  return null;
};

// The database rejects an overlap even if the booking arrived just before the insert.
const createFailure = async (request: AppRequest, { storeId, startsAt, endsAt }: AdminClosureUpdateRequest) => {
  const { c, db } = request;
  const results = await db.batch([
    ...conflictStatements(db, CLOSURE_BOOKINGS, CLOSURE_MINIMO, [storeId, endsAt, startsAt], [storeId, endsAt, startsAt, endsAt, startsAt]),
    closuresStatement(db, startsAt, endsAt, storeId)
  ]);
  const booked = bookedFailure(request, results);
  if (booked) return booked;
  const closed = results[3];
  if (closed.results.length > ROW_LIMIT) return refuse(c, 500, "incomplete");
  const closures = (closed.results as DeskClosureRow[]).map(toClosure);
  const gaps = subtract([[Date.parse(startsAt), Date.parse(endsAt)]], closures.map(({ start, end }) => [Date.parse(start), Date.parse(end)]));
  return gaps.length ? null : refuse(c, 409, "covered", { closures });
};

const cancelFailure = async ({ c, db }: AppRequest, before: ClosureRow) => {
  const row = await fetchClosure(db, before.id);
  if (!row) return refuse(c, 409, "done");
  if (row.source !== "admin" || row.external_block_id !== null) return refuse(c, 409, "linked");
  if (row.store_id !== before.store_id || row.starts_at !== before.starts_at || row.ends_at !== before.ends_at || row.reason !== before.reason) {
    return refuse(c, 409, "changed", { closure: toClosure(row) });
  }
  return null;
};

const changeClosure = async (request: AppRequest, operation: "close" | "reopen"): Promise<Response> => {
  const { c, db, body, admin, nowMs } = request, { key } = body;
  const fields = operation === "close" ? parseClosure(body) : null;
  const id = operation === "close" ? crypto.randomUUID() : trimAndCap(c.req.param("id"), MAX_ID_LENGTH);
  if (typeof key !== "string" || !KEY.test(key) || !id || (operation === "close" ? !fields : Object.keys(body).length !== 1)) {
    return refuse(c, 400, "invalid");
  }
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");
  const number = numberFor(operation, key);
  const previous = async () => {
    const result = await targetFor(request, number, "store_closure");
    if (!result) return null;
    if (result.id === undefined) return fail(request, result.reason);
    if (!fields && result.id !== id) return refuse(c, 409, "done");
    const saved = await closureResult(request, operation, result.id);
    if (fields) {
      // A hard delete leaves the original shop only in the creation audit.
      const store = saved.closure?.storeId ?? (await db.prepare(`
        SELECT CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.storeId') END AS store FROM audit_logs
        WHERE action = 'settings.closures.create' AND target_type = 'store_closure' AND target_id = ?
      `).bind(result.id).first<{ store: string | null }>())?.store;
      if (store !== fields.storeId) return refuse(c, 409, "done");
    }
    return answer(c, saved);
  };

  try {
    const again = await previous();
    if (again) return again;
    const { nowIso, expiresAt, idempotencyId } = buildCreateContext(() => nowMs);
    const current = fields ? null : await fetchClosure(db, id);
    const storeId = fields?.storeId ?? current?.store_id;
    if (!storeId) return await previous() ?? refuse(c, 409, "done");
    if (!isAdminAllowedForStoreSettings(admin, storeId)) return refuse(c, 403, "forbidden");
    if (fields) {
      const { from, to } = shownRange(nowMs);
      if (fields.startsAt < from || fields.endsAt > to || !await storeExists(db, storeId)) return refuse(c, 400, "invalid");
      if (fields.endsAt <= nowIso) return refuse(c, 400, "closed");
    }

    const requestHash = await targetHash(request, number, id);
    try {
      await db.batch([
        adminWriteGuard(db, admin),
        expiredSettingsIdempotencyStatement({ db, key: number, requestHash, targetType: "store_closure", nowIso }),
        startedIdempotencyStatement({ db, id: idempotencyId, key: number, requestHash, expiresAt, nowIso }),
        ...(fields ? createClosureStatements(db, admin, id, fields, nowIso) : deleteClosureStatements(db, admin, current!, nowIso)),
        requireOneChange(db, nowIso),
        succeededIdempotencyStatement({ db, idempotencyId, targetType: "store_closure", targetId: id, nowIso }),
        requireOneChange(db, nowIso)
      ]);
    } catch (error) {
      if (await adminWriteWasRevoked(db, admin, error)) return await fail(request, "forbidden");
      const replay = await previous();
      if (replay) return replay;
      const failure = fields ? await createFailure(request, fields) : await cancelFailure(request, current!);
      if (failure) return failure;
      throw error;
    }
    return answer(c, await closureResult(request, operation, id));
  } catch (error) {
    // A database error can quote what the operator typed. Only a passing D1 fault keeps its own text, to be told apart.
    captureBatchWriteFailure(isRetryableD1Error(error) ? error : new Error("Closure write failed"),
      { component: "app-api", op: "request_failed", helper: operation });
    return refuse(c, 500, "failed");
  }
};

export const createClosure = (request: AppRequest) => changeClosure(request, "close");
export const cancelClosure = (request: AppRequest) => changeClosure(request, "reopen");
