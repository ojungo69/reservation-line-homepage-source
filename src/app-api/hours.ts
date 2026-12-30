import {
  businessHoursAudit, businessHoursStatement, insertBusinessHour, MULTIPLE_HOURS, validateHoursRow, weekdayHours,
  type BusinessHourRow, type StoredHour
} from "../admin/settings-business-hours";
import { ACTIVE_BOOKINGS, ACTIVE_MINIMO } from "../admin/settings-closures";
import {
  buildCreateContext, expiredSettingsIdempotencyStatement, isAdminAllowedForStoreSettings, requireOneChange,
  startedIdempotencyStatement, storeExists, succeededIdempotencyStatement
} from "../admin/settings-common";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { jstDayRangeFromKey } from "../admin/shared";
import { adminWriteGuard, adminWriteWasRevoked } from "../admin/write-authorization";
import { errorText } from "../logging";
import { getStoreLocalParts } from "../reservations/business-hours";
import { FILTER_ID_RE, isObject } from "../routes/shared";
import { answer, refuse, type AppRequest } from "./auth";
import { bookedFailure, conflictStatements } from "./closures";
import { closuresStatement, ROW_LIMIT, toClosure, type DeskClosureRow } from "./desk";
import { fail, hoursResult, KEY, numberFor, targetFor, targetHash } from "./writes";

type Window = Omit<BusinessHourRow, "weekday">;

export const readHours = async ({ c, db, body }: AppRequest) => {
  const storeId = c.req.param("id") ?? "";
  const day = typeof body.date === "string" && jstDayRangeFromKey(body.date);
  if (!FILTER_ID_RE.test(storeId) || !day || Object.keys(body).length !== 1) return refuse(c, 400, "invalid");
  try {
    if (!await storeExists(db, storeId)) return refuse(c, 404, "gone");
    const [hours, closed] = await db.batch([
      businessHoursStatement(db, storeId), closuresStatement(db, day.startAt, day.endAt, storeId)
    ]);
    if (closed.results.length > ROW_LIMIT) return refuse(c, 500, "incomplete");
    const week = Array.from({ length: 7 }, (_, weekday) => weekdayHours(hours.results as StoredHour[], weekday));
    return answer(c, { week, override: null, closures: (closed.results as DeskClosureRow[]).map(toClosure) });
  } catch (error) {
    console.error("[app-api] hours read failed", { error: errorText(error) });
    return refuse(c, 500, "failed");
  }
};

const parseWindow = (value: unknown, weekday: unknown) => {
  if (!isObject(value) || Object.keys(value).length !== 3) return null;
  const row = { ...value, weekday };
  return validateHoursRow(row) ? null : row as BusinessHourRow;
};

const bookings = `${ACTIVE_BOOKINGS} AND r.end_at > ?`, blocks = `${ACTIVE_MINIMO} AND b.end_at > ?`;
const times = "SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)";

// D1 cannot apply IANA zone rules. Only exact intervals checked in this timezone may pass the update.
const checkHours = async (db: D1Database, storeId: string, nowIso: string, before: Window, after: BusinessHourRow) => {
  const { results } = await db.prepare(`
    SELECT s.timezone, t.start_at, t.end_at FROM stores s LEFT JOIN (
      SELECT r.start_at, r.end_at FROM reservations r WHERE ${bookings}
      UNION SELECT b.start_at, b.end_at FROM external_blocks b WHERE ${blocks}
    ) t ON 1 WHERE s.id = ? ORDER BY t.start_at, t.end_at
  `).bind(storeId, nowIso, storeId, nowIso, storeId).all<{ timezone: string; start_at: string | null; end_at: string | null }>();
  const safe: string[][] = [], displaced: string[][] = [];
  for (const { timezone, start_at, end_at } of results) {
    if (!start_at || !end_at) continue;
    const endAt = new Date(end_at);
    const start = getStoreLocalParts(new Date(start_at), timezone), end = getStoreLocalParts(endAt, timezone);
    const release = end.time + endAt.toISOString().slice(16, 23);
    const fits = (window: Window) => !window.closed && start.time >= window.opensAt && release <= window.closesAt + ":00.000";
    const moved = start.weekday === after.weekday && start.dateKey === end.dateKey && fits(before) && !fits(after);
    (moved ? displaced : safe).push([start_at, end_at]);
  }
  return { timezone: results[0].timezone, safe: JSON.stringify(safe), displaced };
};

