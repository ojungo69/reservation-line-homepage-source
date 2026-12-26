/** A Google event written by hand that the import left out because it overlaps something. It is shown, and holds no time. */
export type CalendarMemo = { id: string; storeId: string; title: string; startAt: string; endAt: string };

type CalendarMemoRow = { id: string; store_id: string; title: string | null; start_at: string; end_at: string };

/**
 * The memos of a period, by overlap. The ledger names the conflict row only while an overlap is the event's
 * last outcome (recordGoogleEventConflict), so an event deleted, freed, taken in or left out for another
 * reason is not here, and times are never compared to guess it (specs/034-calendar-memos).
 */
export const calendarMemosStatement = (
  db: D1Database,
  { from, to, storeId = null }: { from: string; to: string; storeId?: string | null }
) =>
  db.prepare(`
    SELECT id, store_id, title, start_at, end_at FROM (
      SELECT c.id, c.store_id,
        json_extract(c.google_safe_snapshot_json, '$.summary') AS title,
        json_extract(c.google_safe_snapshot_json, '$.start_at') AS start_at,
        json_extract(c.google_safe_snapshot_json, '$.end_at') AS end_at
      FROM google_calendar_events e
      JOIN google_calendar_conflicts c ON c.id = json_extract(e.google_safe_snapshot_json, '$.overlap_conflict_id')
      JOIN stores s ON s.id = c.store_id AND s.google_calendar_id = e.calendar_id
      WHERE e.status = 'conflict' AND (? IS NULL OR c.store_id = ?)
    )
    WHERE start_at < ? AND end_at > ?
    ORDER BY start_at, id
  `).bind(storeId, storeId, to, from);

export const toCalendarMemos = (rows: unknown[] | undefined): CalendarMemo[] =>
  ((rows ?? []) as CalendarMemoRow[]).map((row) => ({
    id: row.id,
    storeId: row.store_id,
    title: row.title ?? "（タイトルなし）",
    startAt: row.start_at,
    endAt: row.end_at
  }));
