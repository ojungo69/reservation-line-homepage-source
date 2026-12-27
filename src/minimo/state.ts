import { sha256Hex } from "../crypto-utils";
import { MINIMO_DEFAULT_INBOUND_MINUTES, minimoStaffPairs, type MinimoAccount, type MinimoStaffPair } from "./config";
import type { MinimoClientError } from "./client";

export function minimoConnectionHash(account: { salonId: string; staff: MinimoStaffPair[] }): Promise<string> {
  return sha256Hex(JSON.stringify({ salonId: account.salonId, staff: minimoStaffPairs(account.staff) }));
}

/** Count requests across the Minimo run. Preparing and binding statements are local. */
export function meterMinimoD1(database: D1Database) {
  let requests = 0;
  const original = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const meterStatement = (statement: D1PreparedStatement): D1PreparedStatement => {
    const counted = new Proxy(statement, {
      get(target, property) {
        if (property === "bind") return (...values: unknown[]) => meterStatement(target.bind(...values));
        if (property === "all" || property === "first" || property === "raw" || property === "run") {
          return (...args: unknown[]) => {
            requests += 1;
            return Reflect.apply(target[property], target, args);
          };
        }
        return Reflect.get(target, property, target);
      }
    });
    original.set(counted, statement);
    return counted;
  };

  const db = new Proxy(database, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => meterStatement(target.prepare(sql));
      if (property === "batch") return (statements: D1PreparedStatement[]) => {
        // D1 counts a batch as one request. Pass its native statements through.
        requests += 1;
        return target.batch(statements.map(statement => original.get(statement) ?? statement));
      };
      return Reflect.get(target, property, target);
    }
  });
  return { db, requests: () => requests };
}

export type SyncState = {
  store_id: string; config_hash: string; staff_json: string | null; session_ciphertext: string | null; session_expires_at: string | null;
  next_attempt_at: string; next_date: string | null; last_attempt_at: string | null;
  last_success_at: string | null; last_error: string | null; consecutive_failures: number;
  sweep_mode: "preview" | "apply" | null; sweep_error: string | null;
  last_preview_at: string | null; paused_reason: string | null;
  next_inbound_at: string; next_outbound_at: string; last_inbound_attempt_at: string | null;
  last_inbound_success_at: string | null; last_inbound_preview_at: string | null;
  inbound_error: string | null; rate_limited_until: string | null;
  next_inbound_id: string | null; inbound_pass_json: string | null; inbound_sweep_error: string | null;
  outbound_stalls: number;
};
export type ScheduleState = { snapshot_json: string; owned_json: string; status: "verified" | "pending" | "blocked" };

export const MINIMO_RESTRICTION_CODES = new Set([
  "forbidden", "challenge", "auth_failed", "redirect", "invalid_session", "invalid_response", "body_too_large", "account_mismatch", "account_unavailable"
]);

// A held day leaves one of these on every sweep. They say nothing against the sweep itself.
export const MINIMO_HOLD_CODES = new Set(["minimo_remote_changed", "minimo_write_review_required"]);
const PASSING_CODES = new Set(["minimo_local_changed", "minimo_write_unverified", "minimo_lease_lost"]);
/** An error that comes back in every sweep until a person acts. A provider's own codes carry no prefix and pass. */
export const needsPerson = (code: string): boolean =>
  code.startsWith("minimo_") && !MINIMO_HOLD_CODES.has(code) && !PASSING_CODES.has(code);

const LEASE_MS = 90_000;

export type StoreLease = {
  key: string;
  owner: string;
  storeId: string;
  resourceIds: string[];
  expiresAt: number;
};

export async function claimStoreLease(
  db: D1Database,
  storeId: string,
  resourceIds: string[],
  nowMs: number,
  leaseMs = LEASE_MS
): Promise<StoreLease | null> {
  const lease = { key: `minimo:${storeId}`, owner: crypto.randomUUID(), storeId, resourceIds, expiresAt: nowMs + leaseMs };
  const result = await db.prepare(`
    INSERT INTO job_leases (id, lease_key, locked_by, locked_until, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(lease_key) DO UPDATE SET locked_by = excluded.locked_by,
      locked_until = excluded.locked_until, updated_at = excluded.updated_at
    WHERE job_leases.locked_until <= ?
  `).bind(crypto.randomUUID(), lease.key, lease.owner,
    new Date(lease.expiresAt).toISOString(), new Date(nowMs).toISOString(), new Date(nowMs).toISOString()).run();
  return result.meta.changes === 1 ? lease : null;
}

