/** A Google event written by hand that the import left out because it overlaps something. It is shown, and holds no time. */
export type CalendarMemo = { id: string; storeId: string; title: string; startAt: string; endAt: string };

/**
 * The memos of a period, by overlap, as CalendarMemo rows. The ledger's snapshot names the conflict row only while
 * an overlap is the event's last outcome (recordGoogleEventConflict), so an event deleted, freed, taken in or left out
 * for another reason is not here, and times are never compared to guess it (specs/034-calendar-memos).
 * The snapshot has no CHECK: one row that is not JSON must not take the whole calendar down with it.
 */
export const calendarMemosStatement = (
  db: D1Database,
  { from, to, storeId = null }: { from: string; to: string; storeId?: string | null }
) =>
  db.prepare(`
    SELECT id, storeId, title, startAt, endAt FROM (
      SELECT c.id, c.store_id AS storeId,
        substr(COALESCE(json_extract(c.google_safe_snapshot_json, '$.summary'), '（タイトルなし）'), 1, 512) AS title,
        json_extract(c.google_safe_snapshot_json, '$.start_at') AS startAt,
        json_extract(c.google_safe_snapshot_json, '$.end_at') AS endAt
      FROM google_calendar_events e
      JOIN google_calendar_conflicts c ON c.id = CASE WHEN json_valid(e.google_safe_snapshot_json)
        THEN json_extract(e.google_safe_snapshot_json, '$.overlap_conflict_id') END
      JOIN stores s ON s.id = c.store_id AND s.google_calendar_id = e.calendar_id
      WHERE e.status = 'conflict' AND (? IS NULL OR c.store_id = ?)
    )
    WHERE startAt < ? AND endAt > ?
    ORDER BY startAt, id
  `).bind(storeId, storeId, to, from);
