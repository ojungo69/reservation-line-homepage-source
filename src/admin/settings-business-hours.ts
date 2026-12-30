import { actingDevice, adminWriteGuard, adminWriteWasRevoked } from "./write-authorization";
import type { AdminUser } from "./access";
import { isAdminAllowedForStoreSettings, storeExists } from "./settings-common";
import { captureBatchWriteFailure } from "../sentry-helpers";

export type BusinessHourRow = {
  weekday: number; // 0=Sun … 6=Sat
  opensAt: string; // "HH:MM"
  closesAt: string; // "HH:MM"
  closed: boolean;
};

type GetResult =
  | { ok: true; configured: boolean; businessHours: BusinessHourRow[] }
  | { ok: false; error: string };

export type StoredHour = { weekday: number; opens_at: string; closes_at: string; active: number };

export const businessHoursStatement = (db: D1Database, storeId: string) => db.prepare(`
  SELECT weekday, opens_at, closes_at, active FROM store_business_hours
  WHERE store_id = ? ORDER BY weekday
`).bind(storeId);

const hourWindow = (row: StoredHour) => ({
  opensAt: row.opens_at, closesAt: row.closes_at, closed: row.active === 0
});

export const weekdayHours = (rows: StoredHour[], weekday: number) => rows
  .filter((row) => row.weekday === weekday)
  .map(hourWindow)
  .sort((a, b) => a.opensAt.localeCompare(b.opensAt) || a.closesAt.localeCompare(b.closesAt));

export const getBusinessHours = async (
  db: D1Database,
  storeId: string
): Promise<GetResult> => {
  const rows = await businessHoursStatement(db, storeId).all<StoredHour>();
  const byWeekday = new Map((rows.results ?? []).map((r) => [r.weekday, hourWindow(r)]));
  const businessHours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
    weekday, ...(byWeekday.get(weekday) ?? { opensAt: "10:00", closesAt: "19:00", closed: true })
  }));

  return { ok: true, configured: byWeekday.size > 0, businessHours };
};

export type PutHoursInput = {
  db: D1Database;
  storeId: string;
  actor: AdminUser;
  hours: BusinessHourRow[];
};

type PutResult =
  | { ok: true }
  | { ok: false; error: "forbidden" | "invalid_request" | "store_not_found" | "write_failed" };

const HH_MM_PATTERN = /^\d{2}:\d{2}$/;
const validateHhMm = (s: string): boolean => {
  if (!HH_MM_PATTERN.test(s)) return false;
  const [hh, mm] = s.split(":").map(Number);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
};

export function validateHoursRow(rawH: unknown): "invalid_request" | null {
  if (rawH === null || typeof rawH !== "object" || Array.isArray(rawH)) return "invalid_request";
  const h = rawH as Record<string, unknown>;
  if (!Number.isInteger(h.weekday) || (h.weekday as number) < 0 || (h.weekday as number) > 6) return "invalid_request";
  if (typeof h.opensAt !== "string" || typeof h.closesAt !== "string") return "invalid_request";
  if (typeof h.closed !== "boolean") return "invalid_request";
  if (!validateHhMm(h.opensAt) || !validateHhMm(h.closesAt)) return "invalid_request";
  // The DB has CHECK (opens_at < closes_at) so even closed days must
  // carry a valid open < close pair.
  if (h.opensAt >= h.closesAt) return "invalid_request";
  return null;
}

export const businessHoursAudit = (
  { db, storeId, actor, hours }: PutHoursInput, before: BusinessHourRow[] | null, nowIso?: string
) => db.prepare(`
  INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json${nowIso ? ", created_at" : ""})
  VALUES (?, ${nowIso ? "CASE WHEN changes() = 1 THEN 'staff' ELSE 'hours_conflict' END" : "'staff'"},
    ?, 'business_hours.update', 'store', ?, ?${nowIso ? ", ?" : ""})
`).bind(crypto.randomUUID(), actor.id, storeId,
  JSON.stringify({ before, after: hours, adminRole: actor.role, ...actingDevice(actor) }), ...(nowIso ? [nowIso] : []));