/** The NOT NULL constraint aborts the whole batch if ownership or mapping changed. */
export function leaseFence(db: D1Database, lease: StoreLease, nowMs: number): D1PreparedStatement {
  const resourceSql = lease.resourceIds.length
    ? `AND (SELECT COUNT(*) FROM store_resources WHERE store_id = ? AND active = 1
        AND resource_type = 'staff_calendar' AND id IN (${lease.resourceIds.map(() => "?").join(",")})) = ?`
    : "";
  return db.prepare(`
    INSERT INTO job_leases (id, lease_key, locked_by, locked_until)
    SELECT ?, ?, CASE WHEN EXISTS (
      SELECT 1 FROM job_leases WHERE lease_key = ? AND locked_by = ? AND locked_until > ?
      ${resourceSql}
    ) THEN ? ELSE NULL END, ?
    ON CONFLICT(lease_key) DO UPDATE SET updated_at = job_leases.updated_at
  `).bind(crypto.randomUUID(), lease.key, lease.key, lease.owner, new Date(nowMs).toISOString(),
    ...(lease.resourceIds.length ? [lease.storeId, ...lease.resourceIds, lease.resourceIds.length] : []),
    lease.owner, new Date(nowMs).toISOString());
}

export async function fencedBatch(
  db: D1Database,
  lease: StoreLease,
  statements: D1PreparedStatement[],
  nowMs: number
): Promise<D1Result[]> {
  const results = await db.batch([leaseFence(db, lease, nowMs), ...statements]);
  return results.slice(1);
}

export async function renewStoreLease(db: D1Database, lease: StoreLease, nowMs: number): Promise<boolean> {
  const result = await db.prepare(`UPDATE job_leases SET locked_until = ?, updated_at = ?
    WHERE lease_key = ? AND locked_by = ? AND locked_until > ?`)
    .bind(new Date(nowMs + LEASE_MS).toISOString(), new Date(nowMs).toISOString(),
      lease.key, lease.owner, new Date(nowMs).toISOString()).run();
  if (result.meta.changes === 1) lease.expiresAt = nowMs + LEASE_MS;
  return result.meta.changes === 1;
}

export async function releaseStoreLease(db: D1Database, lease: StoreLease, nowMs: number): Promise<void> {
  await db.prepare("UPDATE job_leases SET locked_until = ? WHERE lease_key = ? AND locked_by = ?")
    .bind(new Date(nowMs).toISOString(), lease.key, lease.owner).run();
}

/**
 * One row per store, reason and external ID, so a caller can add it to the batch whose write it audits. A booking that
 * came to a taken time or a closed day also names its place: it is news once for each start and stylist, whichever of the
 * two came first, and again when it moves onto another such time (specs/036-minimo-accept-and-tell).
 */
export async function syncConflictAudit(
  db: D1Database,
  lease: StoreLease,
  reason: string,
  externalId: string,
  place?: { startAt: string; resourceId: string }
): Promise<D1PreparedStatement> {
  const subject = place ? `slot_conflict:${externalId}:${place.startAt}:${place.resourceId}` : `${reason}:${externalId}`;
  const id = await sha256Hex(`minimo:${lease.storeId}:${subject}`);
  return db.prepare(`INSERT OR IGNORE INTO audit_logs
    (id, actor_type, actor_id, action, target_type, target_id, metadata_json)
    VALUES (?, 'system', 'minimo_sync', 'minimo_sync_conflict', 'store', ?, ?)`)
    .bind(id, lease.storeId, JSON.stringify({ reason, external_id: externalId, start_at: place?.startAt }));
}

export async function recordSyncConflict(
  db: D1Database,
  lease: StoreLease,
  reason: string,
  externalId: string,
  nowMs: number
): Promise<void> {
  await fencedBatch(db, lease, [await syncConflictAudit(db, lease, reason, externalId)], nowMs);
}

