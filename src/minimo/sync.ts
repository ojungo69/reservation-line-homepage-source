import { parseDateJstToUtcIso } from "../date-parse";
import { isTransientD1Error } from "../outbound-timeout";
import { createMinimoRequestPacer, MinimoClientError, type MinimoRequestPacer } from "./client";
import { providerFor, type MinimoProvider } from "./connector";
import { MINIMO_DEFAULT_INBOUND_MINUTES, minimoStaffPairs, parseMinimoConfig, type MinimoAccount,
  type MinimoStaffPair } from "./config";
import type { InboundResult } from "./inbound";
import { pollMinimoInbound } from "./inbound-poll";
import { availabilityKey, loadAvailabilityInputs, planOutboundDay, reviewAvailability, scheduleKey,
  type AvailabilityInputs, type AvailabilityReview, type ScheduleOwnership } from "./outbound";
import type { MinimoSchedule } from "./schedule";
import { closureHasStarted, groupPriorityDays, priorityDeadline, type PriorityDay } from "./priority";
import { openSession, sealSession } from "./session";
import { settledDayState, type SettledDay, type StoredDay } from "./settle";
import { claimStoreLease, minimoConnectionHash, fencedBatch, meterMinimoD1, recordSyncConflict, releaseStoreLease, renewStoreLease, recordMinimoFailure,
  recordMinimoLocalFailure, MINIMO_RESTRICTION_CODES, needsPerson, type SyncState, type ScheduleState, type StoreLease } from "./state";

type SyncEnvironment = Parameters<typeof parseMinimoConfig>[0];
export type MinimoStoreResult = InboundResult & {
  storeId: string; outcome: "skipped" | "complete" | "partial" | "attention" | "failed";
  dates: number; closed: number; reopened: number; error?: string;
  availabilityReview?: AvailabilityReview;
};
type StoreContext = {
  db: D1Database; account: MinimoAccount; lease: StoreLease; client: MinimoProvider;
  mode: "preview" | "apply"; now: () => number; sessionKey: string; configHash: string;
  savedCookie: string | null; result: MinimoStoreResult; deadline: number; runStart: number; shouldYield: () => boolean;
  priority?: PriorityDay;
  state?: SyncState;
  writeStarted?: boolean;
};

const SESSION_MS = 6 * 60 * 60_000;
const RUN_MS = 180_000;
// Reserve room for outbound after busy imports and for finishing a checkpoint before releasing leases.
const INBOUND_D1_PAUSE_AT = 350;
const TOTAL_D1_PAUSE_AT = 550;
// A POST and its read-back each take up to one 10-second request timeout, pacing included, plus the local writes.
const WRITE_MS = 25_000;
// Twice the 90-second lease a write can use, so its POST is over; the queue's last priority retry comes after 225 seconds.
const SETTLE_MS = 180_000;
const ISO = (ms: number) => new Date(ms).toISOString();
const dateKey = (ms: number) => ISO(ms + 9 * 60 * 60_000).slice(0, 10);
// Local errors that persist until an operator changes the configuration, the mapping or the data; a retry cannot clear them.
const reviewCodes = new Set(["minimo_config_changed", "minimo_resource_invalid", "minimo_staff_missing", "minimo_catalogue_too_large"]);
const safeCodes = new Set(["minimo_remote_changed", "minimo_staff_missing", "minimo_config_changed",
  "minimo_duration_exceeds_mapping", "minimo_catalogue_changed", "minimo_reservation_unresolved",
  "minimo_resource_invalid", "minimo_invalid_state", "minimo_local_changed", "minimo_lease_lost",
  "minimo_write_review_required", "minimo_inbound_conflict", "minimo_write_unverified",
  "minimo_unknown_reservation_status", "minimo_catalogue_too_large", "minimo_duration_mismatch"]);

function safeError(error: unknown): string {
  if (error instanceof MinimoClientError) return error.code;
  return error instanceof Error && safeCodes.has(error.message) ? error.message : "internal_error";
}

function emptyResult(storeId: string): MinimoStoreResult {
  return { storeId, outcome: "skipped", dates: 0, imported: 0, updated: 0, cancelled: 0,
    conflicts: 0, closed: 0, reopened: 0 };
}

async function storeWindow(db: D1Database, account: MinimoAccount): Promise<number> {
  const store = await db.prepare(`SELECT stores.timezone, COALESCE(store_settings.booking_window_days, 30) AS days
    FROM stores LEFT JOIN store_settings ON store_settings.store_id = stores.id WHERE stores.id = ?`)
    .bind(account.storeId).first<{ timezone: string; days: number }>();
  if (store?.timezone !== "Asia/Tokyo" || !Number.isInteger(store.days) || store.days < 1 || store.days > 90) {
    throw new Error("minimo_resource_invalid");
  }
  const resources = await db.prepare(`SELECT id FROM store_resources WHERE store_id = ? AND active = 1
    AND resource_type = 'staff_calendar'`).bind(account.storeId).all<{ id: string }>();
  if (account.staff.some((staff) => !resources.results.some((resource) => resource.id === staff.resourceId))) {
    throw new Error("minimo_resource_invalid");
  }
  return store.days;
}

// Only the local booking window: beyond it nothing local is bookable, so planning a day there would close all of it.
// Owned closures beyond the window stay as they are until their date enters the window.
function sweepDates(windowDays: number, nowMs: number): string[] {
  const midnight = Date.parse(parseDateJstToUtcIso(dateKey(nowMs))!);
  return Array.from({ length: windowDays + 1 }, (_, index) => dateKey(midnight + index * 86_400_000));
}

/**
 * A changed connection needs review when the salon changed and Minimo data exists, or when the new mapping moves a
 * staff/resource pair that an active import or a current owned slot belongs to. Other staff mapping changes pass.
 */
