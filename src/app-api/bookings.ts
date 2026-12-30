import { feeVersionSql } from "../admin/cancellation-fees";
import { withdrawalStatus } from "../admin/customer-actions";
import { blockedPhoneSql } from "../admin/reservation-create";
import { phoneExactSearchVariants } from "../admin/shared";
import { parseIsoInstantToCanonical } from "../admin/parse-iso-instant";
import { APPROVAL_CLASHES_SQL, menusJson, visitConflictSql, type ActionBooking, type AttendanceAction } from "../admin/reservations";
import { noteVersionSql } from "../admin/visit-notes";
import { getString, isObject } from "../routes/shared";
import { isAppApiEnabled, type AppApiGroup } from "../runtime-config";
import { answer, refuse, type AppRequest } from "./auth";
import {
  answerBy, attendanceOf, blockLabel, BOOKING_COLUMNS, BOOKING_FROM, toBooking, type BookingRow, type MenuRow
} from "./desk";
import { readDelivery, tellFor, type Tell } from "./tell";

const SEARCH_LIMIT = 20;
const PAST_LIMIT = 12;

export type Operation = "approve" | "reject" | "move" | "revise" | "transfer" | "cancel";
export type VisitOperation = "attendance" | "visit_note" | "receive" | "undo_receipt";

type FeeRow = {
  status: string; unpaid_at: string | null; fee_version: number; receipt_id: string | null; receipt_at: string | null; receipt_data: string | null;
};

type BookingDetailRow = BookingRow & ActionBooking & FeeRow & {
  visit_conflict: number;
  visited_at: string; treatment_notes: string | null; note_version: number; active_customer: number; served_customer: number;
  phone_normalized: string | null; memo: string | null; allergy_notes: string | null; friend_status: string | null;
};

const MENUS_OF = "SELECT reservation_id, service_id, name_snapshot FROM reservation_services WHERE reservation_id = ? ORDER BY display_order";
const ACTIVE_CUSTOMER = "c.archived_at IS NULL AND c.merged_into_id IS NULL";

const FEE_COLUMNS = `r.cancellation_fee_unpaid_at AS unpaid_at, ${feeVersionSql("r")} AS fee_version,
  f.id AS receipt_id, f.created_at AS receipt_at, f.metadata_json AS receipt_data`;
const RECEIPT_JOIN = `LEFT JOIN audit_logs f ON f.rowid = (SELECT MAX(a.rowid) FROM audit_logs a WHERE a.target_type = 'reservation'
  AND a.target_id = r.id AND a.action = 'reservation.cancellation_fee_update')`;

const receiptOf = (row: FeeRow) => {
  if (row.status !== "no_show" || row.unpaid_at !== null || !row.receipt_data) return null;
  let data: unknown;
  try {
    data = JSON.parse(row.receipt_data);
  } catch {
    return null;
  }
  if (!isObject(data) || data.operation !== "receive" || data.unpaid !== false || data.receiptId !== row.receipt_id ||
      typeof data.version !== "number" || !Number.isSafeInteger(data.version) || data.version < 1 || data.feeVersion !== row.fee_version ||
      typeof data.unpaidAt !== "string" || parseIsoInstantToCanonical(data.unpaidAt) !== data.unpaidAt) return null;
  return { unpaidAt: data.unpaidAt };
};

const feeOf = (row: FeeRow, receipt = receiptOf(row)) => ({
  version: row.fee_version, unpaidAt: row.unpaid_at, receivedAt: receipt ? row.receipt_at : null,
  state: row.unpaid_at ? "unpaid" : receipt ? "received" : row.status === "no_show" ? "cleared" : "none"
});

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
export const GROUP_OF: Record<Operation, AppApiGroup> = { approve: "answer", reject: "answer", move: "change", revise: "edit", transfer: "transfer", cancel: "change" };

