import { getAvailableSlots, type AvailableSlot } from "../admin/operations";
import { parseIsoInstantToCanonical } from "../admin/parse-iso-instant";
import { fetchBookingContext, getCustomerById, isBookingBlocked, reservationStatements } from "../admin/reservation-create";
import { isNonEmptyString, parseStartAt } from "../admin/reservation-time-utils";
import { buildCreateContext, expiredSettingsIdempotencyStatement, requireOneChange, sha256Hex, startedIdempotencyStatement, succeededIdempotencyStatement } from "../admin/settings-common";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { jstDayRange, ONLY_CHAIR_SQL, UNIQUE_LINE_ID } from "../admin/shared";
import { actingDevice, adminWriteGuard, adminWriteWasRevoked } from "../admin/write-authorization";
import { getLineMonthlySoftCap, jstYearMonth } from "../line/quota";
import { errorText } from "../logging";
import { getStoreLocalParts, OPEN_BOOKING_WINDOW_SQL, openBookingWindowBindings } from "../reservations/business-hours";
import { zonedTimeToUtc } from "../reservations/public-options";
import { generateSlotTimes, MAX_SERVICE_SELECTIONS, RESERVATION_INTERVAL_MINUTES, SLOT_LOCK_INTERVAL_MINUTES } from "../reservations/slot-times";
import { getStringArray, isObject, scheduleQueueKicks } from "../routes/shared";
import { isAppApiEnabled } from "../runtime-config";
import { answer, refuse, type AppRequest } from "./auth";
import { readDelivery, tellFor } from "./tell";
import { fail, KEY, numberFor, onlyChair, seriesResult, targetFor, targetHash } from "./writes";

const DAY = 86_400_000;
const instant = (value: unknown): value is string =>
  typeof value === "string" && parseIsoInstantToCanonical(value) === value && !!parseStartAt(value, SLOT_LOCK_INTERVAL_MINUTES);

const inRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && value % 1 === 0 && value >= min && value <= max;

const parseSeries = (body: AppRequest["body"], preview: boolean) => {
  const { customerId, storeId, first, weeks, count, changes = [], quiet = false, key, seen } = body;
  const fields = ["customerId", "storeId", "menuIds", "first", "weeks", "count", "changes", "quiet"];
  if (!preview) fields.push("key", "seen");
  const serviceIds = getStringArray(body, "menuIds", MAX_SERVICE_SELECTIONS, 128);
  if (Object.keys(body).some((field) => !fields.includes(field)) || !isNonEmptyString(customerId, 64) || !isNonEmptyString(storeId, 64) ||
      !serviceIds || serviceIds.length !== (body.menuIds as unknown[]).length || !instant(first) || typeof quiet !== "boolean" ||
      !inRange(weeks, 1, 8) || !inRange(count, 2, 4) || !Array.isArray(changes)) return null;
  if (!preview && (typeof key !== "string" || !KEY.test(key) || typeof seen !== "string" || !/^[0-9a-f]{64}$/.test(seen))) return null;

  const replacements = new Map<number, string>();
  for (const change of changes) {
    if (!isObject(change) || Object.keys(change).length !== 2 || !instant(change.start)) return null;
    const { index } = change;
    if (!inRange(index, 1, count) || replacements.has(index)) return null;
    replacements.set(index, change.start);
  }
  const starts = Array.from({ length: count }, (_, i) => replacements.get(i + 1) ?? new Date(Date.parse(first) + i * weeks * 7 * DAY).toISOString());
  return { customerId, storeId, serviceIds, starts, quiet, number: preview ? null : numberFor("series", key as string), seen };
};

type Series = NonNullable<ReturnType<typeof parseSeries>>;

const availability = async ({ db, nowMs }: AppRequest, { storeId, customerId, starts }: Series,
  resourceId: string, phoneHash: string | null, duration: number, until: string, timezone: string) => {
  const days = new Map<string, Promise<AvailableSlot[]>>();
  const slots = (date: string) => {
    if (!days.has(date)) days.set(date, getAvailableSlots({
      db, storeId, resourceId, customerId, date, durationMinutes: duration - RESERVATION_INTERVAL_MINUTES, series: { phoneHash, nowMs, timezone }
    }).then((result) => {
      if (!result.ok) throw new Error(result.reason);
      return result.slots;
    }));
    return days.get(date)!;
  };
  return Promise.all(starts.map(async (start, i) => {
    const at = Date.parse(start), release = new Date(at + duration * 60_000).toISOString();
    const end = new Date(at + (duration - RESERVATION_INTERVAL_MINUTES) * 60_000).toISOString();
    const { dateKey, time } = getStoreLocalParts(new Date(at), timezone);
    const slot = (await slots(dateKey)).find((s) => s.startAt === start);
    const reason = slot ? slot.reason : "closed";
    const alternatives: string[] = [];
    if (reason) {
      for (const offset of [0, -DAY, DAY]) {
        if (alternatives.length === 3) break;
        const date = new Date(Date.parse(dateKey) + offset).toISOString().slice(0, 10);
        const near = offset ? zonedTimeToUtc(date, time, timezone)!.getTime() : at;
        const candidates = (await slots(date)).filter(({ available, startAt }) => available && startAt < until &&
          (!i || Date.parse(startAt) >= Date.parse(starts[i - 1]) + duration * 60_000) &&
          (!starts[i + 1] || Date.parse(startAt) + duration * 60_000 <= Date.parse(starts[i + 1])));
        candidates.sort((a, b) => Math.abs(Date.parse(a.startAt) - near) - Math.abs(Date.parse(b.startAt) - near));
        alternatives.push(...candidates.slice(0, 3 - alternatives.length).map((s) => s.startAt));
      }
    }
    return { index: i + 1, start, end, release, ...(reason && { reason }), alternatives };
  }));
};

