import { orderedCustomerVisit } from "../admin/customers";
import { normalizeBusinessHours, reservationFilters, storeClockRanges } from "../admin/operations";
import { jstDayRangeFromKey, type JstDayRange } from "../admin/shared";
import { errorText } from "../logging";
import { answer, refuse, type AppRequest } from "./auth";
import {
  closuresStatement, openOn, ROW_LIMIT, STORES, subtract, WEEK_HOURS,
  type BookingRow, type DeskClosureRow, type Interval, type WeekHour
} from "./desk";

const COUNTED = new Set(["confirmed", "checked_in", "completed", "no_show"]);
type VisitCounts = { store_id: string; visits: number; customers: number; firsts: number };
type Booking = Pick<BookingRow, "store_id" | "status" | "start_at" | "end_at">;

const monthHours = (days: JstDayRange[], timezone: string, week: WeekHour[], closed: DeskClosureRow[]) => {
  if (timezone === "Asia/Tokyo") return days.flatMap((day) => openOn(day, week, closed).open);
  const start = Date.parse(days[0].startAt), end = Date.parse(days[days.length - 1].endAt);
  const planned: Interval[] = [];
  for (const part of storeClockRanges(start, end, timezone)) {
    for (const hour of normalizeBusinessHours(week.filter((row) => row.weekday === part.weekday))) {
      const from = Math.max(part.start, part.midnight + hour.opensAt * 60_000);
      const to = Math.min(part.end, part.midnight + hour.closesAt * 60_000);
      if (from < to) planned.push([from, to]);
    }
  }
  return subtract(planned, closed.map(({ starts_at, ends_at }) => [Date.parse(starts_at), Date.parse(ends_at)]));
};

// A weekday can have several windows, even overlapping ones.
const minutes = (spans: Interval[]) => {
  let total = 0, until = -Infinity;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return total / 60_000;
};

export const readMonthStats = async ({ c, db, body, nowMs }: AppRequest) => {
  const { month } = body;
  if (Object.keys(body).length !== 1 || typeof month !== "string") return refuse(c, 400, "invalid");
  const [year, monthNumber] = month.split("-").map(Number);
  const count = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const period = { from: `${month}-01`, to: `${month}-${count}` };
  const filters = reservationFilters("r", null, undefined, new Set([...COUNTED, "cancelled_by_admin", "cancelled_by_customer"]));
  const start = jstDayRangeFromKey(period.from)?.startAt, end = jstDayRangeFromKey(period.to)?.endAt;
  if (!filters.ok || !start || !end) return refuse(c, 400, "invalid");
  const days = Array.from({ length: count }, (_, i) => jstDayRangeFromKey(`${month}-${String(i + 1).padStart(2, "0")}`)!);
  const asOf = new Date(nowMs).toISOString(), estimated = start <= asOf;
  let batch;
  try {
    batch = await db.batch([
      db.prepare(STORES),
      db.prepare(WEEK_HOURS),
      closuresStatement(db, start, end),
      db.prepare(`SELECT r.store_id, r.status, r.start_at, r.end_at FROM reservations r
        WHERE r.start_at < ? AND r.end_at > ? AND ${filters.conditions.join(" AND ")} ORDER BY r.start_at`).bind(end, start, ...filters.params),
      db.prepare(`
        WITH monthly AS MATERIALIZED (
          SELECT id, store_id, customer_id FROM customer_visits WHERE status = 'valid' AND (
            (length(visited_at) = 10 AND visited_at BETWEEN ? AND ?) OR
            (length(visited_at) <> 10 AND visited_at >= ? AND visited_at < ?)
          )
        ), first_visits AS (
          SELECT (SELECT cv.id ${orderedCustomerVisit("v.customer_id", "ASC", false)}) AS id
          FROM monthly v GROUP BY v.customer_id
        )
        SELECT store_id, COUNT(*) AS visits, COUNT(DISTINCT customer_id) AS customers,
          SUM(id IN (SELECT id FROM first_visits)) AS firsts FROM monthly GROUP BY store_id
      `).bind(period.from, period.to, start, end)
    ]);
  } catch (error) {
    console.error("[app-api] monthly stats failed", { error: errorText(error) });
    return refuse(c, 500, "failed");
  }
  const [shops, hours, closures, bookings, counts] = batch.map(({ results }) => results) as [
    { id: string; timezone: string }[], WeekHour[], DeskClosureRow[], Booking[], VisitCounts[]
  ];
  if (closures.length > ROW_LIMIT) return refuse(c, 500, "incomplete");

  const stores = shops.map(({ id: storeId, timezone }) => {
    const week = hours.filter((row) => row.store_id === storeId), closed = closures.filter((row) => row.store_id === storeId);
    const open = monthHours(days, timezone, week, closed);
    const own = bookings.filter((row) => row.store_id === storeId);
    const started = own.filter((row) => row.start_at >= start);
    const busy = own.filter((row) => COUNTED.has(row.status) && row.status !== "no_show")
      .map(({ start_at, end_at }): Interval => [Date.parse(start_at), Date.parse(end_at)]);
    const openMinutes = minutes(open);
    const { visits = 0, customers = 0, firsts = 0 } = counts.find((row) => row.store_id === storeId) ?? {};
    return {
      storeId, bookings: started.filter((row) => COUNTED.has(row.status)).length, visits, noShows: started.filter((row) => row.status === "no_show").length,
      cancelled: {
        shop: started.filter((row) => row.status === "cancelled_by_admin").length,
        customer: started.filter((row) => row.status === "cancelled_by_customer").length
      },
      newCustomers: firsts, returningCustomers: customers - firsts,
      openMinutes, usedMinutes: openMinutes - minutes(subtract(open, busy)), estimated
    };
  });
  return answer(c, { month, asOf, stores });
};
