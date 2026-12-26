import { parseDateJstToUtcIso } from "../date-parse";
import { memoTimesStatement } from "../google/calendar-memos";
import { compareMinimoIds, type MinimoAccount } from "./config";
import { GOOGLE_MINIMO_COPY_SQL } from "./inbound";
import type { MinimoSchedule } from "./schedule";

type BusyInterval = {
  resourceId: string | null; startAt: string; endAt: string;
  reservationId?: string; pendingExpiresAt?: string | null; reopenOnly?: boolean; minimoOrigin?: boolean;
};
export type AvailabilityInputs = {
  intervals: BusyInterval[];
  hours: { opensAt: string; closesAt: string }[];
};
export type ScheduleOwnership = { snapshot: MinimoSchedule; owned: Record<string, string[]> };

/** The starts still ahead. Minimo takes a start off its list once it has begun, which is nobody's edit. An unreadable time stays in. */
export function availabilityKey(schedule: MinimoSchedule, nowMs: number): string {
  return JSON.stringify(schedule.entries.map((entry) => ({
    staffId: entry.staffId,
    openSlots: entry.openSlots.filter((slot) => !(Date.parse(slot) <= nowMs)).sort((a, b) => a.localeCompare(b))
  })).sort((a, b) => compareMinimoIds(a.staffId, b.staffId)));
}

export type AvailabilityReview = {
  days: number; matchingDays: number; staffChangedDays: number; emptyDays: number;
  addedSlots: number; removedSlots: number; pastRemovedSlots: number; ownedOpenSlots: number;
};

// Compare the first read with the retained baseline. Only counts leave this function.
// Equality covers all staff, just as it does for ownership. Slot counts cover mapped staff only.
export function reviewAvailability(
  staff: MinimoAccount["staff"], previous: ScheduleOwnership, observed: MinimoSchedule, nowMs: number,
  totals?: AvailabilityReview
): AvailabilityReview {
  const review = totals ? { ...totals } : {
    days: 0, matchingDays: 0, staffChangedDays: 0, emptyDays: 0,
    addedSlots: 0, removedSlots: 0, pastRemovedSlots: 0, ownedOpenSlots: 0
  };
  review.days += 1;
  if (availabilityKey(previous.snapshot, nowMs) === availabilityKey(observed, nowMs)) {
    review.matchingDays += 1;
    return review;
  }
  const before = new Map(previous.snapshot.entries.map(entry => [entry.staffId, entry.openSlots]));
  const after = new Map(observed.entries.map(entry => [entry.staffId, entry.openSlots]));
  if (before.size !== after.size || observed.entries.some(entry => !before.has(entry.staffId))) {
    review.staffChangedDays += 1;
  }
  let previouslyOpen = 0;
  let currentlyOpen = 0;
  for (const { rimaUserId: id } of staff) {
    const prior = new Set(before.get(id));
    const current = new Set(after.get(id));
    const removed = [...prior].filter(slot => !current.has(slot));
    const owned = Object.hasOwn(previous.owned, id) ? previous.owned[id] : [];
    previouslyOpen += prior.size;
    currentlyOpen += current.size;
    review.addedSlots += [...current].filter(slot => !prior.has(slot)).length;
    review.removedSlots += removed.length;
    review.pastRemovedSlots += removed.filter(slot => Date.parse(slot) <= nowMs).length;
    review.ownedOpenSlots += owned.filter(slot => current.has(slot)).length;
  }
  if (previouslyOpen > 0 && currentlyOpen === 0) review.emptyDays += 1;
  return review;
}

export function scheduleKey(schedule: MinimoSchedule): string {
  return JSON.stringify({ date: schedule.date, entries: schedule.entries.map((entry) => ({
    staffId: entry.staffId,
    openSlots: [...entry.openSlots].sort((a, b) => a.localeCompare(b)),
    reservations: [...entry.reservations].sort((a, b) => compareMinimoIds(a.id, b.id))
  })).sort((a, b) => compareMinimoIds(a.staffId, b.staffId)) });
}

