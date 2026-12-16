import { sha256Hex } from "../crypto-utils";
import { pendingMinimoRestoreSql } from "../minimo/calendar-restore";
import { cancelUnreadBody } from "../outbound-timeout";

type MinimoEvent = {
  status?: unknown;
  etag?: unknown;
  visibility?: unknown;
  attendees?: unknown;
  attendeesOmitted?: unknown;
  recurrence?: unknown;
  recurringEventId?: unknown;
  start?: { date?: unknown };
  end?: { date?: unknown };
  extendedProperties?: { private?: Record<string, unknown> };
};

// A copied marker alone cannot identify an event. Callers must first match its calendar and event ID.
export function hasPrivateMinimoOwner(event: unknown, storeId: string, blockId: string): event is MinimoEvent & { etag: string } {
  if (!event || typeof event !== "object") return false;
  const entry = event as MinimoEvent;
  if (entry.status !== "confirmed" || entry.visibility !== "private" || entry.attendeesOmitted) return false;
  if (entry.recurrence || entry.recurringEventId || entry.start?.date || entry.end?.date) return false;
  if (entry.attendees !== undefined && (!Array.isArray(entry.attendees) || entry.attendees.length > 0)) return false;
  const owner = entry.extendedProperties?.private;
  if (owner?.app !== "reservation-line-homepage" || owner.owner_type !== "external_block"
    || owner.store_id !== storeId || owner.external_block_id !== blockId) return false;
  const tag = entry.etag;
  return typeof tag === "string" && tag.length > 0 && tag.length <= 512 && tag === tag.trim() && tag !== "*"
    && !/[\r\n,]/.test(tag);
}

type Create = { google_event_id: string; calendar_id: string };
type Target = { ok: true; eventId: string | null; createId?: string; tag?: string; alreadyDeleted?: boolean }
  | { ok: false; reason: string };
type MinimoRequest = {
  db: D1Database;
  row: {
    job_id: string; owner_id: string; store_id: string; calendar_id: string;
    google_event_id: string | null; google_action: string; start_at: string; end_at: string;
    block_resource: string | null; minimo_staff_id: string | null; minimo_reservation_id: string | null;
  };
  claim: { attempts: number; lockedUntil: string };
  now: () => number;
  accessToken: string;
  fetcher: typeof fetch;
  calendarPath: string;
  lookup: () => Promise<{ ok: true; eventId: string | null; hasMore: boolean } | { ok: false; reason: string }>;
};

const unverified = { ok: false, reason: "minimo-calendar-event-unverified" } as const;

// Check the same owner, schedule, destination and live job after the provider read. The first
// POST reserves its ID here before any write to the calendar.
async function authorize(input: MinimoRequest, id: string, create = false) {
  const { row, db, claim } = input;
  const check = `FROM external_blocks b JOIN stores s ON s.id=b.store_id
    JOIN calendar_sync_jobs j ON j.owner_type='external_block' AND j.owner_id=b.id
    WHERE b.id=? AND b.store_id=? AND s.google_calendar_id=? AND b.source='minimo' AND b.status=?
      AND b.resource_id=? AND b.minimo_reservation_id=? AND b.minimo_staff_id=? AND b.start_at=? AND b.end_at=?
      AND j.id=? AND j.google_action=? AND j.status='processing' AND j.attempts=? AND j.locked_until=? AND j.locked_until>?
      AND NOT EXISTS (SELECT 1 FROM external_blocks x WHERE x.google_event_id=? AND x.id<>b.id)
      AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.google_event_id=?)
      AND NOT EXISTS (SELECT 1 FROM google_calendar_events g WHERE g.calendar_id=s.google_calendar_id AND g.google_event_id=?
        AND (g.store_id<>b.store_id OR g.source_type<>'external_block' OR g.external_block_id IS NOT b.id))
      AND NOT EXISTS (SELECT 1 FROM google_calendar_events g WHERE g.external_block_id=b.id
        AND ((g.status='active' AND g.google_event_id<>?)
          OR (g.google_event_id=? AND (g.store_id<>b.store_id OR g.calendar_id<>s.google_calendar_id))
          OR (j.google_action='upsert' AND b.google_event_id IS NULL AND (${pendingMinimoRestoreSql}))))`;
  const args = [row.owner_id, row.store_id, row.calendar_id, row.google_action === "delete" ? "cancelled" : "active",
    row.block_resource, row.minimo_reservation_id, row.minimo_staff_id, row.start_at, row.end_at,
    row.job_id, row.google_action, claim.attempts, claim.lockedUntil, new Date(input.now()).toISOString(), id, id, id, id, id];
  if (create) {
    const written = await db.prepare(`INSERT INTO minimo_calendar_creations (external_block_id,calendar_id,google_event_id)
      SELECT b.id,s.google_calendar_id,? ${check} AND b.google_event_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM minimo_calendar_creations WHERE external_block_id=b.id)`).bind(id, ...args).run();
    return written.meta.changes === 1;
  }
  const match = row.google_event_id ? "b.google_event_id=?" : `b.google_event_id IS NULL
    AND EXISTS (SELECT 1 FROM minimo_calendar_creations c WHERE c.external_block_id=b.id
      AND c.calendar_id=s.google_calendar_id AND c.google_event_id=?)`;
  return !!await db.prepare(`SELECT 1 ${check} AND ${match}`).bind(...args, id).first();
}