async function connectionChangeNeedsReview(context: StoreContext, state: SyncState): Promise<boolean> {
  const { db, account } = context;
  let previous: MinimoStaffPair[] | null = null;
  try {
    // The stored hash, recomputed from the stored pairs and the configured salon, proves that only staff changed.
    const pairs = JSON.parse(state.staff_json ?? "null") as MinimoStaffPair[];
    if (await minimoConnectionHash({ salonId: account.salonId, staff: pairs }) === state.config_hash) previous = pairs;
  } catch { /* Unknown pairs count as a salon change. */ }
  if (!previous) {
    const owned = await db.prepare(`SELECT 1 AS found FROM external_blocks
      WHERE store_id = ? AND source = 'minimo' LIMIT 1`).bind(account.storeId).first();
    const schedule = await db.prepare("SELECT 1 AS found FROM minimo_schedule_state WHERE store_id = ? LIMIT 1")
      .bind(account.storeId).first();
    return Boolean(owned || schedule);
  }
  const kept = (staffId: string, resourceId: string) =>
    account.staff.some((staff) => staff.rimaUserId === staffId && staff.resourceId === resourceId);
  const moved = previous.filter((pair) => !kept(pair.rimaUserId, pair.resourceId)).map((pair) => pair.rimaUserId);
  const [imports, days] = await Promise.all([
    db.prepare(`SELECT DISTINCT minimo_staff_id AS staffId, resource_id AS resourceId FROM external_blocks
      WHERE store_id = ? AND source = 'minimo' AND status = 'active' AND end_at > ?`)
      .bind(account.storeId, ISO(context.now())).all<{ staffId: string; resourceId: string }>(),
    db.prepare("SELECT owned_json, pending_owned_json FROM minimo_schedule_state WHERE store_id = ? AND date >= ?")
      .bind(account.storeId, dateKey(context.now())).all<{ owned_json: string; pending_owned_json: string | null }>()
  ]);
  const owns = (json: string | null) => json !== null && moved.some((staffId) => {
    try { return (JSON.parse(json)[staffId]?.length ?? 0) > 0; } catch { return true; }
  });
  return imports.results.some((row) => !kept(row.staffId, row.resourceId))
    || days.results.some((day) => owns(day.owned_json) || owns(day.pending_owned_json));
}

async function initializeState(
  context: StoreContext, state: SyncState | undefined, phase: "inbound" | "outbound"
): Promise<void> {
  const { db, account, lease, configHash, mode } = context;
  const nowMs = context.now();
  if (state && state.config_hash !== configHash && await connectionChangeNeedsReview(context, state)) {
    throw new Error("minimo_config_changed");
  }
  await fencedBatch(db, lease, [db.prepare(`INSERT INTO minimo_sync_state
    (store_id, config_hash, staff_json, sweep_mode, next_attempt_at, last_attempt_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(store_id) DO UPDATE SET
      last_inbound_success_at = CASE WHEN config_hash = excluded.config_hash THEN last_inbound_success_at ELSE NULL END,
      last_inbound_preview_at = CASE WHEN config_hash = excluded.config_hash THEN last_inbound_preview_at ELSE NULL END,
      last_success_at = CASE WHEN config_hash = excluded.config_hash THEN last_success_at ELSE NULL END,
      last_preview_at = CASE WHEN config_hash = excluded.config_hash THEN last_preview_at ELSE NULL END,
      session_ciphertext = CASE WHEN config_hash = excluded.config_hash THEN session_ciphertext ELSE NULL END,
      session_expires_at = CASE WHEN config_hash = excluded.config_hash THEN session_expires_at ELSE NULL END,
      next_date = CASE WHEN config_hash = excluded.config_hash AND sweep_mode = excluded.sweep_mode THEN next_date ELSE NULL END,
      sweep_error = CASE WHEN config_hash = excluded.config_hash AND sweep_mode = excluded.sweep_mode THEN sweep_error ELSE NULL END,
      next_inbound_id = CASE WHEN config_hash = excluded.config_hash AND sweep_mode = excluded.sweep_mode
        THEN next_inbound_id ELSE NULL END,
      inbound_pass_json = CASE WHEN config_hash = excluded.config_hash AND sweep_mode = excluded.sweep_mode
        THEN inbound_pass_json ELSE NULL END,
      inbound_sweep_error = CASE WHEN config_hash = excluded.config_hash AND sweep_mode = excluded.sweep_mode
        THEN inbound_sweep_error ELSE NULL END,
      next_inbound_at = CASE WHEN config_hash = excluded.config_hash AND sweep_mode = excluded.sweep_mode
        THEN next_inbound_at ELSE excluded.last_attempt_at END,
      next_outbound_at = CASE WHEN config_hash = excluded.config_hash AND sweep_mode = excluded.sweep_mode
        THEN next_outbound_at ELSE excluded.last_attempt_at END,
      config_hash = excluded.config_hash, staff_json = excluded.staff_json, sweep_mode = excluded.sweep_mode,
      last_attempt_at = CASE WHEN ? = 'outbound' THEN excluded.last_attempt_at ELSE last_attempt_at END,
      last_inbound_attempt_at = CASE WHEN ? = 'inbound' THEN excluded.last_attempt_at ELSE last_inbound_attempt_at END`)
    .bind(account.storeId, configHash, JSON.stringify(minimoStaffPairs(account.staff)), mode, ISO(nowMs), ISO(nowMs), phase, phase),
    // A row this inbound attempt inserted has no inbound time yet; the insert's last_attempt_at is not an outbound attempt.
    db.prepare(`UPDATE minimo_sync_state SET last_attempt_at = CASE WHEN last_inbound_attempt_at IS NULL THEN NULL
        ELSE last_attempt_at END, last_inbound_attempt_at = ? WHERE store_id = ? AND ? = 'inbound'`)
      .bind(ISO(nowMs), account.storeId, phase)], nowMs);
}

async function saveSession(context: StoreContext): Promise<void> {
  const cookie = context.client.sessionCookie;
  if (!cookie || cookie === context.savedCookie) return;
  const encrypted = await sealSession(cookie, context.sessionKey, `${context.account.storeId}:${context.configHash}`);
  await fencedBatch(context.db, context.lease, [context.db.prepare(`UPDATE minimo_sync_state
    SET session_ciphertext = ?, session_expires_at = ? WHERE store_id = ?`)
    .bind(encrypted, ISO(context.now() + SESSION_MS), context.account.storeId)], context.now());
  context.savedCookie = cookie;
}