function overlaps(start: number, end: number, interval: BusyInterval): boolean {
  return start < Date.parse(interval.endAt) && end > Date.parse(interval.startAt);
}

/**
 * A remote edit since the verified baseline makes ownership uncertain, so that day (and a day already blocked
 * for review) plans close-only: it still closes locally busy open slots of mapped staff, reopens nothing and
 * owns nothing new. Its earlier ownership waits for operator reconcile.
 */
export function planOutboundDay(
  account: MinimoAccount,
  schedule: MinimoSchedule,
  inputs: AvailabilityInputs,
  previous: ScheduleOwnership | null,
  nowMs: number,
  blocked = false,
  priorityIds?: ReadonlySet<string>
): { schedule: MinimoSchedule; owned: Record<string, string[]>; closed: number; reopened: number; changed: boolean;
  diverged: boolean } {
  const diverged = !blocked && previous !== null && Object.values(previous.owned).some((slots) => slots.length > 0)
    && availabilityKey(previous.snapshot, nowMs) !== availabilityKey(schedule, nowMs);
  const closeOnly = blocked || diverged;
  for (const mapping of account.staff) {
    const entry = schedule.entries.find((row) => row.staffId === mapping.rimaUserId);
    if (!entry) {
      throw new Error("minimo_staff_missing");
    }
    // An unknown status, or a held one without a readable time, may still hold a slot, so stop before reopening it.
    if (entry.reservations.some((reservation) => reservation.status === "ignored"
      || (reservation.status === "held" && (!reservation.startAt || !reservation.endAt)))) {
      throw new Error("minimo_unknown_reservation_status");
    }
    if (entry.reservations.some((reservation) => (reservation.status === "confirmed" || reservation.status === "held")
      && reservation.startAt && reservation.endAt
      && Date.parse(reservation.endAt) - Date.parse(reservation.startAt) > mapping.maxDurationMinutes * 60_000)) {
      throw new Error("minimo_duration_exceeds_mapping");
    }
  }
  const midnight = Date.parse(parseDateJstToUtcIso(schedule.date) ?? "");
  if (!Number.isFinite(midnight)) throw new Error("minimo_invalid_date");
  const hours = inputs.hours.map((row) => ({
    start: Date.parse(`${schedule.date}T${row.opensAt}:00+09:00`),
    end: Date.parse(`${schedule.date}T${row.closesAt}:00+09:00`)
  }));
  const intervals = priorityIds ? inputs.intervals.filter(row =>
    row.resourceId !== null && row.reservationId !== undefined && priorityIds.has(row.reservationId)) : inputs.intervals;
  const owned: Record<string, string[]> = Object.create(null);
  const previousOwned: Record<string, string[]> = closeOnly ? {} : previous?.owned ?? {};
  let closed = 0;
  let reopened = 0;
  const entries = schedule.entries.map((entry) => {
    const mapping = account.staff.find((staff) => staff.rimaUserId === entry.staffId);
    if (!mapping) return entry;
    const current = new Set(entry.openSlots);
    const priorSlots = Object.hasOwn(previousOwned, entry.staffId) ? previousOwned[entry.staffId] : [];
    const candidates = [...new Set([...current, ...priorSlots])].sort((a, b) => a.localeCompare(b));
    const retained: string[] = [];
    const remote = entry.reservations.flatMap((reservation) => (reservation.status === "confirmed" || reservation.status === "held")
      && reservation.startAt && reservation.endAt ? [{ resourceId: mapping.resourceId, startAt: reservation.startAt, endAt: reservation.endAt }] : []);
    // Minimo-origin busy only keeps closed slots closed. The local 'minimo' origin is a manual label, so for one slot it
    // counts as Minimo's own booking only while one of this staff's Minimo bookings covers its part inside that slot.
    const reopenOnly = (interval: BusyInterval, start: number, end: number) => interval.reopenOnly
      || (interval.minimoOrigin === true && remote.some((booking) => Date.parse(booking.startAt) <= Math.max(start, Date.parse(interval.startAt))
        && Date.parse(booking.endAt) >= Math.min(end, Date.parse(interval.endAt))));
    const openSlots = candidates.flatMap((slot) => {
      // A priority delivery never reopens a slot. Preserve its ownership for the regular sweep.
      if (priorityIds && !current.has(slot)) {
        retained.push(slot);
        return [];
      }
      const start = Date.parse(slot);
      if (start <= nowMs) return current.has(slot) ? [slot] : [];
      const end = start + mapping.maxDurationMinutes * 60_000;
      const available = (priorityIds !== undefined || hours.some((hour) => start >= hour.start && end <= hour.end))
        && !intervals.some((interval) =>
          (!reopenOnly(interval, start, end) || !current.has(slot))
          && (interval.resourceId === null || interval.resourceId === mapping.resourceId) && overlaps(start, end, interval));
      const remoteBusy = !current.has(slot) && remote.some((booking) => overlaps(start, end, booking));
      if (available && !remoteBusy) {
        reopened += Number(!current.has(slot));
        return [slot];
      }
      retained.push(slot);
      closed += Number(current.has(slot));
      return [];
    });
    if (retained.length && !closeOnly) owned[entry.staffId] = retained;
    return { ...entry, openSlots };
  });
  return { schedule: { date: schedule.date, entries }, owned, closed, reopened, changed: closed + reopened > 0, diverged };
}

