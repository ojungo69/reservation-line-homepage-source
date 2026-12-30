import { withdrawalStatus } from "../admin/customer-actions";
import { phoneExactSearchVariants } from "../admin/shared";
import { APPROVAL_CLASHES_SQL } from "../admin/reservations";
import { getString } from "../routes/shared";
import { isAppApiEnabled, type AppApiGroup } from "../runtime-config";
import { answer, refuse, type AppRequest } from "./auth";
import { answerBy, blockLabel, BOOKING_COLUMNS, BOOKING_FROM, toBooking, type BookingRow, type MenuRow } from "./desk";
import { readDelivery, tellFor, type Tell } from "./tell";

const SEARCH_LIMIT = 20;
const PAST_LIMIT = 12;

export type Operation = "approve" | "reject" | "move" | "revise" | "cancel";

type BookingDetailRow = BookingRow & {
  phone_normalized: string | null; memo: string | null; allergy_notes: string | null; friend_status: string | null;
};

const MENUS_OF = "SELECT reservation_id, service_id, name_snapshot FROM reservation_services WHERE reservation_id = ? ORDER BY display_order";

const CLASHES_WITH = `
  SELECT b.id, b.source, b.title_snapshot, b.start_at, b.end_at
  ${APPROVAL_CLASHES_SQL}
  ORDER BY b.start_at
`;

type ClashRow = { id: string; source: string; title_snapshot: string | null; start_at: string; end_at: string };

export const isAnswerable = (row: BookingRow, nowMs: number) => Date.parse(answerBy(row)) > nowMs;

/**
 * What the app offers for a booking now, and what each choice would tell the customer. Narrower than what the services
 * accept: they would also approve a visit whose time has come, or cancel a request that is still waiting.
 */
const operationsFor = (row: BookingDetailRow, delivery: Tell, nowMs: number): Partial<Record<Operation, Tell>> => {
  const tell = tellFor(row.friend_status, delivery);
  if (row.status === "pending_approval") return { ...(row.friend_status === "friend" && isAnswerable(row, nowMs) && { approve: tell }), reject: tell };
  if (row.status === "confirmed" && !row.checked_in_at && Date.parse(row.start_at) > nowMs) return { move: tell, cancel: tell };
  return {};
};

/** The group of each operation on a booking. While it is switched off, the route refuses it and `can` leaves it out. */
export const GROUP_OF: Record<Operation, AppApiGroup> = { approve: "answer", reject: "answer", move: "change", revise: "edit", cancel: "change" };

export const readBooking = async ({ c, db, nowMs }: Pick<AppRequest, "c" | "db" | "nowMs">, id: string) => {
  const [[found, menus, clashes], delivery] = await Promise.all([
    db.batch([
      db.prepare(`
        SELECT ${BOOKING_COLUMNS}, c.phone_normalized, c.memo, c.allergy_notes, li.official_friend_status AS friend_status
        ${BOOKING_FROM} LEFT JOIN line_identities li ON li.id = r.line_identity_id WHERE r.id = ?
      `).bind(id),
      db.prepare(MENUS_OF).bind(id),
      db.prepare(CLASHES_WITH).bind(id)
    ]),
    readDelivery(db, c.env)
  ]);
  const row = found.results[0] as BookingDetailRow | undefined;
  if (!row) return null;
  const can = operationsFor(row, delivery, nowMs);
  for (const operation of Object.keys(can) as Operation[]) {
    if (!isAppApiEnabled(c.env, GROUP_OF[operation])) delete can[operation];
  }
  if (can.move && isAppApiEnabled(c.env, GROUP_OF.revise)) can.revise = can.move;
  return {
    row, booking: toBooking(row, menus.results as MenuRow[]), tell: tellFor(row.friend_status, delivery), can,
    clashes: (clashes.results as ClashRow[]).map((block) => ({ id: block.id, start: block.start_at, end: block.end_at, label: blockLabel(block) }))
  };
};

type CustomerRow = {
  id: string; display_name: string; display_name_kana: string | null; phone_normalized: string | null; memo: string | null; allergy_notes: string | null;
  visits: number; last_start: string | null; last_store: string | null; last_menus: string | null; next_start: string | null; next_store: string | null;
  friend_status: string | null;
};

