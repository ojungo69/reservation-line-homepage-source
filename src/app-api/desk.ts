import { normalizeBusinessHours, SLOT_STEP_MINUTES } from "../admin/operations";
import type { ClosureRow } from "../admin/settings-closures";
import { jstDayKey, jstDayRange, type JstDayRange } from "../admin/shared";
import { appMemosStatement, bookingOfPlanSql, googleEventUrl, type AppMemo } from "../google/calendar-memos";
import { normalizeForPii, redactEmailsAndPhones } from "../pii-normalize";
import { applyPhotoComboDuration, RESERVATION_INTERVAL_MINUTES, SLOT_LOCK_INTERVAL_MINUTES } from "../reservations/slot-times";
import { isAppApiEnabled } from "../runtime-config";
import { answer, refuse, type AppRequest } from "./auth";
import { readDelivery } from "./tell";

// One read carries everything the day screens show, taken in one transaction. The whole future is small (a few
// hundred bookings), so the app never mixes answers of different ages and never waits while a menu is changed.
const PAST_DAYS = 14;
const FUTURE_DAYS = 76;
/** From the start of the first day the plan shows to the end of the last. */
export const shownRange = (nowMs: number) => ({ from: jstDayRange(nowMs, -PAST_DAYS).startAt, to: jstDayRange(nowMs, FUTURE_DAYS).endAt });
export const ROW_LIMIT = 1000;
const MINUTE = 60_000;

export type Interval = readonly [start: number, end: number];
const span = ([start, end]: Interval) => ({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });

/** What is left of the open hours after everything that takes them, which comes sorted. No minimum length: the app joins neighbours. */
export const subtract = (open: readonly Interval[], busy: readonly Interval[]): Interval[] => open.flatMap(([start, end]) => {
  const free: Interval[] = [];
  let cursor = start;
  for (const [from, to] of busy) {
    if (from >= end) break;
    if (to <= cursor) continue;
    if (from > cursor) free.push([cursor, from]);
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) free.push([cursor, end]);
  return free;
});

const STATUS: Record<string, string> = {
  pending_approval: "pending", completed: "visited", cancelled_by_customer: "cancelled", cancelled_by_admin: "cancelled"
};

export type BookingRow = {
  visit_id: string | null; has_note: number;
  id: string; version: number; status: string; checked_in_at: string | null; store_id: string; start_at: string; end_at: string;
  created_at: string; pending_expires_at: string | null; customer_id: string; customer_name: string; service_id: string; service_name: string;
};

export const BOOKING_COLUMNS = `
  r.id, r.version, r.status, r.checked_in_at, r.store_id, r.start_at, r.end_at,
  strftime('%Y-%m-%dT%H:%M:%fZ', r.created_at) AS created_at, r.pending_expires_at,
  c.id AS customer_id, c.display_name AS customer_name, s.id AS service_id, s.name AS service_name,
  v.id AS visit_id, v.treatment_notes IS NOT NULL AS has_note
`;
export const BOOKING_FROM = `FROM reservations r JOIN customers c ON c.id = r.customer_id JOIN services s ON s.id = r.service_id
  LEFT JOIN customer_visits v ON r.status = 'completed' AND v.reservation_id = r.id
  AND v.customer_id = r.customer_id AND v.store_id = r.store_id AND v.status = 'valid'`;

export const attendanceOf = (row: BookingRow) => {
  if (row.status === "completed" || row.status === "no_show") return row.status;
  return row.status === "confirmed" && row.checked_in_at ? "checked_in" : "unrecorded";
};

export type MenuRow = { reservation_id: string; service_id: string; name_snapshot: string };

/** The stored deadline is always 24 hours after the request, which for a same-day visit is after the visit. */
export const answerBy = ({ pending_expires_at: deadline, start_at: start }: Pick<BookingRow, "pending_expires_at" | "start_at">) =>
  (deadline !== null && Date.parse(deadline) < Date.parse(start) ? deadline : start);

/** `end` is when the treatment ends; the stored end also covers the cleaning gap that keeps the slot taken. */
export const toBooking = (row: BookingRow, menus: readonly MenuRow[], visits: boolean) => ({
  ...(visits && ["confirmed", "completed", "no_show"].includes(row.status) && {
    attendance: attendanceOf(row), hasVisitNote: Boolean(row.has_note)
  }),
  id: row.id,
  version: row.version,
  status: row.status === "confirmed" && row.checked_in_at ? "visited" : STATUS[row.status] ?? row.status,
  storeId: row.store_id,
  start: row.start_at,
  end: new Date(Date.parse(row.end_at) - RESERVATION_INTERVAL_MINUTES * MINUTE).toISOString(),
  release: row.end_at,
  customer: { id: row.customer_id, name: row.customer_name },
  menus: menus.length > 0 ? menus.map((menu) => ({ id: menu.service_id, name: menu.name_snapshot })) : [{ id: row.service_id, name: row.service_name }],
  requestedAt: row.status === "pending_approval" ? row.created_at : null,
  answerBy: row.status === "pending_approval" ? answerBy(row) : null
});

