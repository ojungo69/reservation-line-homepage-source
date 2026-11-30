import { isJstDayKey, jstDayRangeFromKey } from "./shared";

// specs/008-admin-calendar-ux API-32: per-JST-day reservation counts for the month view.
// Read-only, and deliberately carries no customer field.

// The 6-week, Monday-start month grid.
const MONTH_COUNTS_MAX_DAYS = 42;
const DAY_MS = 24 * 60 * 60 * 1000;

// Mirrors SCHEDULE_HIDDEN_STATUSES in admin-app/src/lib/timeline.ts, which the day and
// week views use: the same reservations are counted here as are drawn there.
const HIDDEN_STATUSES = ["cancelled_by_admin", "cancelled_by_customer", "rejected", "no_show", "expired"] as const;

export type AdminMonthCountDay = { date: string; count: number; byStatus: Record<string, number> };

export type AdminMonthCountsOutcome =
  | { ok: true; from: string; to: string; days: AdminMonthCountDay[] }
  | { ok: false; reason: "invalid_date" | "invalid_range" | "range_too_large" };

export async function countAdminReservationsByDay(input: {
  db: D1Database;
  from: string | null;
  to: string | null;
  // The caller decides the store: the admin's own for staff, the optional filter otherwise.
  storeId: string | null;
}): Promise<AdminMonthCountsOutcome> {
  const { from, to } = input;
  if (from === null || to === null || !isJstDayKey(from) || !isJstDayKey(to)) {
    return { ok: false, reason: "invalid_date" };
  }
  const fromRange = jstDayRangeFromKey(from);
  const toRange = jstDayRangeFromKey(to);
  if (!fromRange || !toRange) return { ok: false, reason: "invalid_date" };
  const startMs = Date.parse(fromRange.startAt);
  const span = Math.round((Date.parse(toRange.startAt) - startMs) / DAY_MS) + 1;
  if (span < 1) return { ok: false, reason: "invalid_range" };
  if (span > MONTH_COUNTS_MAX_DAYS) return { ok: false, reason: "range_too_large" };

  const hidden = HIDDEN_STATUSES.map(() => "?").join(",");
  const result = await input.db
    .prepare(
      `SELECT strftime('%Y-%m-%d', reservations.start_at, '+9 hours') AS day,
              CASE WHEN reservations.status = 'confirmed' AND reservations.checked_in_at IS NOT NULL
                   THEN 'checked_in' ELSE reservations.status END AS bucket,
              COUNT(*) AS n
         FROM reservations
        WHERE reservations.start_at >= ?
          AND reservations.start_at < ?
          AND reservations.status NOT IN (${hidden})
          ${input.storeId ? "AND reservations.store_id = ?" : ""}
        GROUP BY day, bucket`
    )
    .bind(fromRange.startAt, toRange.endAt, ...HIDDEN_STATUSES, ...(input.storeId ? [input.storeId] : []))
    .all<{ day: string; bucket: string; n: number }>();

  const days: AdminMonthCountDay[] = Array.from({ length: span }, (_, i) => ({
    date: new Date(startMs + i * DAY_MS + 9 * 60 * 60 * 1000).toISOString().slice(0, 10),
    count: 0,
    byStatus: {}
  }));
  const byDate = new Map(days.map((day) => [day.date, day]));
  for (const row of result.results ?? []) {
    const day = byDate.get(row.day);
    if (!day) continue;
    day.count += row.n;
    day.byStatus[row.bucket] = row.n;
  }
  return { ok: true, from, to, days };
}
