import { parseDateJstToUtcIso } from "../date-parse";
import { memoTimesStatement } from "../google/calendar-memos";
import { compareMinimoIds, type MinimoAccount } from "./config";
import { GOOGLE_MINIMO_COPY_SQL } from "./inbound";
import type { MinimoReservation, MinimoSchedule } from "./schedule";

type BusyInterval = {
  resourceId: string | null; startAt: string; endAt: string;
  reservationId?: string; pendingExpiresAt?: string | null; reopenOnly?: boolean; minimoOrigin?: boolean;
};
export type AvailabilityInputs = {
  intervals: BusyInterval[];
  hours: { opensAt: string; closesAt: string }[];
};
export type ScheduleOwnership = { snapshot: MinimoSchedule; owned: Record<string, string[]> };

/** Minimo takes such a start off its list, which is nobody's edit. An unreadable time has not begun. */
const hasBegun = (slot: string, nowMs: number) => Date.parse(slot) <= nowMs;

/** The starts still ahead. */
export function availabilityKey(schedule: MinimoSchedule, nowMs: number): string {
  return JSON.stringify(schedule.entries.map((entry) => ({
    staffId: entry.staffId,
    openSlots: entry.openSlots.filter((slot) => !hasBegun(slot, nowMs)).sort((a, b) => a.localeCompare(b))
  })).sort((a, b) => compareMinimoIds(a.staffId, b.staffId)));
}

// Minimo's calendar has half-hour cells, and its stylists can stop same-day bookings up to six hours ahead.
const CELL_MS = 30 * 60_000;
const LONGEST_CUTOFF_MS = 6 * 60 * 60_000;

type StylistDay = { open: string[]; bookings: MinimoReservation[] };

/** A booking with an unknown status, or a held one without a readable time, may hold any cell. */
const isUnreadable = ({ status, startAt, endAt }: MinimoReservation) =>
  status === "ignored" || (status === "held" && (!startAt || !endAt));

const covers = (booking: MinimoReservation, slot: string) => booking.status === "confirmed"
  && Date.parse(slot) < Date.parse(booking.endAt ?? "") && Date.parse(slot) + CELL_MS > Date.parse(booking.startAt ?? "");

/**
 * The starts open in `one` list and not in the `other`, unless a booking that the other alone has in that cell explains it,
 * or may explain it: the list read back right after a write, and one that an operator accepts, are kept even with an
 * unreadable booking in them.
 */
const unexplained = (one: StylistDay, other: StylistDay) => one.open.filter((slot) => !other.open.includes(slot)
  && !other.bookings.some((booking) => (isUnreadable(booking) || covers(booking, slot))
    && !one.bookings.some((same) => same.id === booking.id && covers(same, slot))));

export type MinimoEdit = { closed: number; opened: number };

/**
 * Carries the rights to reopen over to the list Minimo shows now, stylist by stylist. Minimo changes the list itself,
 * and that is nobody's edit: an instant booking closes its cells, its cancellation or move opens them again, and today's
 * starts go, the earliest first, as the stylist's cutoff reaches them. The rights stay then, except to the starts that the
 * cutoff may have reached too: those before the first one still open, up to six hours ahead. When the last open start of
 * today goes, nobody can tell the last cutoff from a person, and the rights to today go in silence.
 * Any other difference is a person's edit. The stylist's rights to the day go, because a start that we closed looks
 * closed to that person as well (specs/036-minimo-accept-and-tell).
 * The right to a start that is open now is spent in any case: whoever closes that one next need not be us.
 * `changes` counts all that no booking explains, a cutoff's starts included.
 */
export function carryOwnership(
  { snapshot, owned }: ScheduleOwnership, observed: MinimoSchedule, nowMs: number
): { owned: Record<string, string[]>; edit: MinimoEdit | null; changes: number } {
  const isToday = new Date(nowMs + 9 * 60 * 60_000).toISOString().startsWith(observed.date);
  const edit = { closed: 0, opened: 0 };
  let changes = 0;
  const kept: Record<string, string[]> = Object.create(null);
  const dayOf = (schedule: MinimoSchedule, staffId: string): StylistDay => {
    const entry = schedule.entries.find((row) => row.staffId === staffId);
    return { open: entry?.openSlots.filter((slot) => !hasBegun(slot, nowMs)) ?? [], bookings: entry?.reservations ?? [] };
  };
  for (const [staffId, rights] of Object.entries(owned)) {
    if (!rights.length) continue;
    const before = dayOf(snapshot, staffId);
    const after = dayOf(observed, staffId);
    const closed = unexplained(before, after);
    const opened = unexplained(after, before);
    const usable = rights.filter((slot) => !after.open.includes(slot));
    if (closed.length + opened.length === 0) {
      kept[staffId] = usable;
      continue;
    }
    changes += closed.length + opened.length;
    // "~" sorts after every time, so that nothing is ahead of a list with no open start.
    const first = after.open.reduce((least, slot) => slot < least ? slot : least, "~");
    const mayBeCutOff = (slot: string) => isToday && slot < first && (first === "~" || Date.parse(slot) <= nowMs + LONGEST_CUTOFF_MS);
    if (!opened.length && closed.every(mayBeCutOff)) {
      kept[staffId] = usable.filter((slot) => !mayBeCutOff(slot));
    } else {
      edit.closed += closed.length;
      edit.opened += opened.length;
    }
  }
  return { owned: kept, edit: edit.closed + edit.opened ? edit : null, changes };
}

/** An unknown status, or a held booking without a readable time, may hold a slot: no list with one says who changed what. */
export function checkSchedule(account: MinimoAccount, schedule: MinimoSchedule): void {
  for (const mapping of account.staff) {
    const entry = schedule.entries.find((row) => row.staffId === mapping.rimaUserId);
    if (!entry) {
      throw new Error("minimo_staff_missing");
    }
    if (entry.reservations.some(isUnreadable)) {
      throw new Error("minimo_unknown_reservation_status");
    }
    if (entry.reservations.some((reservation) => (reservation.status === "confirmed" || reservation.status === "held")
      && reservation.startAt && reservation.endAt
      && Date.parse(reservation.endAt) - Date.parse(reservation.startAt) > mapping.maxDurationMinutes * 60_000)) {
      throw new Error("minimo_duration_exceeds_mapping");
    }
  }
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

/** `previousOwned` holds the rights carried over to this very schedule (carryOwnership). */
export function planOutboundDay(
  account: MinimoAccount,
  schedule: MinimoSchedule,
  inputs: AvailabilityInputs,
  previousOwned: Record<string, string[]>,
  nowMs: number,
  priorityIds?: ReadonlySet<string>
): { schedule: MinimoSchedule; owned: Record<string, string[]>; closed: number; reopened: number; changed: boolean } {
  const midnight = Date.parse(parseDateJstToUtcIso(schedule.date) ?? "");
  if (!Number.isFinite(midnight)) throw new Error("minimo_invalid_date");
  const hours = inputs.hours.map((row) => ({
    start: Date.parse(`${schedule.date}T${row.opensAt}:00+09:00`),
    end: Date.parse(`${schedule.date}T${row.closesAt}:00+09:00`)
  }));
  const intervals = priorityIds ? inputs.intervals.filter(row =>
    row.resourceId !== null && row.reservationId !== undefined && priorityIds.has(row.reservationId)) : inputs.intervals;
  const owned: Record<string, string[]> = Object.create(null);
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
    if (retained.length) owned[entry.staffId] = retained;
    return { ...entry, openSlots };
  });
  return { schedule: { date: schedule.date, entries }, owned, closed, reopened, changed: closed + reopened > 0 };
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