function readOwnership(row: ScheduleState): ScheduleOwnership {
  try {
    const snapshot = JSON.parse(row.snapshot_json) as MinimoSchedule;
    const owned = JSON.parse(row.owned_json) as Record<string, string[]>;
    if (!owned || Array.isArray(owned) || typeof owned !== "object"
      || Object.values(owned).some((slots) => !Array.isArray(slots) || slots.length > 288
        || slots.some((slot) => typeof slot !== "string" || !Number.isFinite(Date.parse(slot))))) {
      throw new Error("minimo_invalid_state");
    }
    scheduleKey(snapshot);
    return { snapshot, owned };
  } catch {
    throw new Error("minimo_invalid_state");
  }
}

async function saveVerified(context: StoreContext, schedule: MinimoSchedule, owned: Record<string, string[]>): Promise<void> {
  await fencedBatch(context.db, context.lease, [context.db.prepare(`INSERT INTO minimo_schedule_state
    (store_id, date, snapshot_json, owned_json, status, updated_at) VALUES (?, ?, ?, ?, 'verified', ?)
    ON CONFLICT(store_id, date) DO UPDATE SET snapshot_json = excluded.snapshot_json,
      owned_json = excluded.owned_json, status = excluded.status, updated_at = excluded.updated_at,
      pending_snapshot_json = NULL, pending_owned_json = NULL`)
    .bind(context.account.storeId, schedule.date, JSON.stringify(schedule), JSON.stringify(owned), ISO(context.now()))], context.now());
}

/**
 * The plan goes beside the last verified ownership and the schedule just read twice, by which the settlement or reconcile
 * recognizes a write that never reached Minimo. An ordinary write on a day that owns closures starts from the verified
 * snapshot's open slots, so replacing that snapshot loses nothing. A close-only write keeps the reviewed snapshot. A day
 * without a row owns nothing.
 */
async function markPending(context: StoreContext, before: MinimoSchedule, plan: ReturnType<typeof planOutboundDay>,
  closeOnly: boolean): Promise<void> {
  await fencedBatch(context.db, context.lease, [context.db.prepare(`INSERT INTO minimo_schedule_state
    (store_id, date, snapshot_json, owned_json, status, updated_at, pending_snapshot_json, pending_owned_json)
    VALUES (?, ?, ?, '{}', 'pending', ?, ?, ?)
    ON CONFLICT(store_id, date) DO UPDATE SET status = 'pending', updated_at = excluded.updated_at,
      snapshot_json = CASE WHEN excluded.pending_owned_json IS NULL THEN snapshot_json ELSE excluded.snapshot_json END,
      pending_snapshot_json = excluded.pending_snapshot_json, pending_owned_json = excluded.pending_owned_json`)
    .bind(context.account.storeId, before.date, JSON.stringify(before), ISO(context.now()), JSON.stringify(plan.schedule),
      closeOnly ? null : JSON.stringify(plan.owned))], context.now());
}

async function blockDay(context: StoreContext, date: string): Promise<void> {
  await fencedBatch(context.db, context.lease, [context.db.prepare(`UPDATE minimo_schedule_state
    SET status = 'blocked', updated_at = ?, pending_snapshot_json = NULL, pending_owned_json = NULL WHERE store_id = ? AND date = ?`)
    .bind(ISO(context.now()), context.account.storeId, date)], context.now());
}

/** A run reports one error, and a later day must not hide one that only a person can end. */
function reportDay(result: MinimoStoreResult, code: string) {
  if (!result.error || !needsPerson(result.error)) result.error = code;
}

async function retainDayHold(context: StoreContext, date: string, diverged: boolean) {
  // Cron reports retained holds. A priority close that honours the hold is already complete.
  if (!context.priority) reportDay(context.result, diverged ? "minimo_remote_changed" : "minimo_write_review_required");
  if (diverged && context.mode === "apply") {
    await recordSyncConflict(context.db, context.lease, "minimo_remote_changed", date, context.now());
    await blockDay(context, date);
  }
}

type UncertainDay = ScheduleState & StoredDay & { updated_at: string };

// An unreadable or future time is not old enough either.
const canSettle = (marked: { updated_at: string }, nowMs: number) => nowMs - Date.parse(marked.updated_at) >= SETTLE_MS;

/** Settles an old uncertain write from the schedule just read. The day and its audit row change together or not at all. */
async function settleDay(context: StoreContext, row: UncertainDay, schedule: MinimoSchedule): Promise<ScheduleState> {
  const { db, account, lease } = context;
  const nowMs = context.now();
  if (context.mode !== "apply" || !canSettle(row, nowMs)) throw new Error("minimo_write_review_required");
  let settled: SettledDay;
  // A damaged row holds its own day instead of failing the store's sweep, and its rights are not replaced.
  try {
    for (const rights of [row.owned_json, row.pending_owned_json ?? "{}"]) readOwnership({ ...row, owned_json: rights });
    settled = settledDayState(row, schedule, nowMs);
  } catch { throw new Error("minimo_invalid_state"); }
  const [status, snapshot, owned] = settled;
  const [update] = await fencedBatch(db, lease, [
    db.prepare(`UPDATE minimo_schedule_state SET status = ?, snapshot_json = ?, owned_json = ?, updated_at = ?,
      pending_snapshot_json = NULL, pending_owned_json = NULL
      WHERE store_id = ? AND date = ? AND status = 'pending' AND updated_at = ?`)
      .bind(status, snapshot, owned, ISO(nowMs), account.storeId, schedule.date, row.updated_at),
    // A random ID, because the same date can need another settlement later.
    db.prepare(`INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json)
      SELECT ?, 'system', 'minimo_sync', 'minimo_sync_settle', 'store', ?, ? WHERE changes() = 1`)
      .bind(crypto.randomUUID(), account.storeId, JSON.stringify({ date: schedule.date, status }))
  ], nowMs);
  if (update.meta.changes !== 1) throw new Error("minimo_write_review_required");
  return { status, snapshot_json: snapshot, owned_json: owned };
}