async function inspect(input: MinimoRequest, id: string) {
  const fields = "id,etag,status,visibility,attendeesOmitted,attendees(responseStatus),extendedProperties(private),"
    + "recurrence,recurringEventId,start(date),end(date)";
  const url = input.calendarPath + "/" + encodeURIComponent(id) + "?" + new URLSearchParams({ fields });
  try {
    const response = await input.fetcher(url, {
      method: "GET", signal: AbortSignal.timeout(3000), headers: { Authorization: `Bearer ${input.accessToken}` }
    });
    if (!response.ok) {
      await cancelUnreadBody(response);
      return { status: response.status };
    }
    const event = await response.json() as { id?: unknown; status?: unknown };
    if (event?.id !== id) return { error: unverified };
    if (event.status === "cancelled") return { status: 410 };
    if (!hasPrivateMinimoOwner(event, input.row.store_id, input.row.owner_id)) return { error: unverified };
    return { tag: event.etag };
  } catch {
    return { error: { ok: false, reason: "google-fetch-failed" } as const };
  }
}

async function prepareNew(input: MinimoRequest): Promise<Target> {
  // Even a single marker can be a copy of an event with no surviving local link.
  const found = await input.lookup();
  if (!found.ok) return found;
  if (found.eventId || found.hasMore) return unverified;
  if (input.row.google_action === "delete") return { ok: true, eventId: null };
  const createId = "mn01" + crypto.randomUUID().replaceAll("-", "");
  return await authorize(input, createId, true) ? { ok: true, eventId: null, createId } : unverified;
}

// Only a DELETE actually sent to this calendar and event can leave this evidence.
const deletionKey = (row: MinimoRequest["row"], id: string) =>
  sha256Hex(JSON.stringify(["minimo-delete-unconfirmed", row.store_id, row.calendar_id, row.owner_id, id]));

export async function noteUncertainMinimoDelete(db: D1Database, row: MinimoRequest["row"], id: string) {
  await db.prepare(`INSERT OR IGNORE INTO audit_logs (id,actor_type,actor_id,action,target_type,target_id)
    VALUES (?,'system','calendar_sync','minimo_delete_unconfirmed','external_block',?)`)
    .bind(await deletionKey(row, id), row.owner_id).run();
}

async function wasDeleteSent(input: MinimoRequest, id: string) {
  return input.db.prepare(`SELECT 1 FROM audit_logs WHERE id=? AND action='minimo_delete_unconfirmed'
    AND target_type='external_block' AND target_id=?`).bind(await deletionKey(input.row, id), input.row.owner_id).first();
}

// A reactivation can race with a DELETE whose response was lost. Retire only a proven tombstone.
async function retireDeletedTarget(input: MinimoRequest, id: string) {
  const { db, row, claim } = input;
  const now = new Date(input.now()).toISOString();
  await db.batch([
    db.prepare(`INSERT INTO google_calendar_events
      (id,store_id,calendar_id,google_event_id,external_block_id,source_type,status,last_seen_at,last_imported_at)
      SELECT ?,b.store_id,s.google_calendar_id,?,b.id,'external_block','deleted',?,?
      FROM external_blocks b JOIN stores s ON s.id=b.store_id
      WHERE b.id=? AND b.store_id=? AND s.google_calendar_id=? AND b.status='active' AND b.source='minimo'
        AND (b.google_event_id=? OR (b.google_event_id IS NULL AND EXISTS (
          SELECT 1 FROM minimo_calendar_creations c WHERE c.external_block_id=b.id
            AND c.calendar_id=s.google_calendar_id AND c.google_event_id=?)))
        AND EXISTS (SELECT 1 FROM calendar_sync_jobs WHERE id=? AND status='processing'
          AND attempts=? AND locked_until=? AND locked_until>?)
      ON CONFLICT(calendar_id,google_event_id) DO UPDATE SET status='deleted', last_seen_at=excluded.last_seen_at
        WHERE external_block_id=excluded.external_block_id AND store_id=excluded.store_id`)
      .bind(crypto.randomUUID(), id, now, now, row.owner_id, row.store_id, row.calendar_id,
        id, id, row.job_id, claim.attempts, claim.lockedUntil, now),
    db.prepare(`UPDATE external_blocks SET google_event_id=NULL,google_event_etag=NULL,updated_at=?
      WHERE id=? AND changes()=1`).bind(now, row.owner_id),
    finishMinimoCreation(db, row.owner_id, row.calendar_id, id)
  ]);
}

export async function prepareMinimoTarget(input: MinimoRequest): Promise<Target> {
  const { db, row } = input;
  const pending = row.google_event_id ? null : await db.prepare(`SELECT calendar_id, google_event_id
    FROM minimo_calendar_creations WHERE external_block_id = ?`).bind(row.owner_id).first<Create>();
  if (pending && pending.calendar_id !== row.calendar_id) return unverified;
  const id = row.google_event_id ?? pending?.google_event_id;
  if (!id) return prepareNew(input);
  const result = await inspect(input, id);
  if (result.error) return result.error;
  if (!await authorize(input, id)) return unverified;
  if (result.tag) return { ok: true, eventId: id, tag: result.tag };
  if (row.google_action === "delete") {
    // Repeated 404s still cannot distinguish a delayed creation from a lost POST.
    if (result.status === 410 || (!pending && result.status === 404)) return { ok: true, eventId: id, alreadyDeleted: true };
  } else if (result.status === 410 && await wasDeleteSent(input, id)) {
    await retireDeletedTarget(input, id);
  } else if (pending && result.status === 404 && !await wasDeleteSent(input, id)) {
    return { ok: true, eventId: null, createId: id };
  }
  return { ok: false, reason: `google-http-${result.status}` };
}

// Place directly after the guarded link or unlink. An expired claim must leave the reservation intact.
export function finishMinimoCreation(db: D1Database, blockId: string, calendarId: string, eventId: string) {
  return db.prepare(`DELETE FROM minimo_calendar_creations
    WHERE external_block_id=? AND calendar_id=? AND google_event_id=? AND changes()=1`).bind(blockId, calendarId, eventId);
}
