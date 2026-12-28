import { base64UrlEncodeBytes } from "./service-account";

/** A Google event written by hand that the import left out because it overlaps something. It is shown, and holds no time. */
export type CalendarMemo = { id: string; storeId: string; title: string; startAt: string; endAt: string };

/**
 * The ledger's snapshot names the conflict row only while an overlap is the event's last outcome
 * (recordGoogleEventConflict), so an event deleted, freed, taken in or left out for another reason is not here, and
 * times are never compared to guess it (specs/034-calendar-memos).
 * The snapshot has no CHECK: one row that is not JSON must not take the whole calendar down with it.
 * The plus keeps D1 on the index by status: few of all the events that a calendar ever had are conflicts.
 */
export const MEMOS_SQL = `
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
 * The booking that was made of a plan, unless it was cancelled or somebody has changed the plan in Google since: such a plan
 * is left over, wherever the booking is now. A changed one may be about something new. `plan` names a row of
 * google_calendar_events.
 */
export const bookingOfPlanSql = (plan: string) => `(
  SELECT booking.id FROM google_calendar_conflicts made
  JOIN reservations booking ON booking.id = made.reservation_id AND booking.status IN ('confirmed', 'completed', 'no_show')
  WHERE made.calendar_id = ${plan}.calendar_id AND made.google_event_id = ${plan}.google_event_id AND made.store_id = ${plan}.store_id
    AND made.d1_safe_snapshot_json = json_object('booked_etag', ${plan}.google_etag)
  LIMIT 1
)`;

/** What the operators' app needs besides: which event it is, and the booking it is left over from. */
export type AppMemo = CalendarMemo & { calendarId: string; eventId: string; bookingId: string | null };

export const appMemosStatement = (db: D1Database, { from, to }: { from: string; to: string }) =>
  db.prepare(`
    SELECT memo.id, memo.storeId, memo.title, memo.startAt, memo.endAt, memo.calendarId, memo.eventId, ${bookingOfPlanSql("plan")} AS bookingId
    FROM (${MEMOS_SQL}) memo JOIN google_calendar_events plan ON plan.calendar_id = memo.calendarId AND plan.google_event_id = memo.eventId
    WHERE memo.startAt < ? AND memo.endAt > ?
    ORDER BY memo.startAt, memo.id
  `).bind(to, from);

/** Where Google shows one event. Not in Google's reference: its own `htmlLink` has this address, with some calendar domains shortened. */
export const googleEventUrl = (calendarId: string, eventId: string) =>
  `https://www.google.com/calendar/event?eid=${base64UrlEncodeBytes(new TextEncoder().encode(`${eventId} ${calendarId}`))}`;

/**
 * Whether anything but its own block has a part of a plan's time. `plan` names a row with storeId, resourceId, startAt,
 * endAt and blockId. A Minimo booking that came to a partly taken time holds the free part and takes the rest once that is
 * free (minimo/inbound.ts), so its whole time counts, except for what the plan's block held before the booking came.
 * None is longer than twelve hours, and that bound keeps the index from reading every block before the plan.
 */
export const isTimeTakenSql = (plan: string) => `(
  EXISTS (
    SELECT 1 FROM slot_locks
    WHERE store_id = ${plan}.storeId AND resource_id = ${plan}.resourceId AND slot_at >= ${plan}.startAt AND slot_at < ${plan}.endAt
      AND NOT (owner_type = 'external_block' AND owner_id IS ${plan}.blockId)
  )
  OR EXISTS (
    SELECT 1 FROM external_blocks booking
    WHERE booking.store_id = ${plan}.storeId AND booking.resource_id = ${plan}.resourceId
      AND booking.source = 'minimo' AND booking.status = 'active'
      AND booking.start_at < ${plan}.endAt AND booking.end_at > ${plan}.startAt
      AND booking.start_at > strftime('%Y-%m-%dT%H:%M:%fZ', ${plan}.startAt, '-12 hours')
      AND NOT EXISTS (
        SELECT 1 FROM external_blocks own
        WHERE own.id = ${plan}.blockId AND own.status = 'active' AND own.resource_id = booking.resource_id
          AND own.start_at <= max(booking.start_at, ${plan}.startAt) AND own.end_at >= min(booking.end_at, ${plan}.endAt)
      )
  )
)`;

/** The Google event ids (`eventId`) of one calendar's memos, not yet over, whose whole time is free. */
export const freedMemosStatement = (
  db: D1Database,
  { storeId, calendarId, resourceId, now, limit }: { storeId: string; calendarId: string; resourceId: string; now: string; limit: number }
) =>
  db.prepare(`
    SELECT eventId FROM (SELECT *, ? AS resourceId FROM (${MEMOS_SQL})) memo
    WHERE storeId = ? AND calendarId = ? AND endAt > ? AND NOT ${isTimeTakenSql("memo")}
    ORDER BY startAt, id LIMIT ?
  `).bind(resourceId, storeId, calendarId, now, limit);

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
