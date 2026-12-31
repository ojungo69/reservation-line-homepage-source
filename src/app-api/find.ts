import { AUDIT_ORDER, auditActorSql, reservationFilters, VISIT_RESERVATION_JOIN } from "../admin/operations";
import { parseStrictIsoInstantMs } from "../admin/parse-iso-instant";
import { menusJson } from "../admin/reservations";
import { MAX_NAME_LENGTH } from "../admin/settings-common";
import { jstDayRangeFromKey } from "../admin/shared";
import { RESERVATION_INTERVAL_MINUTES } from "../reservations/slot-times";
import { FILTER_ID_RE, isObject } from "../routes/shared";
import { isAppApiEnabled } from "../runtime-config";
import { answer, refuse, type AppRequest } from "./auth";
import { customerMatch, squeezed } from "./bookings";
import { BOOKING_COLUMNS, BOOKING_FROM, toBooking, type BookingRow } from "./desk";

const LIMIT = 50;
const STATUS = new Map([
  ["pending", ["pending_approval"]], ["confirmed", ["confirmed"]], ["visited", ["checked_in", "completed"]],
  ["no_show", ["no_show"]], ["rejected", ["rejected"]], ["cancelled", ["cancelled_by_customer", "cancelled_by_admin"]],
  ["expired", ["expired"]]
]);

const bookingStatuses = new Set([...STATUS.values()].flat());
const validStatus = (value: unknown) => typeof value === "string" && bookingStatuses.has(value);
const validId = (value: unknown): value is string => typeof value === "string" && FILTER_ID_RE.test(value);
const instant = (value: unknown): value is string =>
  typeof value === "string" && value.length === 24 && parseStrictIsoInstantMs(value) !== null;

const cursor = (value: unknown, key: "start" | "at") => {
  if (value === undefined) return [];
  if (!isObject(value) || Object.keys(value).length !== 2 || !instant(value[key]) || !validId(value.id)) return null;
  return [value[key], value.id];
};

type SearchRow = BookingRow & { phone_tail: string | null; menus: string };

export const searchBookings = async ({ c, db, body }: AppRequest) => {
  const { text = "", from, to, storeId, menu = "", status } = body;
  const after = cursor(body.after, "start");
  if (!after || Object.keys(body).some((key) => !["text", "from", "to", "storeId", "menu", "status", "after"].includes(key)) ||
      typeof text !== "string" || text.length > 100 || typeof menu !== "string" || menu.length > MAX_NAME_LENGTH ||
      (storeId !== undefined && !validId(storeId)) ||
      (status !== undefined && (typeof status !== "string" || !STATUS.has(status)))) return refuse(c, 400, "invalid");

  let period = null;
  if (from !== undefined || to !== undefined) {
    if (typeof from !== "string" || typeof to !== "string") return refuse(c, 400, "invalid");
    period = { from, to };
  }
  const filters = reservationFilters("r", period, storeId, status === undefined ? undefined : new Set(STATUS.get(status)));
  if (!filters.ok) return refuse(c, 400, "invalid");
  const { conditions, params } = filters;
  const match = customerMatch(text);
  if (match) {
    conditions.push(match.condition);
    params.push(...match.params);
  }
  if (menu.trim()) {
    conditions.push(`EXISTS (SELECT 1 FROM json_each(${menusJson("r")})
      WHERE instr(${squeezed("json_extract(value, '$.name')")}, ${squeezed("?")}) > 0)`);
    params.push(menu.trim());
  }
  if (!conditions.length) return refuse(c, 400, "invalid");
  conditions.push("c.merged_into_id IS NULL", "c.archived_at IS NULL");
  if (after.length) conditions.push("(r.start_at, r.id) < (?, ?)");
  try {
    const { results } = await db.prepare(`
      SELECT ${BOOKING_COLUMNS}, substr(c.phone_normalized, -4) AS phone_tail, ${menusJson("r")} AS menus
      ${BOOKING_FROM}
      WHERE ${conditions.join(" AND ")}
      ORDER BY r.start_at DESC, r.id DESC LIMIT ${LIMIT + 1}
    `).bind(...params, ...after).all<SearchRow>();
    const visits = isAppApiEnabled(c.env, "visit");
    const items = results.slice(0, LIMIT).map((row) => {
      const menus = JSON.parse(row.menus) as { id: string; name: string }[];
      const booking = toBooking(row, menus.map(({ id, name }) => ({ reservation_id: row.id, service_id: id, name_snapshot: name })), visits);
      return { booking, phoneTail: row.phone_tail };
    });
    const last = results[LIMIT - 1];
    return answer(c, { items, next: results.length > LIMIT ? { start: last.start_at, id: last.id } : null });
  } catch {
    return refuse(c, 500, "failed");
  }
};