const add = <Item>(lists: Map<string, Item[]>, key: string, item: Item) => {
  const list = lists.get(key);
  if (list) list.push(item);
  else lists.set(key, [item]);
};

/** Menus that add no time when booked with another one, asked of the same rule every booking path uses. */
const absorbedBy = (menu: { id: string; duration_minutes: number }, others: readonly { id: string; duration_minutes: number }[]) =>
  others.filter((other) => other.id !== menu.id && menu.duration_minutes > 0 && applyPhotoComboDuration([
    { id: menu.id, durationMinutes: menu.duration_minutes }, { id: other.id, durationMinutes: other.duration_minutes }
  ])[0] === 0).map((other) => other.id);

const BLOCK_LABELS: Record<string, string> = { minimo: "ミニモの予約", google_calendar: "Google の予定" };
const BLOCK_SOURCES: Record<string, string> = { minimo: "minimo", google_calendar: "google" };

/** People type phone numbers into the titles of their own events. The plan, which a device reads all at once, leaves the Japanese ones out. */
const masked = (text: string) => {
  const hidden = redactEmailsAndPhones(text, "[メール]", "[電話番号]", "[ID]");
  // The helper also rewrites the rest ("カラー" to "カラ-"), so a text with nothing to hide stays as it was typed.
  return hidden === normalizeForPii(text) ? text : hidden;
};

export type DeskClosureRow = Pick<ClosureRow, "id" | "store_id" | "starts_at" | "ends_at" | "reason">;

export type WeekHour = { store_id: string; weekday: number; opens_at: string; closes_at: string };
export const STORES = "SELECT id, name, timezone FROM stores ORDER BY name";
export const WEEK_HOURS = "SELECT store_id, weekday, opens_at, closes_at FROM store_business_hours WHERE active = 1";

export const closuresStatement = (db: D1Database, from: string, to: string, storeId?: string) =>
  db.prepare(`SELECT id, store_id, starts_at, ends_at, reason FROM store_closures
    WHERE ${storeId === undefined ? "" : "store_id = ? AND"} starts_at < ? AND ends_at > ? ORDER BY starts_at`)
    .bind(...(storeId === undefined ? [] : [storeId]), to, from);

export const openOn = (day: JstDayRange, week: WeekHour[], closed: DeskClosureRow[]) => {
  const dayMs = Date.parse(day.startAt), weekday = new Date(dayMs + 12 * 60 * MINUTE).getUTCDay();
  const planned = normalizeBusinessHours(week.filter((row) => row.weekday === weekday))
    .map(({ opensAt, closesAt }): Interval => [dayMs + opensAt * MINUTE, dayMs + closesAt * MINUTE]);
  const closing = closed.filter((closure) => closure.starts_at < day.endAt && closure.ends_at > day.startAt);
  const open = subtract(planned, closing.map(({ starts_at, ends_at }): Interval => [Date.parse(starts_at), Date.parse(ends_at)]));
  return { dayMs, open, closing };
};

export const toClosure = (row: DeskClosureRow) => ({
  id: row.id, storeId: row.store_id, start: row.starts_at, end: row.ends_at, label: row.reason && masked(row.reason)
});

export const blockLabel = (block: { source: string; title_snapshot: string | null }) =>
  (block.source === "minimo" ? BLOCK_LABELS.minimo : masked(block.title_snapshot?.trim() ?? "") || BLOCK_LABELS[block.source] || "予約を受けない時間");

export type BlockRow = {
  id: string; store_id: string; source: string; title_snapshot: string | null; start_at: string; end_at: string;
  calendar_id: string | null; google_event_id: string | null; booking_id: string | null;
};
/** Each block, and for a plan from Google the import's record of it, as long as the plan is in the calendar that the shop has now. */
export const BLOCKS = `
  SELECT b.id, b.store_id, b.resource_id, b.source, b.title_snapshot, b.start_at, b.end_at, plan.calendar_id, plan.google_event_id, ${bookingOfPlanSql("plan")} AS booking_id
  FROM external_blocks b JOIN stores s ON s.id = b.store_id
  LEFT JOIN google_calendar_events plan ON b.source = 'google_calendar' AND plan.calendar_id = s.google_calendar_id AND plan.google_event_id = b.google_event_id
    AND plan.store_id = b.store_id
`;