async function updateAvailability(context: StoreContext, schedule: MinimoSchedule): Promise<void> {
  const { db, account, result } = context;
  const stored = await db.prepare("SELECT * FROM minimo_schedule_state WHERE store_id = ? AND date = ?")
    .bind(account.storeId, schedule.date).first<UncertainDay>();
  // An uncertain POST is never resent: this read settles an old one, and the day is planned again from what it shows.
  const row = stored?.status === "pending" ? await settleDay(context, stored, schedule) : stored;
  const inputs = await loadAvailabilityInputs(db, account, schedule.date, context.now());
  const previous = row ? readOwnership(row) : null;
  const nowMs = context.now();
  const targets = context.priority?.reservationIds;
  // A move between grouping and the first remote read can put one of the targets on another day.
  if (targets && inputs.intervals.filter(item => item.reservationId && targets.has(item.reservationId)).length !== targets.size) {
    result.outcome = "partial";
    return;
  }
  const plan = planOutboundDay(account, schedule, inputs, previous, nowMs, row?.status === "blocked", targets);
  // A blocked day keeps its reviewed snapshot and ownership for reconcile, and only closes.
  const closeOnly = row?.status === "blocked" || plan.diverged;
  if (closeOnly) await retainDayHold(context, schedule.date, plan.diverged);
  let changedMeanwhile = false;
  if (context.mode === "preview") {
    result.closed += plan.closed;
    result.reopened += plan.reopened;
  } else if (plan.changed) {
    changedMeanwhile = await writeAvailabilityPlan(context, schedule, inputs, plan, closeOnly, Boolean(row));
  } else if (row && !closeOnly) {
    // Only recorded closures establish ownership.
    await saveVerified(context, schedule, plan.owned);
  }
  // A failed POST or read-back leaves an uncertain day. Exclude it even if its first read matched.
  if (closeOnly && previous) {
    result.availabilityReview = reviewAvailability(account.staff, previous, schedule, nowMs, result.availabilityReview);
  }
  // The write is confirmed and saved whatever changed here meanwhile; a retry or the next sweep plans that change.
  if (changedMeanwhile) throw new Error("minimo_local_changed");
}

async function undoUnsent(context: StoreContext, date: string, closeOnly: boolean, hadState: boolean) {
  const { db, account } = context;
  const previousStatus = closeOnly ? "blocked" : "verified";
  const restore = hadState
    ? db.prepare(`UPDATE minimo_schedule_state SET status = ?, pending_snapshot_json = NULL, pending_owned_json = NULL
      WHERE store_id = ? AND date = ? AND status = 'pending'`).bind(previousStatus, account.storeId, date)
    : db.prepare("DELETE FROM minimo_schedule_state WHERE store_id = ? AND date = ? AND status = 'pending'")
      .bind(account.storeId, date);
  await fencedBatch(db, context.lease, [restore], context.now());
}

// A D1 export may also block the first rollback. Only retry the fenced local cleanup, never the POST.
async function clearUnsentAfterLock(context: StoreContext, date: string, closeOnly: boolean, hadState: boolean) {
  for (const wait of [0, 150, 600]) {
    if (context.now() + wait >= Math.min(context.deadline, context.lease.expiresAt)) break;
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    try {
      await undoUnsent(context, date, closeOnly, hadState);
      return;
    } catch (error) {
      if (!isTransientD1Error(error)) throw error;
    }
  }
  throw new Error("minimo_write_review_required");
}

function priorityExpired(context: StoreContext, before: MinimoSchedule, plan: MinimoSchedule, inputs: AvailabilityInputs) {
  const targets = context.priority?.reservationIds;
  if (!targets) return false;
  const now = context.now();
  if (!context.state || !outboundReady(context.state, "apply", now)) return true;
  return closureHasStarted(before, plan, now) || inputs.intervals.some(row =>
    row.reservationId && targets.has(row.reservationId) && row.pendingExpiresAt && Date.parse(row.pendingExpiresAt) <= now);
}

async function verifyMarkedPlan(
  context: StoreContext, schedule: MinimoSchedule, freshInputs: AvailabilityInputs,
  plan: ReturnType<typeof planOutboundDay>, closeOnly: boolean, hadState: boolean
): Promise<boolean> {
  const { db, account } = context;
  if (!await renewStoreLease(db, context.lease, context.now()) || context.now() >= context.lease.expiresAt) {
    throw new Error("minimo_lease_lost");
  }
  // UI edits do not take the Minimo lease. Recheck the active resource and the day after saving the marker.
  const windowDays = await storeWindow(db, account);
  const latest = await loadAvailabilityInputs(db, account, schedule.date, context.now());
  const changed = JSON.stringify(freshInputs) !== JSON.stringify(latest)
    || !sweepDates(windowDays, context.now()).includes(schedule.date);
  if (changed || priorityExpired(context, schedule, plan.schedule, latest)
    || Math.min(context.deadline, context.lease.expiresAt) - context.now() < WRITE_MS) {
    await undoUnsent(context, schedule.date, closeOnly, hadState);
    if (changed) throw new Error("minimo_local_changed");
    context.result.outcome = "partial";
    return false;
  }
  return true;
}

/** Returns whether our own bookings changed while a write was confirmed. */
async function writeAvailabilityPlan(
  context: StoreContext, schedule: MinimoSchedule, inputs: AvailabilityInputs,
  plan: ReturnType<typeof planOutboundDay>, closeOnly: boolean, hadState: boolean
): Promise<boolean> {
  const { db, account, client, result } = context;
  const remote = await client.getSchedule(schedule.date, Math.min(context.deadline, context.lease.expiresAt));
  if (scheduleKey(remote) !== scheduleKey(schedule)) throw new Error("minimo_remote_changed");
  const freshInputs = await loadAvailabilityInputs(db, account, schedule.date, context.now());
  if (JSON.stringify(inputs) !== JSON.stringify(freshInputs)) throw new Error("minimo_local_changed");
  if (!await renewStoreLease(db, context.lease, context.now())) throw new Error("minimo_lease_lost");
  // Without room for the POST and its read-back, write nothing: the sweep ends here and the next run resumes this day.
  if (Math.min(context.deadline, context.lease.expiresAt) - context.now() < WRITE_MS) {
    result.outcome = "partial";
    return false;
  }
  try {
    await markPending(context, schedule, plan, closeOnly);
    if (!await verifyMarkedPlan(context, schedule, freshInputs, plan, closeOnly, hadState)) return false;
  } catch (error) {
    // This invocation has not called the provider yet. A lost lease still fences this cleanup.
    if (context.priority && isTransientD1Error(error)) {
      await clearUnsentAfterLock(context, schedule.date, closeOnly, hadState);
    }
    throw error;
  }
  context.writeStarted = true;
  await client.postSchedule(plan.schedule, Math.min(context.deadline, context.lease.expiresAt));
  const observed = await client.getSchedule(schedule.date, Math.min(context.deadline, context.lease.expiresAt));
  // The POST sends only open slots; a reservation that changed on its own says nothing about it, as in the settlement.
  const observedAt = context.now();
  if (availabilityKey(observed, observedAt) !== availabilityKey(plan.schedule, observedAt)) throw new Error("minimo_write_unverified");
  if (closeOnly) await blockDay(context, schedule.date);
  else await saveVerified(context, observed, plan.owned);
  result.closed += plan.closed;
  result.reopened += plan.reopened;
  return JSON.stringify(freshInputs) !== JSON.stringify(await loadAvailabilityInputs(db, account, schedule.date, context.now()));
}

