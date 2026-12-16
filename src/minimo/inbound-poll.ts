import { isDurationMismatchError } from "./client";
import type { MinimoProvider } from "./connector";
import { restoreConfirmed, retainedBookingSql } from "./calendar-restore";
import { compareMinimoIds, type MinimoAccount } from "./config";
import { applyInboundDay, type InboundResult, type ReadBookingDetail } from "./inbound";
import type { MinimoReservationIndex } from "./reservations";
import type { MinimoReservation, MinimoSchedule } from "./schedule";
import { fencedBatch, type StoreLease } from "./state";

type PollContext = {
  db: D1Database; account: MinimoAccount; client: MinimoProvider; lease: StoreLease;
  mode: "preview" | "apply"; now: () => number; deadline: number;
  result: { error?: string };
  cursor: string | null; sweepError: string | null; pass: string | null; shouldYield: () => boolean;
};

/** Absence is usable only after a complete, stable, bounded catalogue read. */
async function readCatalogue(context: PollContext): Promise<Map<string, MinimoReservationIndex>> {
  const first = await context.client.getReservationPage(1, context.deadline);
  const indexed = new Map(first.reservations.map(row => [row.id, row]));
  for (let page = 2; page <= first.maxPage; page += 1) {
    // Pages are at least a second apart. Pages that cannot all be read before the segment's last five seconds would
    // time out on every pass and wait behind the provider cooldown, so the catalogue reports its own error instead.
    if (context.now() + (first.maxPage - page + 1) * 1000 + 5000 >= context.deadline) throw new Error("minimo_catalogue_too_large");
    const next = await context.client.getReservationPage(page, context.deadline);
    if (next.maxPage !== first.maxPage || next.total !== first.total) throw new Error("minimo_catalogue_changed");
    for (const row of next.reservations) {
      if (indexed.has(row.id)) throw new Error("minimo_catalogue_changed");
      indexed.set(row.id, row);
    }
  }
  if (indexed.size !== first.total) throw new Error("minimo_catalogue_changed");
  // The active filter is advisory; only retained-ID detail can authorize cancellation.
  for (const [id, row] of indexed) if (row.status === "cancelled") indexed.delete(id);
  return indexed;
}

type Retained = { id: string; staffId: string; status: string; startAt: string; deletion: string | null; linked: number };
type PollResult = InboundResult & { error?: string; partial: boolean };
/** A pass's work item: a catalogue row, or null for a retained booking the catalogue did not list. */
type PassEntry = { id: string; row: MinimoReservationIndex | null };

// A pass whose saved entries waited longer than this (a hold, or sync switched off) starts again from a fresh catalogue.
const PASS_MAX_WAIT_MS = 60 * 60_000;

/** The saved pass from the cursor on, or null when it is missing, unreadable or waited too long. */
function resumePass(context: PollContext): PassEntry[] | null {
  if (!context.cursor) return null;
  try {
    const saved = JSON.parse(context.pass ?? "null") as { savedAt: string; entries: PassEntry[] };
    const waited = context.now() - Date.parse(saved.savedAt);
    if (Number.isNaN(waited) || waited > PASS_MAX_WAIT_MS) return null;
    const start = saved.entries.findIndex((entry) => entry.id === context.cursor);
    return start < 0 ? null : saved.entries.slice(start);
  } catch {
    return null;
  }
}

async function startPass(context: PollContext, retained: Map<string, Retained>): Promise<PassEntry[]> {
  const indexed = await readCatalogue(context);
  const mapped = new Set(context.account.staff.map(staff => staff.rimaUserId));
  // No booking runs past 12 hours, so one dated before yesterday (JST) has ended and would only cost a day read.
  const yesterday = new Date(context.now() + 9 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);
  const ids = [...new Set([...indexed.values()].filter(row => mapped.has(row.staffId) && !(row.date && row.date < yesterday))
    .map(row => row.id)
    .concat([...retained.values()].filter(row => row.status === "active").map(row => row.id)))];
  // JST date, then ID, so each day's schedule is read about once per pass. A retained booking the catalogue did not
  // list sorts by its block's start.
  const days = new Map(ids.map(id => {
    const startAt = retained.get(id)?.startAt;
    return [id, indexed.get(id)?.date ?? (startAt ? new Date(Date.parse(startAt) + 9 * 3_600_000).toISOString().slice(0, 10) : "")];
  }));
  ids.sort((a, b) => days.get(a)!.localeCompare(days.get(b)!) || compareMinimoIds(a, b));
  return ids.map(id => ({ id, row: indexed.get(id) ?? null }));
}