export const toBlock = (block: BlockRow) => ({
  id: block.id, storeId: block.store_id, start: block.start_at, end: block.end_at,
  source: BLOCK_SOURCES[block.source] ?? "desk",
  label: blockLabel(block),
  // Only a person changes such a plan, and only there.
  ...(block.calendar_id && block.google_event_id && { url: googleEventUrl(block.calendar_id, block.google_event_id) }),
  ...(block.booking_id && { bookingId: block.booking_id })
});

/** One block as the plan shows it, or null once it is gone. */
export const readBlock = async ({ db }: AppRequest, id: string) => {
  const row = await db.prepare(`${BLOCKS} WHERE b.id = ? AND b.status = 'active'`).bind(id).first<BlockRow>();
  return row && toBlock(row);
};

/** Whoever does not know what is still switched off looks for a button that is not there, or waits for a notice that never comes. */
const SWITCHED_OFF = {
  answer: "返事と入力は、まだ Web でしてください",
  change: "日時の変更とキャンセルは、まだ Web でしてください",
  push: "申込みの通知は、まだ Web とメールだけに来ます"
};

export const readDesk = async ({ c, db, nowMs }: AppRequest): Promise<Response> => {
  const { from, to } = shownRange(nowMs), today = jstDayRange(nowMs).startAt;
  const visits = isAppApiEnabled(c.env, "visit");
  const shown = "r.status IN ('pending_approval', 'confirmed', 'completed', 'no_show')";
  const inRange = `(r.start_at >= ? AND r.start_at < ? AND ${shown})`;
  const [delivery, results] = await Promise.all([readDelivery(db, c.env), db.batch([
    db.prepare(STORES),
    db.prepare("SELECT id, store_id FROM store_resources WHERE active = 1"),
    db.prepare("SELECT id, store_id, name, duration_minutes FROM services WHERE active = 1 ORDER BY name"),
    db.prepare(WEEK_HOURS),
    closuresStatement(db, from, to),
    db.prepare(`SELECT ${BOOKING_COLUMNS} ${BOOKING_FROM} WHERE ${inRange} ORDER BY r.start_at LIMIT ${ROW_LIMIT + 1}`).bind(from, to),
    db.prepare(`SELECT ${BOOKING_COLUMNS} ${BOOKING_FROM} WHERE r.status = 'pending_approval' LIMIT ${ROW_LIMIT + 1}`),
    db.prepare(`
      SELECT rs.reservation_id, rs.service_id, rs.name_snapshot FROM reservations r JOIN reservation_services rs ON rs.reservation_id = r.id
      WHERE ${inRange} OR r.status = 'pending_approval' ORDER BY rs.reservation_id, rs.display_order
    `).bind(from, to),
    db.prepare(`
      ${BLOCKS} WHERE b.status = 'active' AND b.start_at < ? AND b.end_at > ? ORDER BY b.start_at LIMIT ${ROW_LIMIT + 1}
    `).bind(to, from),
    // The lock rows, not the bookings, decide what can still be written, holds and other owners included.
    db.prepare(`
      SELECT sl.resource_id, sl.slot_at FROM store_resources sr
      JOIN slot_locks sl ON sl.store_id = sr.store_id AND sl.resource_id = sr.id AND sl.slot_at >= ? AND sl.slot_at < ?
      WHERE sr.active = 1
    `).bind(today, to),
    appMemosStatement(db, { from, to })
  ])]);
  const [stores, resources, services, weekHours, closures, booked, pending, menuRows, blocks, locks, memos] = results.map(({ results: rows }) => rows ?? []) as [
    { id: string; name: string }[], { id: string; store_id: string }[], { id: string; store_id: string; name: string; duration_minutes: number }[],
    WeekHour[], DeskClosureRow[],
    BookingRow[], BookingRow[], MenuRow[],
    (BlockRow & { resource_id: string })[],
    { resource_id: string; slot_at: string }[], AppMemo[]
  ];
  // A day that silently lacks a booking looks free. Say so instead.
  if ([booked, pending, blocks].some((rows) => rows.length > ROW_LIMIT)) return refuse(c, 500, "incomplete");

  const menusOf = new Map<string, MenuRow[]>();
  for (const row of menuRows) add(menusOf, row.reservation_id, row);
  const booking = (row: BookingRow) => toBooking(row, menusOf.get(row.id) ?? [], visits);
  const bookings = booked.map(booking);

  const uses = new Map<string, number>();
  for (const { menus } of bookings) for (const { id } of menus) uses.set(id, (uses.get(id) ?? 0) + 1);

  const busyOf = new Map<string, Interval[]>();
  for (const { resource_id, slot_at } of locks) add(busyOf, resource_id, [Date.parse(slot_at), Date.parse(slot_at) + SLOT_LOCK_INTERVAL_MINUTES * MINUTE]);
  for (const { resource_id, start_at, end_at } of blocks) add(busyOf, resource_id, [Date.parse(start_at), Date.parse(end_at)]);
  for (const busy of busyOf.values()) busy.sort((a, b) => a[0] - b[0]);

  const hours = stores.flatMap(({ id: storeId }) => {
    const own = resources.filter((resource) => resource.store_id === storeId);
    // Which chair a booking takes is only clear when there is one; otherwise nothing is offered.
    const busy = own.length === 1 ? busyOf.get(own[0].id) ?? [] : null;
    const week = weekHours.filter((row) => row.store_id === storeId), closed = closures.filter((closure) => closure.store_id === storeId);
    return Array.from({ length: PAST_DAYS + FUTURE_DAYS + 1 }, (_, index) => {
      const { dayMs, open, closing } = openOn(jstDayRange(nowMs, index - PAST_DAYS), week, closed);
      const reason = closing.map((closure) => closure.reason?.trim()).filter(Boolean).join("、");
      return {
        storeId, date: jstDayKey(dayMs), open: open.map(span),
        free: busy ? subtract(subtract(open, [[0, nowMs]]), busy).map(span) : [],
        closure: closing.length > 0 ? masked(reason) || "休業" : null
      };
    }).filter((day) => day.open.length > 0 || day.closure !== null);
  });

  return answer(c, {
    now: new Date(nowMs).toISOString(), from: jstDayKey(Date.parse(from)), to: jstDayKey(Date.parse(to) - 1),
    stores: stores.map(({ id, name }) => ({ id, name })),
    menus: services
      .map((menu) => {
        const within = absorbedBy(menu, services.filter((other) => other.store_id === menu.store_id));
        return { id: menu.id, storeId: menu.store_id, name: menu.name, minutes: menu.duration_minutes, ...(within.length > 0 && { within }) };
      })
      .sort((a, b) => (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0)),
    rules: { cleaning: RESERVATION_INTERVAL_MINUTES, step: SLOT_STEP_MINUTES },
    hours, bookings,
    blocks: blocks.map(toBlock),
    closureList: closures.map(toClosure),
    // Not one of the alerts: they are lines on the screen, and nobody misses this while Google still takes such events.
    holds: isAppApiEnabled(c.env, "hold"),
    adopts: isAppApiEnabled(c.env, "adopt"),
    registers: isAppApiEnabled(c.env, "register"),
    edits: isAppApiEnabled(c.env, "edit"),
    profiles: isAppApiEnabled(c.env, "profile"),
    closures: isAppApiEnabled(c.env, "closure"),
    visits,
    finds: isAppApiEnabled(c.env, "find"),
    transfers: isAppApiEnabled(c.env, "transfer") && isAppApiEnabled(c.env, "change"),
    series: isAppApiEnabled(c.env, "series") && isAppApiEnabled(c.env, "answer"),
    canSetHours: isAppApiEnabled(c.env, "hours"),
    stats: isAppApiEnabled(c.env, "stats"),
    // They hold no time, so `free` above does not know them.
    memos: memos.map((memo) => ({
      id: memo.id, storeId: memo.storeId, start: memo.startAt, end: memo.endAt, label: masked(memo.title), url: googleEventUrl(memo.calendarId, memo.eventId),
      ...(memo.bookingId && { bookingId: memo.bookingId })
    })),
    requests: pending.map(booking).sort((a, b) => Date.parse(a.answerBy ?? a.start) - Date.parse(b.answerBy ?? b.start) || a.start.localeCompare(b.start)),
    alerts: [
      ...(delivery === "none" ? [{ kind: "line", text: "今月の LINE は使い切りました。来月 1 日まで、お客様に知らせは届きません" }] : []),
      ...(["answer", "change", "push"] as const).filter((group) => !isAppApiEnabled(c.env, group)).map((group) => ({ kind: group, text: SWITCHED_OFF[group] }))
    ]
  });
};