async function processDay(context: StoreContext, date: string): Promise<void> {
  try {
    const schedule = await context.client.getSchedule(date, Math.min(context.deadline, context.lease.expiresAt));
    await saveSession(context);
    for (const mapping of context.account.staff) {
      if (!schedule.entries.some((entry) => entry.staffId === mapping.rimaUserId)) throw new Error("minimo_staff_missing");
    }
    await updateAvailability(context, schedule);
  } catch (error) {
    const code = safeError(error);
    if (error instanceof MinimoClientError || !safeCodes.has(code) || code === "minimo_lease_lost") throw error;
    reportDay(context.result, code);
    // A change seen only by the re-read before a write is not yet a divergence: the next sweep plans from the verified
    // baseline again, and blocks the day then if its open slots really changed while it owns closures.
    if (context.mode === "apply") await recordSyncConflict(context.db, context.lease, code, date, context.now());
  }
}

async function runSweep(context: StoreContext, dates: string[], cursor: string | null): Promise<void> {
  const remaining = cursor ? dates.filter((date) => date >= cursor) : dates;
  for (const date of remaining) {
    if (context.shouldYield() || context.now() + 10_000 >= context.deadline) {
      context.result.outcome = "partial";
      return;
    }
    if (!await renewStoreLease(context.db, context.lease, context.now())) throw new Error("minimo_lease_lost");
    await fencedBatch(context.db, context.lease, [context.db.prepare("UPDATE minimo_sync_state SET next_date = ? WHERE store_id = ?")
      .bind(date, context.account.storeId)], context.now());
    await processDay(context, date);
    if (context.result.outcome === "partial") return;
    context.result.dates += 1;
    const next = ISO(Date.parse(parseDateJstToUtcIso(date)!) + 86_400_000 + 9 * 60 * 60_000).slice(0, 10);
    await fencedBatch(context.db, context.lease, [context.db.prepare("UPDATE minimo_sync_state SET next_date = ?, sweep_error = ? WHERE store_id = ?")
      .bind(next, context.result.error ?? null, context.account.storeId)], context.now());
  }
  context.result.outcome = context.result.error ? "attention" : "complete";
}

/**
 * An outbound run that ends partial without completing a date has stalled; returns the store's new count of such runs in
 * a row. One such run waits for the next; a second in a row means the store's time keeps falling short, so it is
 * reported, in place of `aborted` but not of an error the sweep already carries.
 */
function countStall(result: MinimoStoreResult, stalls: number): number {
  const count = result.outcome === "partial" && result.dates === 0 ? stalls + 1 : 0;
  if (count > 1 && (!result.error || result.error === "aborted")) result.error = "minimo_outbound_stalled";
  return count;
}

/** `stalls` is the store's count of earlier outbound runs in a row that ended partial without completing a date. */
async function finishStore(context: StoreContext, stalls: number): Promise<void> {
  const partial = context.result.outcome === "partial";
  const count = partial && context.shouldYield() && context.result.dates === 0 ? stalls : countStall(context.result, stalls);
  const next = partial ? context.now() + 5 * 60_000 : context.runStart + context.account.intervalMinutes * 60_000;
  await fencedBatch(context.db, context.lease, [context.db.prepare(`UPDATE minimo_sync_state SET
    next_outbound_at = ?, next_date = CASE WHEN ? THEN next_date ELSE NULL END,
    last_success_at = CASE WHEN ? THEN ? ELSE last_success_at END,
    last_preview_at = CASE WHEN ? THEN ? ELSE last_preview_at END, last_error = ?, outbound_stalls = ?,
    consecutive_failures = CASE WHEN inbound_error IS NULL THEN 0 ELSE consecutive_failures END
    WHERE store_id = ?`).bind(ISO(next), partial ? 1 : 0,
      context.result.outcome === "complete" && context.mode === "apply" ? 1 : 0, ISO(context.now()),
      context.result.outcome === "complete" && context.mode === "preview" ? 1 : 0, ISO(context.now()),
      context.result.error ?? null, count, context.account.storeId)], context.now());
}

async function cachedSession(
  state: SyncState | undefined, key: string, configHash: string, storeId: string, nowMs: number
): Promise<string | undefined> {
  if (state?.config_hash !== configHash || !state.session_ciphertext || !state.session_expires_at
    || state.session_expires_at <= ISO(nowMs)) return undefined;
  try { return await openSession(state.session_ciphertext, key, `${storeId}:${configHash}`); }
  catch { return undefined; } // Rotated keys or damaged caches require fresh authentication.
}

type Phase = "inbound" | "outbound";
type RunStoreInput = {
  env: SyncEnvironment;
  db: D1Database; account: MinimoAccount; state: SyncState | undefined; mode: "preview" | "apply";
  sessionKey: string; fetchImpl?: typeof fetch; pace: MinimoRequestPacer; now: () => number;
  deadline: number; runStart: number; signal: AbortSignal; phase: Phase; shouldYield: () => boolean;
  priority?: PriorityDay;
};