async function reservationSnapshot(context: PollContext, row: MinimoReservationIndex,
  days: Map<string, MinimoSchedule>): Promise<MinimoReservation | null> {
  if (row.status === "cancelled") return { ...row, startAt: null, endAt: null };
  if (row.status !== "confirmed" || !row.date) return null;
  let day = days.get(row.date);
  if (!day) {
    day = await context.client.getSchedule(row.date, context.deadline);
    days.set(row.date, day);
  }
  const observed = day.entries.flatMap(entry => entry.reservations).find(item => item.id === row.id);
  if (observed?.status !== "confirmed" || observed.staffId !== row.staffId || observed.startAt !== row.startAt) {
    return null;
  }
  return observed;
}

async function resolveIndexedBooking(context: PollContext, row: MinimoReservationIndex | undefined,
  retained: Retained | undefined, readDetail: ReadBookingDetail): Promise<MinimoReservationIndex | undefined> {
  // A cancelled tombstone, and a booking whose stylist changed, need current detail before anything changes.
  if (retained && (retained.deletion || row?.status !== "confirmed" || retained.status === "cancelled" || row.staffId !== retained.staffId)) {
    row = await readDetail() ?? undefined;
  }
  if (!row || row.status === "ignored" || (retained && row.id !== retained.id)) return undefined;
  // A move is followed only to a mapped stylist; otherwise the old block keeps occupying its time.
  const staffId = row.staffId;
  if (retained && staffId !== retained.staffId && !context.account.staff.some((staff) => staff.rimaUserId === staffId)) {
    if (row.status !== "cancelled") return undefined;
    // An explicit cancellation frees the block whichever stylist Minimo last showed it under.
    row = { ...row, staffId: retained.staffId };
  }
  return row;
}

// A catalogue entry saved between segments can still show the old time after the day changed.
async function matchCurrentSchedule(context: PollContext, row: MinimoReservationIndex,
  retained: Retained | undefined, days: Map<string, MinimoSchedule>, readDetail: ReadBookingDetail) {
  const observed = await reservationSnapshot(context, row, days);
  if (observed) return { row, observed };
  if (retained?.status !== "active") return null;
  const detail = await readDetail();
  if (!detail || detail.id !== retained.id) return null;
  if (detail.status === "cancelled") {
    return { row: detail, observed: { ...detail, startAt: null, endAt: null } };
  }
  if (retained.startAt !== row.startAt || detail.status !== "confirmed"
    || detail.staffId !== retained.staffId || detail.startAt === row.startAt) return null;
  const current = await reservationSnapshot(context, detail, days);
  return current ? { row: detail, observed: current } : null;
}

async function applyIndexed(context: PollContext, listed: MinimoReservationIndex | undefined,
  retained: Retained | undefined, days: Map<string, MinimoSchedule>): Promise<InboundResult & { error?: string }> {
  const result: InboundResult & { error?: string } = { imported: 0, updated: 0, cancelled: 0, conflicts: 0 };
  // A saved entry whose block ended since its pass began has nothing left to check.
  const id = retained?.id ?? listed?.id;
  if (!id) return result;
  if (!retained && listed) {
    // The catalogue can still show a stored, ended time while detail and the day have moved on.
    retained = await context.db.prepare(`${retainedBookingSql} AND minimo_reservation_id = ?
        AND (status = 'cancelled' OR ? = 'confirmed')`)
      .bind(context.account.storeId, listed.id, listed.status).first<Retained>() ?? undefined;
  }
  // An absent or stale listing and a slot conflict may need the same detail. Read it at most once for this ID.
  let detail: Promise<MinimoReservationIndex | null> | undefined;
  const readDetail = () => {
    detail ??= context.client.getReservation(id, context.deadline);
    return detail;
  };
  const resolved = await resolveIndexedBooking(context, listed, retained, readDetail);
  if (!resolved) return { ...result, error: "minimo_reservation_unresolved" };
  const match = await matchCurrentSchedule(context, resolved, retained, days, readDetail).catch((error: unknown) => {
    if (isDurationMismatchError(error)) return "minimo_duration_mismatch" as const;
    throw error;
  });
  if (match === "minimo_duration_mismatch") return { ...result, error: match };
  if (!match) return { ...result, error: "minimo_catalogue_changed" };
  const { row, observed } = match;
  // An ended booking is not newly imported, but an active block still follows it, freeing the time Minimo no longer shows.
  if (observed.endAt && Date.parse(observed.endAt) <= context.now() && retained?.status !== "active") return result;
  const schedule: MinimoSchedule = { date: row.date ?? new Date(context.now() + 9 * 3_600_000).toISOString().slice(0, 10),
    entries: [{ staffId: row.staffId, openSlots: [], reservations: [observed] }] };
  Object.assign(result, await applyInboundDay(context.db, context.account, schedule, context.lease, context.mode, context.now, readDetail));
  if (context.mode === "apply" && retained?.deletion && !retained.linked && observed.status === "confirmed") {
    await restoreConfirmed(context, retained.deletion, observed);
  }
  if (result.conflicts) result.error = "minimo_inbound_conflict";
  return result;
}