type HistoryRow = {
  id: string; at: string; actor_type: string; actor_name: string | null; operator: string | null; action: string;
  metadata_json: string | null; booking_id: string | null; booking_start: string | null;
};

const actor = ({ actor_type, actor_name, operator }: HistoryRow) => {
  if (actor_type === "customer") return "お客様";
  if (actor_type === "google_calendar") return "Google";
  if (actor_type === "system") return "自動処理";
  return actor_name?.trim() && !actor_name.includes("@") ? actor_name : operator ?? "担当者不明";
};

const profileFields = {
  display_name_updated: "name", display_name_kana_updated: "kana", phone_updated: "phone", allergy_notes_updated: "allergy",
  birth_date_updated: "birthDate", gender_updated: "gender"
};

const menuIds = (services: unknown) => {
  if (!Array.isArray(services) || !services.length) return null;
  const ids = services.map((item) => isObject(item) ? item.serviceId : item);
  return ids.every(validId) ? ids : null;
};

const minutes = (value: unknown, gap: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > gap ? value - gap : null;

const changes = ({ action, metadata_json }: HistoryRow) => {
  if (action === "customer.visit_notes_update") return { fields: ["note"] };
  if (action === "customer.memo_update") return { fields: ["memo"] };
  if (action === "customer.referrer_update") return { fields: ["referrer"] };
  let data: unknown;
  try {
    data = JSON.parse(metadata_json ?? "null");
  } catch {
    return {};
  }
  if (!isObject(data)) return {};
  if (action === "customer.profile_update") {
    const fields = Object.entries(profileFields).filter(([flag]) => data[flag] === true).map(([, field]) => field);
    return fields.length ? { fields } : {};
  }
  if (action === "reservation.cancellation_fee_update") {
    const { unpaid, operation } = data;
    if (typeof unpaid !== "boolean") return {};
    if (operation === undefined) return { after: { unpaid } };
    if (operation !== (unpaid ? "undo_receipt" : "receive")) return {};
    return { after: { unpaid, operation } };
  }

  const before: Record<string, unknown> = {}, after: Record<string, unknown> = {};
  const pair = (key: string, from: unknown, to: unknown) => {
    if (JSON.stringify(from) === JSON.stringify(to)) return;
    before[key] = from;
    after[key] = to;
  };
  if (action === "customer.create_manual") {
    if (validId(data.created_store_id)) after.storeId = data.created_store_id;
  } else if (action.startsWith("customer.visit_manual_")) {
    const side = action === "customer.visit_manual_delete" ? before : after;
    if (validId(data.store_id)) side.storeId = data.store_id;
    if (typeof data.visited_at === "string" && jstDayRangeFromKey(data.visited_at)) side.date = data.visited_at;
  } else if (action === "admin_reservation_created" || action === "public_reservation_created") {
    if (validId(data.storeId)) after.storeId = data.storeId;
    const ids = menuIds(data.serviceIds ?? [data.serviceId]);
    if (ids) after.menuIds = ids;
    if (validStatus(data.status)) after.status = data.status;
  } else if (action === "admin_reservation_transferred" || action === "admin_reservation_edited" || action === "admin_reservation_menu_changed" ||
             action === "admin_reservation_rescheduled" || action === "google_reservation_time_changed") {
    const google = action === "google_reservation_time_changed";
    const start = google ? data.old_start_at : data.previousStartAt, next = google ? data.new_start_at : data.nextStartAt;
    if (instant(start) && instant(next)) pair("start", start, next);
    const release = google ? data.old_end_at : data.previousEndAt, until = google ? data.new_end_at : data.nextEndAt;
    if (instant(release) && instant(until)) pair("release", release, until);
    const old = menuIds(data.previousServices), menus = menuIds(data.nextServices);
    if (old && menus) pair("menuIds", old, menus);
    const edit = action === "admin_reservation_edited" || action === "admin_reservation_transferred";
    if (action === "admin_reservation_transferred" && validId(data.previousStoreId) && validId(data.nextStoreId)) {
      pair("storeId", data.previousStoreId, data.nextStoreId);
    }
    const from = edit ? minutes(data.previousMinutes, 0) : minutes(data.previousDurationMinutes, RESERVATION_INTERVAL_MINUTES);
    const to = edit ? minutes(data.nextMinutes, 0) : minutes(data.nextDurationMinutes, RESERVATION_INTERVAL_MINUTES);
    if (from && to) pair("minutes", from, to);
  } else if (action === "admin_customer_blocked" || action === "admin_customer_unblocked") {
    const valid = (status: unknown) => status === "active" || status === "blocked";
    if (valid(data.previousStatus) && valid(data.blockStatus)) pair("status", data.previousStatus, data.blockStatus);
  } else if (action === "admin_customer_archived" || action === "admin_customer_unarchived") {
    if (typeof data.previousArchived === "boolean" && typeof data.archived === "boolean") pair("archived", data.previousArchived, data.archived);
  } else if (validStatus(data.previousStatus) && validStatus(data.nextStatus)) {
    pair("status", data.previousStatus, data.nextStatus);
  }
  return { ...(Object.keys(before).length && { before }), ...(Object.keys(after).length && { after }) };
};

const history = async ({ c, db, admin, body }: AppRequest, customer: boolean) => {
  const id = c.req.param("id"), after = cursor(body.after, "at");
  if (!validId(id) || !after || Array.isArray(body) || Object.keys(body).some((key) => key !== "after")) return refuse(c, 400, "invalid");

  const subject = customer
    ? "SELECT 1 FROM customers WHERE id = ? AND merged_into_id IS NULL AND archived_at IS NULL"
    : "SELECT 1 FROM reservations WHERE id = ?";
  const bookingKey = customer ? "customer_id" : "id";
  const targets = `
    ${customer ? `
      SELECT 'customer', id, NULL FROM customers WHERE id = ?1
      UNION ALL
      -- Only the successful deletion identifies the owner after a manual visit is gone.
      SELECT DISTINCT 'customer_visit', target_id, NULL FROM audit_logs
      WHERE target_type = 'customer_visit' AND action = 'customer.visit_manual_delete'
        AND CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.customer_id') END = ?1
        AND NOT EXISTS (SELECT 1 FROM customer_visits WHERE id = target_id)
      UNION ALL` : ""}
    SELECT 'reservation', id, id FROM reservations WHERE ${bookingKey} = ?1
    UNION ALL
    SELECT 'customer_visit', customer_visits.id, reservations.id FROM customer_visits ${VISIT_RESERVATION_JOIN}
    WHERE ${customer ? "customer_visits.customer_id = ?1 AND (customer_visits.reservation_id IS NULL OR reservations.id IS NOT NULL)" : "reservations.id = ?1"}
  `;
  try {
    const [found, page] = await db.batch([
      db.prepare(subject).bind(id),
      db.prepare(`
        WITH targets(kind, target, booking_id) AS (${targets}), events AS (
        SELECT audit_logs.*, booking_id
        FROM targets JOIN audit_logs ON target_type = kind AND target_id = target
        WHERE
          (kind = 'reservation' AND action IN (
            'public_reservation_created', 'admin_reservation_created', 'admin_reservation_approved', 'admin_reservation_reject',
            'admin_reservation_cancel', 'admin_reservation_complete', 'admin_reservation_no_show', 'admin_reservation_correct_no_show',
            'admin_reservation_restore_completed', 'admin_reservation_transferred', 'admin_reservation_edited', 'admin_reservation_rescheduled', 'admin_reservation_menu_changed',
            'system_reservation_auto_completed', 'system_reservation_expired', 'google_reservation_time_changed', 'reservation.cancellation_fee_update'))
          OR (kind = 'customer_visit' AND action IN ('customer.visit_notes_update', 'customer.visit_manual_add',
            'customer.visit_manual_update', 'customer.visit_manual_delete'))
          OR (kind = 'customer' AND action IN ('customer.create_manual', 'customer.profile_update', 'customer.memo_update',
            'customer.referrer_update', 'admin_customer_blocked', 'admin_customer_unblocked', 'admin_customer_archived',
            'admin_customer_unarchived', 'line_friend.link.new', 'line_friend.link.existing'))
        UNION ALL
        SELECT a.*, r.id FROM audit_logs a
        JOIN reservations r ON r.id = CASE WHEN json_valid(a.metadata_json) THEN json_extract(a.metadata_json, '$.reservationId') END
        LEFT JOIN google_calendar_conflicts g ON g.id = a.target_id
        WHERE a.target_type = 'google_calendar_conflict' AND a.action = 'reservation_event_deleted_approved_as_cancel'
          AND r.${bookingKey} = ?1 AND (
            (g.resolution_status = 'approved_as_cancel' AND g.reservation_id = r.id)
            OR (g.id IS NULL AND CASE WHEN json_valid(a.metadata_json) THEN
              json_extract(a.metadata_json, '$.conflictId') = a.target_id AND json_extract(a.metadata_json, '$.storeId') = r.store_id END))
        ${customer ? `
        UNION ALL
        SELECT a.*, NULL FROM audit_logs a LEFT JOIN customers s ON s.id = a.target_id
        WHERE a.target_type = 'customer' AND a.action = 'customer.merge' AND a.target_id <> ?1
          AND CASE WHEN json_valid(a.metadata_json) THEN json_extract(a.metadata_json, '$.targetId') = ?1
            AND (s.merged_into_id = ?1 OR (s.id IS NULL AND json_extract(a.metadata_json, '$.sourceId') = a.target_id)) END` : ""}
        )
        SELECT id, strftime('%Y-%m-%dT%H:%M:%fZ', created_at) AS at, actor_type, action, metadata_json, booking_id,
          -- As it is now, not as it was then: it only tells one booking of a customer from another.
          (SELECT start_at FROM reservations WHERE id = booking_id) AS booking_start,
          ${auditActorSql("CASE WHEN au.is_service_token = 0 AND sm.id NOT GLOB 'staff_login_*' THEN sm.display_name END")} AS actor_name,
          -- Shown when there is no name to show. Operators have no staff record: giving them one would tie them to a single store.
          ${auditActorSql("CASE WHEN au.is_service_token = 1 THEN NULL WHEN au.id = ?2 THEN 'あなた' WHEN au.role = 'system_admin' THEN 'ほかの運用者' END")} AS operator
        FROM events audit_logs WHERE julianday(created_at) IS NOT NULL
        ${after.length ? "AND (julianday(created_at), id) < (julianday(?), ?)" : ""}
        ORDER BY ${AUDIT_ORDER} LIMIT ${LIMIT + 1}
      `).bind(id, admin.id, ...after)
    ]);
    if (!found.results.length) return refuse(c, 404, "gone");
    const rows = page.results as HistoryRow[], last = rows[LIMIT - 1];
    const items = rows.slice(0, LIMIT).map((row) => ({
      at: row.at, actor: actor(row), action: row.action, ...changes(row), ...(row.booking_id && { bookingId: row.booking_id, bookingStart: row.booking_start })
    }));
    return answer(c, { items, next: rows.length > LIMIT ? { at: last.at, id: last.id } : null });
  } catch {
    return refuse(c, 500, "failed");
  }
};

export const bookingHistory = (request: AppRequest) => history(request, false);
export const customerHistory = (request: AppRequest) => history(request, true);