// A complete pass records its time even with a per-booking error, which stays visible in inbound_error.
async function finishInbound(context: StoreContext, partial: boolean): Promise<void> {
  const { db, lease, result, account, mode, now, runStart } = context;
  result.outcome = partial ? "partial" : "complete";
  if (!partial && result.error) result.outcome = "attention";
  await fencedBatch(db, lease, [db.prepare(`UPDATE minimo_sync_state SET next_inbound_at = ?, inbound_error = ?,
    next_inbound_id = CASE WHEN ? THEN next_inbound_id ELSE NULL END,
    inbound_pass_json = CASE WHEN ? THEN inbound_pass_json ELSE NULL END,
    inbound_sweep_error = CASE WHEN ? THEN inbound_sweep_error ELSE NULL END,
    last_inbound_success_at = CASE WHEN ? THEN ? ELSE last_inbound_success_at END,
    last_inbound_preview_at = CASE WHEN ? THEN ? ELSE last_inbound_preview_at END,
    consecutive_failures = CASE WHEN last_error IS NULL THEN 0 ELSE consecutive_failures END WHERE store_id = ?`)
    .bind(ISO(partial ? now() + 5 * 60_000 : runStart + (account.inboundIntervalMinutes ?? MINIMO_DEFAULT_INBOUND_MINUTES) * 60_000),
      result.error ?? null, partial ? 1 : 0,
      partial ? 1 : 0, partial ? 1 : 0,
      !partial && mode === "apply" ? 1 : 0, ISO(now()), !partial && mode === "preview" ? 1 : 0,
      ISO(now()), account.storeId)], now());
}

async function checkMenus(context: StoreContext): Promise<boolean> {
  for (const staff of context.account.staff) {
    // One read, with a login and the one re-login, ends within a fresh lease, so its failure can still be recorded.
    if (!await renewStoreLease(context.db, context.lease, context.now())) throw new Error("minimo_lease_lost");
    // A read cut off by the store's own time would count as a provider failure; end the run as partial instead.
    if (context.shouldYield() || context.now() + 10_000 >= Math.min(context.deadline, context.lease.expiresAt)) {
      context.result.outcome = "partial";
      return false;
    }
    const durations = await context.client.getBookableMenuDurations(staff.rimaUserId, Math.min(context.deadline, context.lease.expiresAt));
    if (durations.some(duration => duration > staff.maxDurationMinutes)) {
      context.result.error = "minimo_duration_exceeds_mapping";
      context.result.outcome = "attention";
      return false;
    }
  }
  return true;
}

async function runOutbound(context: StoreContext, state: SyncState | undefined, windowDays: number): Promise<void> {
  const stalls = state?.outbound_stalls ?? 0;
  // A resumed sweep carries its earlier days' error, also through a run that ends before its first day.
  const cursor = state?.config_hash === context.configHash && state.sweep_mode === context.mode ? state.next_date : null;
  if (cursor && state?.sweep_error) context.result.error = state.sweep_error;
  if (await checkMenus(context)) await runSweep(context, sweepDates(windowDays, context.now()), cursor);
  await finishStore(context, stalls);
}

async function runPriorityDay(context: StoreContext, windowDays: number, date: string) {
  if (!sweepDates(windowDays, context.now()).includes(date) || !await checkMenus(context)) return;
  if (!await renewStoreLease(context.db, context.lease, context.now())) throw new Error("minimo_lease_lost");
  await processDay(context, date);
  if (context.result.outcome !== "partial") {
    context.result.outcome = context.result.error ? "attention" : "complete";
    context.result.dates = 1;
  }
}

async function runInbound(context: StoreContext, state: SyncState | undefined): Promise<void> {
  const previous = state?.config_hash === context.configHash && state.sweep_mode === context.mode ? state : undefined;
  const { partial, ...inbound } = await pollMinimoInbound({ ...context,
    cursor: previous?.next_inbound_id ?? null, sweepError: previous?.inbound_sweep_error ?? null,
    pass: previous?.inbound_pass_json ?? null });
  Object.assign(context.result, inbound);
  await finishInbound(context, partial);
}

function classifyStoreError(error: unknown, previous: string | undefined) {
  // A request cut off by the store's own time says nothing about the provider: the phase ends partial and resumes.
  const aborted = error instanceof MinimoClientError && error.code === "aborted";
  // Such a cut-off does not hide an error the sweep already carries.
  const code = aborted && previous ? previous : safeError(error);
  // A hold that waits for review is reported, not failed, so it does not keep the shared cron monitor red.
  const needsReview = !(error instanceof MinimoClientError) && reviewCodes.has(code);
  return { aborted, code, needsReview };
}

async function recordStoreError(
  input: RunStoreInput, lease: StoreLease, result: MinimoStoreResult, context: StoreContext | undefined, error: unknown
): Promise<void> {
  const { db, account, state, now, phase } = input;
  // Only a pre-send export lock is safe to retry as a fresh close. Keep uncertain POSTs pending.
  if (input.priority && !context?.writeStarted && isTransientD1Error(error)) {
    // An export can also block the audit after all cleanup attempts. Keep the pending hold.
    result.outcome = result.error === "minimo_write_review_required" ? "attention" : "partial";
    return;
  }
  const { aborted, code, needsReview } = classifyStoreError(error, result.error);
  result.error = code;
  result.outcome = needsReview ? "attention" : "failed";
  if (aborted) result.outcome = "partial";
  // A local failure ends an outbound run's stall count as finishStore does: an aborted run with no date counts, any other
  // resets it. A provider failure, recorded below without it, leaves the count as it is.
  const outboundStalls = phase === "outbound" ? countStall(result, state?.outbound_stalls ?? 0) : undefined;
  try {
    // Only a provider error takes the shared cooldown; a local one retries its phase after that phase's interval.
    if (error instanceof MinimoClientError && !aborted) await recordMinimoFailure({ db, lease, account, state, nowMs: now(), phase, error });
    else if (!input.priority) await recordMinimoLocalFailure({ db, lease, account, code: result.error, nowMs: now(), runStartMs: input.runStart,
      phase, outboundStalls, aborted });
    // A restriction drops the session above; after any other error this run's login stays for the next attempt.
    if (context && !MINIMO_RESTRICTION_CODES.has(result.error)) await saveSession(context);
  } catch { /* Lost ownership cannot overwrite the replacement worker's health or session. */ }
}