export async function loadAvailabilityInputs(
  db: D1Database,
  account: MinimoAccount,
  date: string,
  nowMs: number
): Promise<AvailabilityInputs> {
  const start = parseDateJstToUtcIso(date);
  if (!start) throw new Error("minimo_invalid_date");
  const end = new Date(Date.parse(start) + 86_400_000).toISOString();
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  // Read one consistent view and make one D1 request for the day.
  const [reservations, blocks, memos, closures, hours] = await db.batch([
    db.prepare(`SELECT id AS reservationId, resource_id AS resourceId, start_at AS startAt, end_at AS endAt,
        CASE WHEN status='pending_approval' THEN strftime('%Y-%m-%dT%H:%M:%fZ',pending_expires_at) END AS pendingExpiresAt,
        reservation_origin = 'minimo' AS minimoOrigin FROM reservations
      WHERE store_id = ? AND start_at < ? AND end_at > ?
        AND (status = 'confirmed' OR (status = 'pending_approval'
          AND (pending_expires_at IS NULL OR julianday(pending_expires_at) > julianday(?))))
      ORDER BY resource_id, start_at, end_at, id`)
      .bind(account.storeId, end, start, new Date(nowMs).toISOString()),
    db.prepare(`SELECT resource_id AS resourceId, start_at AS startAt, end_at AS endAt,
        source = 'minimo' AS reopenOnly, (${GOOGLE_MINIMO_COPY_SQL}) AS minimoOrigin FROM external_blocks
      WHERE store_id = ? AND status = 'active' AND start_at < ? AND end_at > ?
      ORDER BY resource_id, start_at, end_at`).bind(account.storeId, end, start),
    // A plan the import left out holds no time here, but its staff are taken: Minimo must not sell it.
    memoTimesStatement(db, { from: start, to: end, storeId: account.storeId }),
    db.prepare(`SELECT NULL AS resourceId, starts_at AS startAt, ends_at AS endAt FROM store_closures
      WHERE store_id = ? AND starts_at < ? AND ends_at > ? ORDER BY starts_at, ends_at`)
      .bind(account.storeId, end, start),
    db.prepare(`SELECT opens_at AS opensAt, closes_at AS closesAt FROM store_business_hours
      WHERE store_id = ? AND weekday = ? AND active = 1 ORDER BY opens_at, closes_at`)
      .bind(account.storeId, weekday)
  ]);
  return {
    intervals: ([...reservations.results, ...blocks.results, ...memos.results, ...closures.results] as BusyInterval[])
      .map((interval) => ({ ...interval, reopenOnly: Boolean(interval.reopenOnly), minimoOrigin: Boolean(interval.minimoOrigin) })),
    hours: hours.results as AvailabilityInputs["hours"]
  };
}