const RECIPIENT = `SELECT json_array(id, channel_id, line_user_id, official_friend_status) FROM line_identities WHERE id = (${UNIQUE_LINE_ID})`;

const checkSeries = async (request: AppRequest, input: Series) => {
  const { db, c, nowMs } = request, { customerId, storeId, starts, serviceIds, quiet, number } = input;
  const until = jstDayRange(nowMs, 26 * 7).endAt;
  if (Date.parse(starts.at(-1)!) >= Date.parse(until)) return "invalid_request";
  if (Date.parse(starts[0]) <= nowMs) return "invalid_time";
  const customer = await getCustomerById(db, customerId);
  if (!customer) return "not_found";
  if (await isBookingBlocked(db, customer, customer.phone_hash)) return "customer_blocked";
  const resourceId = await onlyChair(request, storeId);
  if (!resourceId) return number ? "stale_snapshot" : "invalid_request";
  const context = await fetchBookingContext(db, storeId, serviceIds, resourceId);
  if ("ok" in context) return number ? "stale_snapshot" : context.reason;
  const { durationMinutes, services } = context;
  const channel = c.env.LINE_CHANNEL_ID ?? null;
  const { recipient } = (await db.prepare(`SELECT (${RECIPIENT}) AS recipient`).bind(customerId, channel).first<{ recipient: string | null }>())!;
  const identity: string[] = JSON.parse(recipient ?? "[]");
  const tell = quiet ? "none" : tellFor(identity[3], await readDelivery(db, c.env, () => nowMs));
  const seen = await sha256Hex(JSON.stringify([customerId, customer.phone_hash, storeId, context.timezone, resourceId, services, starts, durationMinutes, quiet, tell, recipient]));
  if (number && seen !== input.seen) return "stale_snapshot";
  if (starts.some((start, i) => i && Date.parse(start) - Date.parse(starts[i - 1]) < durationMinutes * 60_000)) return "invalid_request";
  const items = await availability(request, input, resourceId, customer.phone_hash, durationMinutes, until, context.timezone);
  return { items, tell, seen, context, recipient, identity, phoneHash: customer.phone_hash };
};

type Checked = Exclude<Awaited<ReturnType<typeof checkSeries>>, string>;