async function runStore(input: RunStoreInput): Promise<MinimoStoreResult> {
  const { db, account, state, now, phase } = input;
  const result = emptyResult(account.storeId);
  const lease = await claimStoreLease(db, account.storeId, account.staff.map((staff) => staff.resourceId), now());
  if (!lease) return { ...result, error: "leased" };
  let context: StoreContext | undefined;
  try {
    const windowDays = await storeWindow(db, account);
    const configHash = await minimoConnectionHash(account);
    // Only inbound may switch to a new connection. A previous salon's recent pass cannot authorize writes.
    if (phase === "outbound" && state?.config_hash !== configHash) return { ...result, error: "inbound_not_ready" };
    const cookie = account.connectorKey ? undefined : await cachedSession(state, input.sessionKey, configHash, account.storeId, now());
    const client = providerFor({ account, cookie, fetchImpl: input.fetchImpl, pace: input.pace, now, signal: input.signal },
      input.env.MINIMO_CONNECTOR, input.mode);
    context = { ...input, lease, client, configHash, savedCookie: cookie ?? null, result };
    // A priority delivery borrows the existing connection; it never advances the scheduled sweep.
    if (input.priority) {
      await runPriorityDay(context, windowDays, input.priority.date);
    } else {
      await initializeState(context, state, phase);
      if (phase === "inbound") await runInbound(context, state);
      else await runOutbound(context, state, windowDays);
    }
    await saveSession(context);
  } catch (error) {
    await recordStoreError(input, lease, result, context, error);
  } finally {
    try {
      await releaseStoreLease(db, lease, now());
    } catch {
      // This lease expires on its own. Keep the committed counts and any provider restriction.
      result.error ??= "minimo_lease_release_failed";
      result.outcome = "failed";
    }
  }
  return result;
}

function mergeResult(previous: MinimoStoreResult, next: MinimoStoreResult): MinimoStoreResult {
  if (previous.outcome === "skipped") return next;
  if (next.outcome === "skipped" || next.error === "provider_paused") return previous;
  const order = ["complete", "partial", "attention", "failed"];
  const result = { ...next, outcome: order.indexOf(previous.outcome) > order.indexOf(next.outcome) ? previous.outcome : next.outcome,
    error: next.error ?? previous.error };
  for (const key of ["dates", "imported", "updated", "cancelled", "conflicts", "closed", "reopened"] as const) result[key] += previous[key];
  return result;
}

function outboundReady(state: SyncState, mode: string, nowMs: number): boolean {
  const inboundAt = mode === "apply" ? state.last_inbound_success_at : state.last_inbound_preview_at;
  if (!inboundAt || !Number.isFinite(Date.parse(inboundAt)) || nowMs - Date.parse(inboundAt) > 20 * 60_000) return false;
  // The error of a thrown or unfinished pass holds outbound when that attempt is newer than the last complete pass.
  const unfinished = Date.parse(state.last_inbound_attempt_at ?? "") > Date.parse(inboundAt);
  return !state.inbound_error || !unfinished;
}

function skipReason(state: SyncState | undefined, phase: Phase, mode: string, nowMs: number, deadline: number): string | null {
  if (nowMs + 10_000 >= deadline) return "not_due";
  if (!state) return phase === "outbound" ? "inbound_not_ready" : null;
  if (Date.parse(state.next_attempt_at) > nowMs) return "not_due";
  // A row a first-run local failure created has no mode yet; that is not a mode change, so its retry time holds.
  if (state.sweep_mode !== null && state.sweep_mode !== mode) return phase === "outbound" ? "inbound_not_ready" : null;
  if (phase === "outbound" && !outboundReady(state, mode, nowMs)) return "inbound_not_ready";
  const due = phase === "inbound" ? state.next_inbound_at : state.next_outbound_at;
  // An interval counts from the start of the run that set it, and a five-minute retry from when that run stopped. Allowing
  // one run length after this run's start (its deadline) absorbs a run that starts later in its tick than the one before,
  // so the next ticks keep the configured interval instead of one tick later. The provider cooldown above stays exact.
  return Date.parse(due) > deadline ? "not_due" : null;
}

function providerBlock(states: Map<string, SyncState>, nowMs: number): string | null {
  if ([...states.values()].some(row => row.paused_reason)) return "provider_paused";
  if ([...states.values()].some(row => Date.parse(row.rate_limited_until ?? "") > nowMs)) return "rate_limited";
  return null;
}

function providerStopReason(error: string | undefined): string | null {
  if (error === "rate_limited") return error;
  return MINIMO_RESTRICTION_CODES.has(error ?? "") ? "provider_paused" : null;
}

async function runPhase(input: Omit<RunStoreInput, "account" | "state"> & {
  accounts: MinimoAccount[]; states: Map<string, SyncState>; results: Map<string, MinimoStoreResult>;
  stop: { reason: string | null };
}): Promise<void> {
  const { phase, states, results, now, deadline } = input;
  const field = phase === "inbound" ? "last_inbound_attempt_at" : "last_attempt_at";
  const accounts = [...input.accounts].sort((a, b) =>
    (states.get(a.storeId)?.[field] ?? "").localeCompare(states.get(b.storeId)?.[field] ?? ""));
  const skip = (account: MinimoAccount) => input.stop.reason ?? providerBlock(states, now())
    ?? skipReason(states.get(account.storeId), phase, input.mode, now(), deadline);
  for (const [index, account] of accounts.entries()) {
    if (input.shouldYield()) return;
    const state = states.get(account.storeId);
    const reason = skip(account);
    if (reason) {
      const skipped: MinimoStoreResult = { ...emptyResult(account.storeId),
        outcome: reason === "provider_paused" ? "attention" : "skipped", error: reason };
      results.set(account.storeId, mergeResult(results.get(account.storeId)!, skipped));
      continue;
    }
    // Only the stores that will run share the remaining time; one that is not due or not ready uses none.
    const running = accounts.slice(index).filter((item) => !skip(item)).length;
    const budget = phase === "inbound" ? 35_000 : (deadline - now()) / running;
    const result = await runStore({ ...input, account, state, deadline: Math.min(deadline, now() + budget) });
    input.stop.reason = providerStopReason(result.error);
    const updated = await input.db.prepare("SELECT * FROM minimo_sync_state WHERE store_id = ?")
      .bind(account.storeId).first<SyncState>();
    if (updated) states.set(account.storeId, updated);
    results.set(account.storeId, mergeResult(results.get(account.storeId)!, result));
  }
}

type SyncInput = {
  db: D1Database; env: SyncEnvironment; fetchImpl?: typeof fetch; pace?: MinimoRequestPacer; now?: () => number;
};

function checkedConfig(env: SyncEnvironment) {
  const config = parseMinimoConfig(env);
  // A missing local binding is not a provider refusal. Reject it before taking any leases.
  if (config.accounts.some(a => a.connectorKey) && !env.MINIMO_CONNECTOR) {
    throw new Error("minimo_connector_unavailable");
  }
  return config;
}