// The visit before now and the booking after it, whichever store. A first booking may predate the menu rows.
const menusJson = (alias: string) => `COALESCE(
  (SELECT json_group_array(json_object('id', service_id, 'name', name_snapshot)) FROM (
    SELECT service_id, name_snapshot FROM reservation_services WHERE reservation_id = ${alias}.id ORDER BY display_order) HAVING COUNT(*) > 0),
  (SELECT json_array(json_object('id', s.id, 'name', s.name)) FROM services s WHERE s.id = ${alias}.service_id))`;

const selectCustomers = (where: string) => `
  SELECT c.id, c.display_name, c.display_name_kana, c.phone_normalized, c.memo, c.allergy_notes,
    (SELECT COUNT(*) FROM customer_visits v WHERE v.customer_id = c.id AND v.status = 'valid') AS visits,
    l.start_at AS last_start, l.store_id AS last_store, ${menusJson("l")} AS last_menus, n.start_at AS next_start, n.store_id AS next_store,
    -- The same rule as the create: a LINE account counts only when the customer has exactly one.
    -- The pluses keep it on the index by customer; the one by channel reads every account for each customer.
    (SELECT MIN(li.official_friend_status) FROM line_identities li
      WHERE li.customer_id = c.id AND +li.provider = 'line' AND +li.channel_id = ? HAVING COUNT(*) = 1) AS friend_status
  FROM customers c
  LEFT JOIN reservations l ON l.id = (SELECT r.id FROM reservations r
    WHERE r.customer_id = c.id AND r.start_at <= ? AND r.status IN ('confirmed', 'completed') ORDER BY r.start_at DESC LIMIT 1)
  LEFT JOIN reservations n ON n.id = (SELECT r.id FROM reservations r
    WHERE r.customer_id = c.id AND r.start_at > ? AND r.status IN ('confirmed', 'pending_approval') ORDER BY r.start_at LIMIT 1)
  WHERE c.merged_into_id IS NULL AND ${where}
  ORDER BY l.start_at DESC, c.id LIMIT ${SEARCH_LIMIT}
`;

const toCustomer = (row: CustomerRow) => {
  const menus = JSON.parse(row.last_menus ?? "[]") as { id: string; name: string }[];
  return {
    id: row.id, name: row.display_name, kana: row.display_name_kana, phoneTail: row.phone_normalized?.slice(-4) ?? null, visits: row.visits,
    last: row.last_start === null ? null : {
      start: row.last_start, storeId: row.last_store, menuIds: menus.map((menu) => menu.id), menuText: menus.map((menu) => menu.name).join("、")
    },
    next: row.next_start === null ? null : { start: row.next_start, storeId: row.next_store }
  };
};

/** As typed, in katakana and in hiragana: nothing converts a name or a reading when it is saved. */
const kanaForms = (text: string) => {
  const shifted = (letters: RegExp, by: number) => text.replace(letters, (letter) => String.fromCodePoint((letter.codePointAt(0) ?? 0) + by));
  return [...new Set([text, shifted(/[ぁ-ゖ]/g, 0x60), shifted(/[ァ-ヶ]/g, -0x60)])];
};
const squeezed = (column: string) => `lower(replace(replace(${column}, ' ', ''), '　', ''))`;

/** By a part of the name, the reading or the phone number. Nothing typed lists whoever came last. */
export const searchCustomers = async ({ c, db, body, nowMs }: AppRequest): Promise<Response> => {
  if (typeof body.text !== "string" || body.text.length > 100) return refuse(c, 400, "invalid");
  // instr() instead of LIKE: no wildcards to escape, and D1 refuses a LIKE pattern over 50 bytes.
  const text = body.text.normalize("NFKC").replace(/\s/g, "").toLowerCase(), digits = text.replace(/[-+().]/g, "");
  const isPhone = /^\d{3,}$/.test(digits), now = new Date(nowMs).toISOString();
  const phones = isPhone ? [digits, ...phoneExactSearchVariants(text)] : [], names = kanaForms(text);
  const matches = [
    ...["c.display_name", "COALESCE(c.display_name_kana, '')"].flatMap((column) => names.map(() => `instr(${squeezed(column)}, ?) > 0`)),
    ...phones.map(() => "instr(COALESCE(c.phone_normalized, ''), ?) > 0")
  ];
  const { results } = await db.prepare(selectCustomers(`c.archived_at IS NULL AND (${text === "" ? "1 = 1" : matches.join(" OR ")})`))
    .bind(c.env.LINE_CHANNEL_ID ?? null, now, now, ...(text === "" ? [] : [...names, ...names, ...phones])).all<CustomerRow>();
  return answer(c, { customers: results.map(toCustomer) });
};