export const insertBusinessHour = ({ db, storeId, actor }: Omit<PutHoursInput, "hours">, h: BusinessHourRow) => {
  const app = actor.deviceId !== undefined;
  return db.prepare(`
    INSERT INTO store_business_hours (id, store_id, weekday, opens_at, closes_at, active)
    SELECT lower(hex(randomblob(16))), ?, ?, ?, ?, ?
    ${app ? "WHERE changes() = 1 AND NOT EXISTS (SELECT 1 FROM store_business_hours WHERE store_id = ? AND weekday = ?)" : ""}
  `).bind(storeId, h.weekday, h.opensAt, h.closesAt, h.closed ? 0 : 1, ...(app ? [storeId, h.weekday] : []));
};

export const MULTIPLE_HOURS = `SELECT weekday FROM store_business_hours
  WHERE store_id = ? GROUP BY weekday HAVING COUNT(*) > 1`;

export const putBusinessHours = async (input: PutHoursInput): Promise<PutResult> => {
  if (!isAdminAllowedForStoreSettings(input.actor, input.storeId)) return { ok: false, error: "forbidden" };
  if (!Array.isArray(input.hours) || input.hours.length !== 7) {
    return { ok: false, error: "invalid_request" };
  }
  // Row-level type guards before Set computation (input.hours comes from JSON, may contain null rows).
  for (const rawH of input.hours as unknown[]) {
    const rowError = validateHoursRow(rawH);
    if (rowError) return { ok: false, error: rowError };
  }
  // Weekday 0..6 must each appear exactly once.
  const weekdaySet = new Set(input.hours.map((h) => h.weekday));
  if (weekdaySet.size !== 7) {
    return { ok: false, error: "invalid_request" };
  }

  if (!await storeExists(input.db, input.storeId)) return { ok: false, error: "store_not_found" };

  // Audit before/after: this endpoint replaces all 7 rows (DELETE + INSERT),
  // so without a before-snapshot the audit log cannot show what changed —
  // matters more now that store-scoped staff can edit hours too (parity with
  // the closures audit metadata).
  const beforeResult = await getBusinessHours(input.db, input.storeId);
  const beforeHours = beforeResult.ok ? beforeResult.businessHours : null;

  // Reject if any weekday has multiple existing rows — this editor manages
  // single-window-per-day only.  Overwriting multi-window data would silently
  // destroy it, so we surface the conflict instead.
  const multiRow = await input.db
    .prepare(`${MULTIPLE_HOURS} LIMIT 1`)
    .bind(input.storeId)
    .first<{ weekday: number }>();
  if (multiRow) return { ok: false, error: "invalid_request" };

  // D1 does not support ON CONFLICT for ALTER'd unique constraints reliably.
  // Use DELETE + INSERT pattern for upsert.
  const deleteStmt = input.db
    .prepare("DELETE FROM store_business_hours WHERE store_id = ?")
    .bind(input.storeId);

  const insertStmts = input.hours.map((h) => insertBusinessHour(input, h));

  try {
    await input.db.batch([
      adminWriteGuard(input.db, input.actor),
      deleteStmt,
      ...insertStmts,
      businessHoursAudit(input, beforeHours)
    ]);
  } catch (error) {
    if (await adminWriteWasRevoked(input.db, input.actor, error)) {
      return { ok: false, error: "forbidden" };
    }
    // Transient D1 failure. CHECK-constraint violations are already excluded by
    // validateHoursRow above, so this is a write failure, not bad input —
    // surface a typed error instead of letting an unhandled exception 500.
    captureBatchWriteFailure(error, { component: "settings-business-hours", op: "batch_write_failed" });
    return { ok: false, error: "write_failed" };
  }
  return { ok: true };
};