export const readBooking = async ({ c, db, nowMs }: Pick<AppRequest, "c" | "db" | "nowMs">, id: string, withNote = false) => {
  const visits = isAppApiEnabled(c.env, "visit");
  const [[found, menus, clashes], delivery] = await Promise.all([
    db.batch([
      db.prepare(`
        SELECT ${BOOKING_COLUMNS}, r.source, r.line_identity_id, c.phone_normalized, c.memo, c.allergy_notes,
          li.official_friend_status AS friend_status, ${ACTIVE_CUSTOMER} AS active_customer,
          ${ACTIVE_CUSTOMER} AND c.block_status <> 'blocked' AND NOT EXISTS (${blockedPhoneSql("c.phone_hash")}) AS served_customer,
          v.visited_at, ${withNote ? "v.treatment_notes" : "NULL"} AS treatment_notes,
          ${noteVersionSql("v.id")} AS note_version,
          ${visits ? `EXISTS (${visitConflictSql("r")})` : "0"} AS visit_conflict, ${FEE_COLUMNS}
        ${BOOKING_FROM} LEFT JOIN line_identities li ON li.id = r.line_identity_id
        ${RECEIPT_JOIN}
        WHERE r.id = ?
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
  // Unlike a move, a new content or store is refused for a customer who is blocked or archived (`unavailable`).
  if (can.move && row.served_customer && isAppApiEnabled(c.env, GROUP_OF.revise)) can.revise = can.move;
  if (can.move && row.served_customer && isAppApiEnabled(c.env, GROUP_OF.transfer)) can.transfer = "none";
  const booking = toBooking(row, menus.results as MenuRow[], visits);
  const visit = row.visit_id && row.active_customer
    ? { id: row.visit_id, visitedAt: row.visited_at, note: row.treatment_notes, noteVersion: row.note_version } : null;
  const receipt = receiptOf(row), fee = feeOf(row, receipt);
  const started = Date.parse(booking.start) <= nowMs, ended = Date.parse(booking.end) <= nowMs;
  const attendanceActions: AttendanceAction[] = [];
  if (started && row.status === "confirmed") {
    if (ended && !row.visit_conflict) attendanceActions.push("complete");
    attendanceActions.push("no-show");
  }
  if (started && !row.visit_conflict && row.status === "completed") attendanceActions.push("correct-no-show");
  if (started && ended && !row.visit_conflict && row.status === "no_show") attendanceActions.push("restore-completed");
  return {
    attendance: attendanceOf(row), attendanceActions, visit, fee, receipt, canWriteNote: started && !!visit,
    canReceive: row.status === "no_show" && row.unpaid_at !== null,
    row, booking, tell: tellFor(row.friend_status, delivery), can,
    clashes: (clashes.results as ClashRow[]).map((block) => ({ id: block.id, start: block.start_at, end: block.end_at, label: blockLabel(block) }))
  };
};

export const visitResult = async ({ c, db }: AppRequest, operation: VisitOperation, id: string, auditId: string, sent = false) => {
  const done = sent ? { done: true } : {};
  if (operation === "visit_note") {
    const [saved, visit] = await db.batch([
      db.prepare("SELECT 1 FROM audit_logs WHERE id = ? AND action = 'customer.visit_notes_update'").bind(auditId),
      db.prepare(`SELECT v.id AS visitId, ${noteVersionSql("v.id")} AS noteVersion
        ${BOOKING_FROM} WHERE r.id = ? AND v.id IS NOT NULL AND ${ACTIVE_CUSTOMER}`).bind(id)
    ]);
    if (!saved.results.length) return refuse(c, 500, "failed");
    return answer(c, { ...done, bookingId: id, ...(visit.results[0] ?? { visitId: null, noteVersion: null }) });
  }
  if (operation === "attendance") {
    const [applied, found, menus] = await db.batch([
      db.prepare(`SELECT json_extract(metadata_json, '$.appliedVersion') AS appliedVersion FROM audit_logs
        WHERE id = ? AND CASE WHEN json_valid(metadata_json) THEN json_type(metadata_json, '$.appliedVersion') = 'integer' END`).bind(auditId),
      db.prepare(`SELECT ${BOOKING_COLUMNS}, ${ACTIVE_CUSTOMER} AS active_customer, ${FEE_COLUMNS}
        ${BOOKING_FROM} ${RECEIPT_JOIN} WHERE r.id = ?`).bind(id),
      db.prepare(MENUS_OF).bind(id)
    ]);
    const appliedVersion = (applied.results[0] as { appliedVersion: unknown } | undefined)?.appliedVersion;
    if (typeof appliedVersion !== "number" || !Number.isSafeInteger(appliedVersion) || appliedVersion < 1) return refuse(c, 500, "failed");
    const row = found.results[0] as BookingRow & FeeRow & { active_customer: number } | undefined;
    const attendance = row ? attendanceOf(row) : null, visitId = row?.active_customer ? row.visit_id : null;
    const booking = row ? { ...toBooking(row, menus.results as MenuRow[], true), attendance, hasVisitNote: Boolean(row.has_note) } : null;
    return answer(c, { ...done, ...(!row && { bookingId: id }), booking, attendance, visitId, fee: row ? feeOf(row) : null, appliedVersion, tell: "none" });
  }
  const row = await db.prepare(`SELECT r.status, ${FEE_COLUMNS} FROM reservations r ${RECEIPT_JOIN} WHERE r.id = ?`).bind(id).first<FeeRow>();
  return answer(c, { ...done, bookingId: id, fee: row ? feeOf(row) : null, ...(operation === "receive" && { receiptId: auditId }) });
};

type CustomerRow = {
  id: string; display_name: string; display_name_kana: string | null; phone_normalized: string | null; memo: string | null; allergy_notes: string | null;
  visits: number; last_start: string | null; last_store: string | null; last_menus: string | null; next_start: string | null; next_store: string | null;
  friend_status: string | null;
};

// The visit before now and the booking after it, whichever store. A first booking may predate the menu rows.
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
export const squeezed = (column: string) => `lower(replace(replace(${column}, ' ', ''), '　', ''))`;

export const customerMatch = (input: string) => {
  // instr() instead of LIKE: no wildcards to escape, and D1 refuses a LIKE pattern over 50 bytes.
  const text = input.normalize("NFKC").replace(/\s/g, "").toLowerCase(), digits = text.replace(/[-+().]/g, "");
  if (!text) return null;
  const isPhone = /^\d{3,}$/.test(digits);
  const phones = isPhone ? [digits, ...phoneExactSearchVariants(text)] : [], names = kanaForms(text);
  const matches = [
    ...["c.display_name", "COALESCE(c.display_name_kana, '')"].flatMap((column) => names.map(() => `instr(${squeezed(column)}, ?) > 0`)),
    ...phones.map(() => "instr(COALESCE(c.phone_normalized, ''), ?) > 0")
  ];
  return { condition: `(${matches.join(" OR ")})`, params: [...names, ...names, ...phones] };
};

/** By a part of the name, the reading or the phone number. Nothing typed lists whoever came last. */
export const searchCustomers = async ({ c, db, body, nowMs }: AppRequest): Promise<Response> => {
  if (typeof body.text !== "string" || body.text.length > 100) return refuse(c, 400, "invalid");
  const match = customerMatch(body.text), now = new Date(nowMs).toISOString();
  const { results } = await db.prepare(selectCustomers(`c.archived_at IS NULL AND ${match?.condition ?? "1 = 1"}`))
    .bind(c.env.LINE_CHANNEL_ID ?? null, now, now, ...(match?.params ?? [])).all<CustomerRow>();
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
  const visits = isAppApiEnabled(c.env, "visit");
  const bookings = (rows: D1Result, menus: D1Result) => (rows.results as BookingRow[]).map((booking) => ({
    ...toBooking(booking, (menus.results as MenuRow[]).filter((menu) => menu.reservation_id === booking.id), visits),
    ...(rows === past && visits && { visitId: booking.visit_id })
  }));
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
  const visits = isAppApiEnabled(c.env, "visit");
  const found = id ? await readBooking(request, id, visits) : null;
  if (!found) return refuse(c, 404, "gone");
  const now = new Date(nowMs).toISOString();
  const person = await db.prepare(selectCustomers("c.id = ?")).bind(c.env.LINE_CHANNEL_ID ?? null, now, now, found.row.customer_id).first<CustomerRow>();
  if (!person) return refuse(c, 404, "gone");
  const { attendance, attendanceActions, visit, fee, canWriteNote, canReceive } = found;
  return answer(c, {
    ...(visits && { attendance, attendanceActions, visit, fee, canWriteNote, canReceive }),
    booking: found.booking, customer: toCustomer(person), phone: found.row.phone_normalized,
    notes: { allergy: found.row.allergy_notes, memo: found.row.memo }, can: found.can, clashes: found.clashes
  });
};