export const setHours = async (request: AppRequest) => {
  const { c, db, admin, body, nowMs } = request, { key, was } = body;
  const storeId = c.req.param("id") ?? "", after = parseWindow(body.set, body.weekday);
  if (!FILTER_ID_RE.test(storeId) || Object.keys(body).length !== 4 || typeof key !== "string" || !KEY.test(key) ||
      !after || !Array.isArray(was) || !was.every((row) => parseWindow(row, body.weekday))) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");
  const { weekday } = after, before: Window | undefined = was[0];
  const number = numberFor("hours", key), targetId = `${storeId}:${weekday}`, targetType = "store_business_hours";
  const previous = async () => {
    const saved = await targetFor(request, number, targetType);
    if (!saved) return null;
    if (saved.id === undefined) return fail(request, saved.reason);
    if (saved.id !== targetId) return refuse(c, 409, "done");
    return answer(c, await hoursResult(request, targetId));
  };

  try {
    const again = await previous();
    if (again) return again;
    if (!isAdminAllowedForStoreSettings(admin, storeId)) return refuse(c, 403, "forbidden");
    if (!await storeExists(db, storeId)) return refuse(c, 404, "gone");
    if (after.closed && before) {
      after.opensAt = before.opensAt;
      after.closesAt = before.closesAt;
    }
    const { nowIso, expiresAt, idempotencyId } = buildCreateContext(() => nowMs);
    const claim = { db, key: number, requestHash: await targetHash(request, number, targetId), nowIso };
    const check = () => before && !before.closed && (after.closed || after.opensAt > before.opensAt || after.closesAt < before.closesAt)
      ? checkHours(db, storeId, nowIso, before, after) : null;
    let checked = await check();
    for (let attempt = 0; ; attempt++) {
      const args = checked ? [storeId, nowIso, checked.safe] : [];
      const change = before ? db.prepare(`
        UPDATE store_business_hours SET opens_at = ?, closes_at = ?, active = ?
        WHERE changes() = 1 AND store_id = ? AND weekday = ? AND opens_at = ? AND closes_at = ? AND active = ?
          AND ? = 1 AND weekday NOT IN (${MULTIPLE_HOURS})
          ${checked ? `AND (SELECT timezone FROM stores WHERE id = ?) = ?
            AND NOT EXISTS (SELECT 1 FROM reservations r WHERE ${bookings} AND (r.start_at, r.end_at) NOT IN (${times}))
            AND NOT EXISTS (SELECT 1 FROM external_blocks b WHERE ${blocks} AND (b.start_at, b.end_at) NOT IN (${times}))` : ""}
      `).bind(after.opensAt, after.closesAt, Number(!after.closed), storeId, weekday, before.opensAt, before.closesAt,
        Number(!before.closed), was.length, storeId, ...(checked ? [storeId, checked.timezone, ...args, ...args] : []))
        : insertBusinessHour({ db, actor: admin, storeId }, after);
      try {
        await db.batch([
          adminWriteGuard(db, admin),
          expiredSettingsIdempotencyStatement({ ...claim, targetType }),
          startedIdempotencyStatement({ ...claim, id: idempotencyId, expiresAt }),
          change,
          businessHoursAudit({ db, actor: admin, storeId, hours: [after] }, was.map((row) => ({ ...row, weekday })), nowIso),
          requireOneChange(db, nowIso),
          succeededIdempotencyStatement({ db, idempotencyId, targetType, targetId, nowIso }),
          requireOneChange(db, nowIso)
        ]);
        break;
      } catch (error) {
        if (await adminWriteWasRevoked(db, admin, error)) return await fail(request, "forbidden");
        const replay = await previous();
        if (replay) return replay;
        const { current } = await hoursResult(request, targetId);
        if (current.length > 1) return refuse(c, 409, "multiple", { current });
        if (current.length !== was.length || current.some((row) => row.opensAt !== before?.opensAt ||
            row.closesAt !== before.closesAt || row.closed !== before.closed)) return refuse(c, 409, "changed", { current });
        const latest = await check();
        if (checked && latest) {
          if (latest.timezone !== checked.timezone) return refuse(c, 409, "changed", { current });
          if (latest.displaced.length) {
            const booked = bookedFailure(request, await db.batch(conflictStatements(db,
              `${bookings} AND (r.start_at, r.end_at) IN (${times})`, `${blocks} AND (b.start_at, b.end_at) IN (${times})`,
              [storeId, nowIso, JSON.stringify(latest.displaced)])));
            if (booked) return booked;
          }
          if (attempt === 0 && latest.safe !== checked.safe) {
            checked = latest;
            continue;
          }
        }
        console.error("[app-api] hours write failed", { error: errorText(error) });
        return refuse(c, 500, "failed");
      }
    }
    return answer(c, await hoursResult(request, targetId));
  } catch (error) {
    console.error("[app-api] setting hours failed", { error: errorText(error) });
    return refuse(c, 500, "failed");
  }
};