const commitSeries = async (request: AppRequest, input: Series, checked: Checked, number: string) => {
  const { db, admin, nowMs, c } = request, { customerId, storeId, serviceIds, quiet } = input;
  const { items, context, tell, identity, recipient, phoneHash } = checked, { resourceId, services } = context;
  const { nowIso, expiresAt, idempotencyId } = buildCreateContext(() => nowMs);
  const lineChannelId = c.env.LINE_CHANNEL_ID;
  const requestHash = await targetHash(request, number, customerId);
  const claim = { db, key: number, requestHash, expiresAt, nowIso };
  const bookingIds = items.map(() => crypto.randomUUID());
  const statements = [
    adminWriteGuard(db, admin),
    expiredSettingsIdempotencyStatement({ ...claim, targetType: "customer" }),
    startedIdempotencyStatement({ ...claim, id: idempotencyId }),
    requireOneChange(db, nowIso),
    db.prepare(`
      INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
      SELECT ?, 'series_changed', 'series_guard', 'started', ?
      WHERE NOT EXISTS (SELECT 1 FROM customers WHERE id = ? AND archived_at IS NULL AND merged_into_id IS NULL AND phone_hash IS ?)
        OR (${ONLY_CHAIR_SQL}) IS NOT ?
        OR (SELECT timezone FROM stores WHERE id = ?) IS NOT ?
        OR (SELECT COUNT(*) FROM services WHERE store_id = ? AND active = 1 AND
          (${services.map(() => "(id = ? AND name = ? AND duration_minutes = ?)").join(" OR ")})) <> ?
        OR (${RECIPIENT}) IS NOT ?
        OR (? = 1 AND COALESCE((
          SELECT CASE WHEN used >= quota_value THEN 'none' WHEN used >= ? THEN 'unlikely' ELSE 'line' END
          FROM (SELECT quota_value, total_usage + (SELECT COALESCE(SUM(sent_count), 0) FROM notification_logs
            WHERE datetime(created_at) >= datetime(q.fetched_at)) AS used
            FROM line_quota_snapshots q WHERE year_month = ? AND quota_value IS NOT NULL)
        ), 'line') <> ?)
    `).bind(crypto.randomUUID(), nowIso, customerId, phoneHash, storeId, resourceId, storeId, context.timezone, storeId,
      ...services.flatMap((s) => [s.id, s.name, s.durationMinutes]), services.length, customerId, lineChannelId ?? null, recipient,
      Number(!quiet && identity[3] === "friend"), getLineMonthlySoftCap(c.env), jstYearMonth(nowMs), tell)
  ];
  for (const [i, item] of items.entries()) {
    const startAt = new Date(item.start), reservationId = bookingIds[i], key = `${number}:${idempotencyId}:${item.index}`;
    statements.push(db.prepare(`
      INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
      SELECT ?, 'series_changed', 'series_window', 'started', ? WHERE NOT (${OPEN_BOOKING_WINDOW_SQL})
    `).bind(crypto.randomUUID(), nowIso, ...openBookingWindowBindings(storeId, resourceId, context.timezone, item.start, item.release)));
    const writes = [
      startedIdempotencyStatement({ ...claim, id: reservationId, key }),
      ...reservationStatements({
        db, admin, context, lineChannelId, customerId, reservationId, reservationOrigin: "walk_in", quiet: true, nowIso, startAt,
        endAtIso: item.release, slotTimes: generateSlotTimes(item.start, item.release, SLOT_LOCK_INTERVAL_MINUTES),
        request: { idempotencyKey: key, source: "phone_admin", storeId, serviceIds, resourceId, startAt: item.start, customerId }
      }, true),
      succeededIdempotencyStatement({ db, idempotencyId: reservationId, targetType: "reservation", targetId: reservationId, nowIso })
    ];
    for (const write of writes) statements.push(write, requireOneChange(db, nowIso));
  }
  if (tell !== "none") {
    const payload = JSON.stringify(bookingIds.map((id) => ({ id, version: 1 })));
    const hash = await sha256Hex(JSON.stringify([...identity.slice(0, 3), payload]));
    statements.push(db.prepare(`
      INSERT INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id,
        payload_json, status, available_at, updated_at)
      VALUES (?, ?, 'reservation_series_confirmed', 'customer', ?, ?, ?, 'queued', ?, ?)
    `).bind(idempotencyId, `series:${idempotencyId}:${hash}`, customerId, bookingIds[0], payload, nowIso, nowIso), requireOneChange(db, nowIso));
  }
  statements.push(
    db.prepare(`
      INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at)
      VALUES (?, 'staff', ?, 'admin_reservation_series_created', 'customer', ?, ?, ?)
    `).bind(idempotencyId, admin.id, customerId, JSON.stringify({ bookingIds, storeId, tell, ...actingDevice(admin) }), nowIso),
    requireOneChange(db, nowIso),
    succeededIdempotencyStatement({ db, idempotencyId, targetType: "customer", targetId: customerId, nowIso }),
    requireOneChange(db, nowIso)
  );
  try {
    await db.batch(statements);
  } catch (error) {
    // Only a lost response to our own commit should wake the queues. A concurrent winner sends its own signals.
    if ((await targetFor(request, number, "customer"))?.auditId !== idempotencyId) throw error;
  }
  bookingIds.forEach((id, index) => scheduleQueueKicks(c, { google: true, line: index === 0 && tell !== "none", minimoReservationId: id }));
};

const series = async (request: AppRequest, preview: boolean) => {
  const { c, db, admin } = request;
  if (!isAppApiEnabled(c.env, "answer")) return refuse(c, 404, "off");
  const input = parseSeries(request.body, preview);
  if (!input) return refuse(c, 400, "invalid");
  const { number } = input;
  const previous = () => number ? seriesResult(request, number, input) : null;
  const refusal = (checked: Checked | string) => {
    if (typeof checked === "string") return fail(request, checked);
    const reason = checked.items.find((item) => item.reason)?.reason;
    return reason && refuse(c, reason === "closed" ? 400 : 409, reason, { items: checked.items });
  };
  try {
    const replay = await previous();
    if (replay) return replay;
    if (number && await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");
    const checked = await checkSeries(request, input);
    if (typeof checked === "string") return await previous() ?? await fail(request, checked);
    const { items, tell, seen } = checked;
    if (!number) return answer(c, { items, tell, seen });
    const unavailable = await refusal(checked);
    if (unavailable) return await previous() ?? unavailable;
    try {
      await commitSeries(request, input, checked, number);
    } catch (error) {
      const late = await previous();
      if (late) return late;
      if (await adminWriteWasRevoked(db, admin, error)) return await fail(request, "forbidden");
      const refused = await refusal(await checkSeries(request, input));
      if (refused) return refused;
      console.error("[app-api] series write failed", { error: errorText(error) });
      return refuse(c, 500, "failed");
    }
    return await previous() ?? refuse(c, 500, "failed");
  } catch (error) {
    console.error("[app-api] series failed", { error: errorText(error) });
    return refuse(c, 500, "failed");
  }
};

export const previewSeries = (request: AppRequest) => series(request, true);
export const createSeries = (request: AppRequest) => series(request, false);