export const customerDetails = async ({ c, db, nowMs }: AppRequest, id: string) => {
  const now = new Date(nowMs).toISOString();
  const edit = isAppApiEnabled(c.env, "profile");
  const page = (condition: string, order: string) => {
    const where = `r.customer_id = ? AND r.start_at ${condition} ORDER BY r.start_at ${order} LIMIT ${PAST_LIMIT}`;
    return [
      db.prepare(`SELECT ${BOOKING_COLUMNS} ${BOOKING_FROM} WHERE ${where}`).bind(id, now),
      db.prepare(`SELECT reservation_id, service_id, name_snapshot FROM reservation_services
        WHERE reservation_id IN (SELECT r.id FROM reservations r WHERE ${where}) ORDER BY reservation_id, display_order`).bind(id, now)
    ];
  };
  const [[people, next, nextMenus, past, pastMenus, status], delivery] = await Promise.all([
    db.batch([
      db.prepare(selectCustomers(`c.id = ? AND (c.archived_at IS NULL OR (
        SELECT CASE WHEN a.created_at = c.archived_at AND json_valid(a.metadata_json)
          THEN json_extract(a.metadata_json, '$.operation') GLOB 'app:withdraw:*' END
        FROM audit_logs a WHERE a.target_type = 'customer' AND a.target_id = c.id AND a.action = 'admin_customer_archived'
        ORDER BY a.rowid DESC LIMIT 1
      ) IS NOT TRUE)`)).bind(c.env.LINE_CHANNEL_ID ?? null, now, now, id),
      ...page("> ? AND r.status IN ('pending_approval', 'confirmed')", "ASC"),
      ...page("<= ? AND r.status IN ('confirmed', 'completed', 'no_show')", "DESC"),
      ...(edit ? [withdrawalStatus(db, id, now)] : [])
    ]),
    readDelivery(db, c.env)
  ]);
  const row = people.results[0] as CustomerRow | undefined;
  if (!row) return null;
  const refusal = (status?.results[0] as { refusal: string | null } | undefined)?.refusal;
  const bookings = (rows: D1Result, menus: D1Result) => (rows.results as BookingRow[])
    .map((booking) => toBooking(booking, (menus.results as MenuRow[]).filter((menu) => menu.reservation_id === booking.id)));
  return {
    can: { edit: edit && refusal !== "done", withdraw: refusal === null },
    customer: toCustomer(row), phone: row.phone_normalized, notes: { allergy: row.allergy_notes, memo: row.memo },
    tell: tellFor(row.friend_status, delivery), next: bookings(next, nextMenus), past: bookings(past, pastMenus)
  };
};

export const readCustomer = async (request: AppRequest): Promise<Response> => {
  const details = await customerDetails(request, request.c.req.param("id") ?? "");
  return details ? answer(request.c, details) : refuse(request.c, 404, "gone");
};

export const readBookingDetail = async (request: AppRequest): Promise<Response> => {
  const { c, db, nowMs } = request, id = getString({ id: c.req.param("id") }, "id", 128);
  const found = id ? await readBooking(request, id) : null;
  if (!found) return refuse(c, 404, "gone");
  const now = new Date(nowMs).toISOString();
  const person = await db.prepare(selectCustomers("c.id = ?")).bind(c.env.LINE_CHANNEL_ID ?? null, now, now, found.row.customer_id).first<CustomerRow>();
  if (!person) return refuse(c, 404, "gone");
  return answer(c, {
    booking: found.booking, customer: toCustomer(person), phone: found.row.phone_normalized,
    notes: { allergy: found.row.allergy_notes, memo: found.row.memo }, can: found.can, clashes: found.clashes
  });
};