/** With `pass`, also saves those entries and the time they were saved; without, the saved pass stays. */
async function saveCursor(context: PollContext, cursor: string | null, error: string | undefined,
  pass: PassEntry[] | null = null): Promise<void> {
  const saved = pass && JSON.stringify({ savedAt: new Date(context.now()).toISOString(), entries: pass });
  // Leave room for the encrypted session and staff mapping in the same D1 row.
  if (saved && new TextEncoder().encode(saved).byteLength > 1_500_000) throw new Error("minimo_catalogue_too_large");
  await fencedBatch(context.db, context.lease, [context.db.prepare(`UPDATE minimo_sync_state
    SET next_inbound_id = ?, inbound_sweep_error = ?, inbound_pass_json = COALESCE(?, inbound_pass_json) WHERE store_id = ?`)
    .bind(cursor, error ?? null, saved, context.account.storeId)], context.now());
}

export async function pollMinimoInbound(context: PollContext): Promise<PollResult> {
  const { account, client, db, now, deadline } = context;
  const staffIds = await client.getStaffIds(deadline);
  if (account.staff.some(staff => !staffIds.includes(staff.rimaUserId))) throw new Error("minimo_staff_missing");
  // A block also stays in view while a lock it took for a conflicted move is still ahead, so a cancellation can free it.
  const retainedRows = await db.prepare(`${retainedBookingSql} AND (end_at > ? OR EXISTS (SELECT 1 FROM slot_locks
      WHERE owner_type = 'external_block' AND owner_id = external_blocks.id AND slot_at >= ?))`)
    .bind(account.storeId, new Date(now()).toISOString(), new Date(now()).toISOString()).all<Retained>();
  const retained = new Map(retainedRows.results.map(row => [row.id, row]));
  // A pass reads the catalogue once and later segments resume from its saved entries, so the pass checks one
  // snapshot; a booking added meanwhile waits for the next pass.
  const resumed = resumePass(context);
  const entries = resumed ?? await startPass(context, retained);
  const result: PollResult = { imported: 0, updated: 0, cancelled: 0, conflicts: 0, partial: false,
    error: resumed ? context.sweepError ?? undefined : undefined };
  const days = new Map<string, MinimoSchedule>();
  let unsaved: PassEntry[] | null = resumed ? null : entries;
  // Persist the cursor before applying each reservation, in the same order the next run resumes.
  for (const [index, entry] of entries.entries()) {
    if (context.shouldYield() || now() + 5000 >= deadline) {
      // What remains is saved again with this time, so a pass that keeps making progress never counts as waiting;
      // a resumed segment that processed nothing keeps the saved time.
      await saveCursor(context, entry.id, result.error, resumed && index === 0 ? null : entries.slice(index));
      return { ...result, partial: true };
    }
    await saveCursor(context, entry.id, result.error, unsaved);
    unsaved = null;
    // A request aborted during the next GET must still report the saved pass's first conflict.
    context.result.error = result.error;
    const applied = await applyIndexed(context, entry.row ?? undefined, retained.get(entry.id), days);
    for (const key of ["imported", "updated", "cancelled", "conflicts"] as const) result[key] += applied[key];
    result.error = applied.error ?? result.error;
  }
  return result;
}