/**
 * A local or consistency error (a catalogue race, a missing staff entry, a database failure) says nothing about the
 * provider, so it records its phase's error and retries only that phase after its own interval, which counts from the
 * run's start (`runStartMs`) as after a finished phase. The shared provider cooldown and the failure count stay as they
 * are. A request cut off by the store's own time (`aborted`) retries five minutes from now, as a partial run does; the
 * phase's cursor stays, so that run resumes where this one stopped.
 * An aborted outbound run also records `outboundStalls`, as a partial run does, and reports its second stall in a row
 * as `minimo_outbound_stalled`, which retries after the same five minutes.
 */
export async function recordMinimoLocalFailure(input: {
  db: D1Database; lease: StoreLease; account: MinimoAccount; code: string; nowMs: number; runStartMs: number;
  phase: "inbound" | "outbound"; outboundStalls?: number; aborted?: boolean;
}): Promise<void> {
  const { db, lease, account, code, nowMs, runStartMs, phase, outboundStalls, aborted } = input;
  // `aborted` is passed apart from `code`, which can be an error the sweep carries.
  const interval = phase === "inbound" ? account.inboundIntervalMinutes ?? MINIMO_DEFAULT_INBOUND_MINUTES : account.intervalMinutes;
  const next = new Date(aborted || code === "minimo_outbound_stalled"
    ? nowMs + 5 * 60_000 : runStartMs + interval * 60_000).toISOString();
  const [error, due] = phase === "inbound" ? ["inbound_error", "next_inbound_at"] : ["last_error", "next_outbound_at"];
  // A store's first run can stop before its row exists; the row is then created, with no cooldown, so the error shows.
  await fencedBatch(db, { ...lease, resourceIds: [] }, [db.prepare(`INSERT INTO minimo_sync_state
    (store_id, config_hash, next_attempt_at, ${error}, ${due}) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(store_id) DO UPDATE SET ${error} = excluded.${error}, ${due} = excluded.${due},
      outbound_stalls = COALESCE(?, outbound_stalls)`)
    .bind(account.storeId, await minimoConnectionHash(account), new Date(nowMs).toISOString(), code, next,
      outboundStalls ?? null)], nowMs);
}

/** A provider delay is a lower bound; recovery and mode changes never shorten it. */
export async function recordMinimoFailure(input: {
  db: D1Database; lease: StoreLease; account: MinimoAccount; state?: SyncState;
  error: MinimoClientError; nowMs: number; phase?: "inbound" | "outbound";
}): Promise<void> {
  const { db, lease, account, state, error, nowMs } = input;
  const failures = (state?.consecutive_failures ?? 0) + 1;
  const delay = Math.max(error.retryAfterMs ?? 0, account.intervalMinutes * 60_000,
    Math.min(6 * 60 * 60_000, 10 * 60_000 * 2 ** Math.min(failures - 1, 6)));
  const paused = MINIMO_RESTRICTION_CODES.has(error.code) ? error.code : null;
  // An HTTP-date Retry-After can name the last instant a Date holds; adding elapsed time must not overflow toISOString.
  const next = Math.min(8_640_000_000_000_000, Math.max(Date.parse(state?.next_attempt_at ?? "") || 0, nowMs + delay));
  const rateLimit = error.code === "rate_limited" || error.status === 429
    ? new Date(Math.max(next, Date.parse(state?.rate_limited_until ?? "") || 0)).toISOString() : null;
  // Restriction evidence must survive a staff mapping change during HTTP.
  await fencedBatch(db, { ...lease, resourceIds: [] }, [db.prepare(`UPDATE minimo_sync_state SET next_attempt_at = ?,
    last_error = CASE WHEN ? = 'outbound' THEN ? ELSE last_error END,
    inbound_error = CASE WHEN ? = 'inbound' THEN ? ELSE inbound_error END,
    consecutive_failures = ?, paused_reason = COALESCE(?, paused_reason),
    rate_limited_until = COALESCE(?, rate_limited_until),
    session_ciphertext = CASE WHEN ? IS NOT NULL THEN NULL ELSE session_ciphertext END,
    session_expires_at = CASE WHEN ? IS NOT NULL THEN NULL ELSE session_expires_at END WHERE store_id = ?`)
    .bind(new Date(next).toISOString(), input.phase ?? "outbound", error.code,
      input.phase ?? "outbound", error.code, failures, paused, rateLimit, paused, paused, account.storeId)], nowMs);
}
