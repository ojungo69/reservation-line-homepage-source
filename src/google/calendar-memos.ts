/** A Google event written by hand that the import left out because it overlaps something. It is shown, and holds no time. */
export type CalendarMemo = { id: string; storeId: string; title: string; startAt: string; endAt: string };

/**
 * The ledger's snapshot names the conflict row only while an overlap is the event's last outcome
 * (recordGoogleEventConflict), so an event deleted, freed, taken in or left out for another reason is not here, and
 * times are never compared to guess it (specs/034-calendar-memos).
 * The snapshot has no CHECK: one row that is not JSON must not take the whole calendar down with it.
 * The plus keeps D1 on the index by status: few of all the events that a calendar ever had are conflicts.
 */
const MEMOS_SQL = `
  SELECT c.id, e.store_id AS storeId, e.calendar_id AS calendarId, e.google_event_id AS eventId, e.external_block_id AS blockId,
    COALESCE(json_extract(c.google_safe_snapshot_json, '$.summary'), '（タイトルなし）') AS title,
    json_extract(c.google_safe_snapshot_json, '$.start_at') AS startAt,
    json_extract(c.google_safe_snapshot_json, '$.end_at') AS endAt
  FROM google_calendar_events e
  JOIN google_calendar_conflicts c ON c.id = CASE WHEN json_valid(e.google_safe_snapshot_json)
    THEN json_extract(e.google_safe_snapshot_json, '$.overlap_conflict_id') END
  JOIN stores s ON s.id = e.store_id AND s.google_calendar_id = +e.calendar_id
  WHERE e.status = 'conflict'`;

/** The memos of a period, by overlap, as CalendarMemo rows. */
export const calendarMemosStatement = (
  db: D1Database,
  { from, to, storeId = null }: { from: string; to: string; storeId?: string | null }
) =>
  db.prepare(`
    SELECT id, storeId, title, startAt, endAt FROM (${MEMOS_SQL})
    WHERE (? IS NULL OR storeId = ?) AND startAt < ? AND endAt > ?
    ORDER BY startAt, id
  `).bind(storeId, storeId, to, from);

/**
 * The Google event ids (`eventId`) of one calendar's memos, not yet over, whose whole time is free. Their own block may
 * still hold a part of it. A Minimo booking can hold only some of its time while it waits for the rest, so it comes first.
 */
export const freedMemosStatement = (
  db: D1Database,
  { storeId, calendarId, resourceId, now, limit }: { storeId: string; calendarId: string; resourceId: string; now: string; limit: number }
) =>
  db.prepare(`
    SELECT eventId FROM (${MEMOS_SQL}) memo
    WHERE storeId = ? AND calendarId = ? AND endAt > ?
      AND NOT EXISTS (
        SELECT 1 FROM slot_locks
        WHERE store_id = memo.storeId AND resource_id = ? AND slot_at >= memo.startAt AND slot_at < memo.endAt
          AND NOT (owner_type = 'external_block' AND owner_id IS memo.blockId)
      )
      AND NOT EXISTS (
        SELECT 1 FROM external_blocks
        WHERE store_id = memo.storeId AND resource_id = ? AND source = 'minimo' AND status = 'active'
          AND start_at < memo.endAt AND end_at > memo.startAt
      )
    ORDER BY startAt, id LIMIT ?
  `).bind(storeId, calendarId, now, resourceId, resourceId, limit);

/** The titles by which staff mark a plan as their own copy of a Minimo booking. */
export const isMinimoTitleSql = (column: string) => `(${column} LIKE '%minimo%' OR ${column} LIKE '%ミニモ%')`;

/** The memos of a period as busy time: on the resource the import would have used, and without a title. */
export const memoTimesStatement = (db: D1Database, { from, to, storeId }: { from: string; to: string; storeId: string }) =>
  db.prepare(`
    SELECT resource.id AS resourceId, startAt, endAt, ${isMinimoTitleSql("title")} AS minimoOrigin
    FROM (${MEMOS_SQL}) memo
    JOIN store_resources resource ON resource.id = (
      SELECT id FROM store_resources WHERE store_id = memo.storeId AND resource_type = 'staff_calendar' AND active = 1 ORDER BY id LIMIT 1
    )
    WHERE storeId = ? AND startAt < ? AND endAt > ?
    ORDER BY startAt, endAt, minimoOrigin
  `).bind(storeId, to, from);