type PriorityResult = { closed: number; days: number; retry: string[]; deferred: number };

function addPriorityResult(total: PriorityResult, day: PriorityDay, result: MinimoStoreResult) {
  total.closed += result.closed;
  total.days += result.dates;
  // An uncertain write settles on the retry that finds its marker old enough.
  if (result.outcome === "partial" || result.error === "leased" || result.error === "minimo_local_changed"
    || result.error === "minimo_remote_changed" || result.error === "minimo_lease_lost"
    || result.error === "minimo_write_unverified" || result.error === "minimo_write_review_required") {
    total.retry.push(...day.reservationIds);
  } else if (result.error && !result.closed) {
    total.deferred += day.reservationIds.size;
  }
}

type PriorityRun = Omit<RunStoreInput, "state" | "account">;

async function processPriorityDays(run: PriorityRun, groups: PriorityDay[], total: PriorityResult) {
  const { db, now } = run;
  const rows = await db.prepare("SELECT * FROM minimo_sync_state").all<SyncState>();
  const states = new Map(rows.results.map(state => [state.store_id, state]));
  let stopped = Boolean(providerBlock(states, now()));
  for (const day of groups) {
    const state = states.get(day.account.storeId);
    if (stopped || state?.sweep_mode !== "apply" || Date.parse(state.next_attempt_at) > now()) {
      total.deferred += day.reservationIds.size;
      continue;
    }
    if (run.shouldYield() || now() + WRITE_MS >= run.deadline || !outboundReady(state, "apply", now())) {
      total.retry.push(...day.reservationIds);
      continue;
    }
    // A marker too new to settle cannot be written yet, so Minimo is not asked either.
    const marked = await db.prepare(`SELECT updated_at FROM minimo_schedule_state
      WHERE store_id = ? AND date = ? AND status = 'pending'`).bind(day.account.storeId, day.date).first<{ updated_at: string }>();
    if (marked && !canSettle(marked, now())) {
      total.retry.push(...day.reservationIds);
      continue;
    }
    const result = await runStore({ ...run, account: day.account, state, priority: day });
    addPriorityResult(total, day, result);
    // Even a failed hold write must stop the batch after a restriction. A local outage affects one store.
    stopped = Boolean(providerStopReason(result.error));
    if (result.outcome === "failed") states.delete(day.account.storeId);
    else if (!day.account.connectorKey) {
      const updated = await db.prepare("SELECT * FROM minimo_sync_state WHERE store_id = ?")
        .bind(day.account.storeId).first<SyncState>();
      if (updated) states.set(day.account.storeId, updated);
    }
  }
}

/** Check the latest reservations under the same global lock as cron. Only the sweep interval is bypassed. */
export async function runMinimoPriority(input: SyncInput & { reservationIds: readonly string[] }): Promise<PriorityResult> {
  const total: PriorityResult = { closed: 0, days: 0, retry: [], deferred: 0 };
  if (input.env.MINIMO_SYNC_MODE !== "apply" || !input.reservationIds.length) return total;
  const config = checkedConfig(input.env);
  const now = input.now ?? Date.now;
  const runStart = now();
  const deadline = priorityDeadline(runStart);
  const ids = [...new Set(input.reservationIds)];
  if (deadline - runStart < WRITE_MS + 10_000) return { ...total, retry: ids };
  const { db, requests } = meterMinimoD1(input.db);
  const signal = AbortSignal.timeout(deadline - runStart);
  const lease = await claimStoreLease(db, "runner", [], runStart, deadline - runStart + 15_000);
  if (!lease) return { ...total, retry: ids };
  try {
    const days = await groupPriorityDays(db, config.accounts, ids, now());
    if (days.length) await processPriorityDays({
      ...input, db, mode: "apply", phase: "outbound", now, runStart, deadline, signal,
      sessionKey: config.sessionKey, pace: input.pace ?? createMinimoRequestPacer(),
      shouldYield: () => requests() >= TOTAL_D1_PAUSE_AT
    }, days, total);
    return total;
  } finally {
    await releaseStoreLease(db, lease, now());
  }
}

export async function runMinimoSync(input: SyncInput): Promise<{ mode: "off" | "preview" | "apply"; stores: MinimoStoreResult[] }> {
  const config = checkedConfig(input.env);
  if (config.mode === "off") return { mode: "off", stores: [] };
  const now = input.now ?? Date.now;
  const pace = input.pace ?? createMinimoRequestPacer();
  const runStart = now();
  const deadline = runStart + RUN_MS;
  const signal = AbortSignal.timeout(RUN_MS);
  // ponytail: one bounded run lease for four salons; partition only if that scale changes.
  const { db, requests } = meterMinimoD1(input.db);
  const sweepLease = await claimStoreLease(db, "runner", [], now(), RUN_MS + 30_000);
  if (!sweepLease) return { mode: config.mode, stores: config.accounts.map((account) => ({ ...emptyResult(account.storeId), error: "leased" })) };
  try {
    const rows = await db.prepare("SELECT * FROM minimo_sync_state").all<SyncState>();
    const states = new Map(rows.results.map((state) => [state.store_id, state]));
    const results = new Map(config.accounts.map(account => [account.storeId, emptyResult(account.storeId)]));
    const stop = { reason: null as string | null };
    const phaseInput = { ...input, db, pace, mode: config.mode, sessionKey: config.sessionKey,
      now, runStart, deadline, signal, accounts: config.accounts, states, results, stop };
    const runWithBudget = (phase: Phase, pauseAt: number) => runPhase({
      ...phaseInput, phase, shouldYield: () => requests() >= pauseAt
    });
    await runWithBudget("inbound", INBOUND_D1_PAUSE_AT);
    await runWithBudget("outbound", TOTAL_D1_PAUSE_AT);
    const stores = [...results.values()].map(result => {
      const state = states.get(result.storeId);
      const error = result.error ?? state?.inbound_error ?? state?.inbound_sweep_error ?? state?.last_error;
      return { ...result, error: error ?? undefined,
        outcome: result.outcome === "complete" && error ? "attention" as const : result.outcome };
    });
    return { mode: config.mode, stores };
  } finally {
    await releaseStoreLease(db, sweepLease, now());
  }
}
