import { OTHER_EVENT_OWNER_SQL, transferDeleteKey } from "../google/calendar-sync";
import { MEMOS_SQL } from "../google/calendar-memos";
import { MAX_SERVICE_SELECTIONS, RESERVATION_INTERVAL_MINUTES, resolveTotalTreatmentDuration, SLOT_LOCK_INTERVAL_MINUTES } from "../reservations/slot-times";
import { ONLY_CHAIR_SQL } from "./shared";
import { requireOneChange, sha256Hex } from "./settings-common";
import { addMinutes, toIso } from "./reservation-time-utils";

type Menu = {
  id: string; name: string; duration_minutes: number; store_id: string; active: number; mens_menu: number;
  label: string | null; amount: number | null; combo: number | null; prefix: string | null;
};
type Calendar = {
  timezone: string; calendar: string | null; destination: string | null; event: string | null; busy: number;
  ledger: string | null; store: string | null; ownerEvent: string | null; ownerCalendar: string | null;
};

const price = (menu: Menu, selection: Menu[]) => {
  const label = menu.label?.trim();
  const yen = (amount: number) => amount.toLocaleString("ja-JP") + "円";
  if (label) return /^\d{1,7}$/.test(label) ? yen(Number(label)) : label;
  if (menu.amount === null) return null;
  if (menu.combo === null && menu.prefix === null) return yen(menu.amount);
  const prefix = menu.prefix?.trim();
  if (menu.combo === null || !prefix || prefix.includes("｜")) return null;
  const paired = selection.some((other) => other !== menu && other.name.split("｜", 1)[0].trim() === prefix && other.name.includes("｜"));
  return yen(paired ? menu.combo : menu.amount);
};

// Compare the exact rows used for pricing and matching again before removing the old menu list.
const CATALOG = `
  SELECT json_group_array(json_object('id', id, 'name', name, 'store_id', store_id, 'active', active, 'mens_menu', mens_menu,
    'duration_minutes', duration_minutes, 'label', price_label, 'amount', price_amount, 'combo', combo_price_amount, 'prefix', combo_with_prefix))
  FROM (SELECT * FROM services WHERE (store_id = ? AND id IN (SELECT value FROM json_each(?)))
    OR (store_id = ? AND active = 1 AND name IN (SELECT value FROM json_each(?))) ORDER BY id)`;

const CALENDAR = `
  SELECT json_object('timezone', dest.timezone, 'calendar', src.google_calendar_id, 'destination', dest.google_calendar_id, 'event', r.google_event_id,
    'ledger', e.id, 'store', e.store_id, 'ownerCalendar', e.calendar_id, 'ownerEvent', e.google_event_id,
    'busy', (${OTHER_EVENT_OWNER_SQL})
      OR EXISTS (SELECT 1 FROM google_calendar_events g WHERE g.reservation_id = r.id AND g.status IN ('conflict', 'ignored'))
      OR EXISTS (
        SELECT 1 FROM google_calendar_conflicts c WHERE c.reservation_id = r.id AND c.conflict_type = 'reservation_event_deleted'
          -- A claimed decision can reopen until the resolver commits its audit.
          AND (c.resolution_status = 'open' OR (c.resolution_status IN ('approved_as_cancel', 'rejected') AND NOT EXISTS (
            SELECT 1 FROM audit_logs a WHERE a.target_type = 'google_calendar_conflict' AND a.target_id = c.id
              AND a.action = 'reservation_event_deleted_' || c.resolution_status)))
      )
      OR EXISTS (
        SELECT 1 FROM calendar_sync_jobs j WHERE j.owner_type = 'reservation' AND j.owner_id = r.id AND j.status <> 'succeeded'
          AND (j.status = 'processing' OR j.dedupe_key GLOB 'transfer-delete:*'
            OR (r.google_event_id IS NULL AND j.google_action = 'upsert' AND (j.attempts > 0 OR EXISTS (
              SELECT 1 FROM audit_logs a WHERE a.target_type = 'calendar_sync_jobs' AND a.target_id = j.id AND a.action = 'admin_sync_job_retry_queued'))))
      ))
  FROM reservations r JOIN stores src ON src.id = r.store_id JOIN stores dest ON dest.id = ?
  LEFT JOIN google_calendar_events e ON e.reservation_id = r.id AND e.status = 'active' AND e.source_type = 'reservation'
  WHERE r.id = ?`;

const syncing = (row: Calendar, store: string) => row.busy ||
  (row.event === null ? row.ledger !== null : !row.event || row.store !== store || row.ownerCalendar !== row.calendar || row.ownerEvent !== row.event);

export const MEMO_OVERLAP = `SELECT 1 FROM (${MEMOS_SQL}) WHERE storeId = ? AND startAt < ? AND endAt > ?`;

export async function transferSelection(
  db: D1Database, r: { id: string; store_id: string; start_at: string; duration_minutes: number; version: number },
  current: { serviceId: string; name: string; durationMinutes: number }[], legacy: boolean, storeId: string, resourceId: string, start: Date
) {
  const ids = current.map((m) => m.serviceId), names = current.map((m) => m.name);
  const catalogArgs = [r.store_id, JSON.stringify(ids), storeId, JSON.stringify(names)];
  const [catalog, calendars] = await db.batch([
    db.prepare(`SELECT (${CATALOG}) AS data`).bind(...catalogArgs),
    db.prepare(`SELECT (${CALENDAR}) AS data, version FROM reservations WHERE id = ?`).bind(storeId, r.id, r.id)
  ]);
  const fresh = calendars.results[0] as { data: string | null; version: number } | undefined;
  if (!fresh?.data || fresh.version !== r.version) return "version_conflict" as const;
  const calendar = fresh.data;
  const row: Calendar = JSON.parse(calendar);
  if (row.calendar !== null && row.calendar === row.destination) return "invalid_request" as const;
  if (syncing(row, r.store_id)) return "syncing" as const;
  const data = (catalog.results[0] as { data: string }).data;
  const services: Menu[] = JSON.parse(data);
  const from = ids.map((id) => services.find((menu) => menu.id === id));
  if (!from.length || from.length > MAX_SERVICE_SELECTIONS || !from.every((m): m is Menu => !!m)) return "transfer_menu" as const;
  if (legacy && (from[0].name !== current[0].name || from[0].duration_minutes !== current[0].durationMinutes)) return "version_conflict" as const;
  const chosen = names.map((name, i) => {
    const matches = services.filter((menu) => menu.store_id === storeId && menu.name === name && menu.mens_menu === from[i].mens_menu);
    return matches.length === 1 ? matches[0] : undefined;
  });
  if (!chosen.every((m): m is Menu => !!m && m.duration_minutes % SLOT_LOCK_INTERVAL_MINUTES === 0) ||
      new Set(chosen).size !== chosen.length) return "transfer_menu" as const;
  const total = resolveTotalTreatmentDuration(chosen);
  if (!total.ok) return "transfer_menu" as const;
  const currentMinutes = r.duration_minutes - RESERVATION_INTERVAL_MINUTES;
  const minutes = total.durationMinutes - RESERVATION_INTERVAL_MINUTES;
  const menuIds = chosen.map((m) => m.id);
  const prices = chosen.map((m, i) => ({ from: price(from[i], from), to: price(m, chosen) }));
  const end = toIso(addMinutes(start, minutes)), release = toIso(addMinutes(start, minutes + RESERVATION_INTERVAL_MINUTES));
  const seen = await sha256Hex(JSON.stringify([r.id, r.version, r.store_id, r.start_at, r.duration_minutes, current, storeId, resourceId,
    toIso(start), menuIds, minutes, prices, data]));
  const remove = row.ledger ? await transferDeleteKey({
    id: row.ledger, store_id: r.store_id, calendar_id: row.calendar!, google_event_id: row.event!, reservation_id: r.id
  }) : null;
  const guard = (saved: typeof current, nowIso: string) => db.prepare(`
    INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
    SELECT ?, 'transfer_changed', 'transfer_guard', 'started', ?
    WHERE (${CATALOG}) IS NOT ? OR (${CALENDAR}) IS NOT ?
      OR (SELECT json_group_array(json_array(service_id, name_snapshot, duration_minutes)) FROM (
        SELECT * FROM reservation_services WHERE reservation_id = ? ORDER BY display_order
      )) <> ?
      OR (${ONLY_CHAIR_SQL}) IS NOT ?
      OR EXISTS (${MEMO_OVERLAP})
  `).bind(crypto.randomUUID(), nowIso, ...catalogArgs, data, storeId, r.id, calendar, r.id,
    JSON.stringify(saved.map((m) => [m.serviceId, m.name, m.durationMinutes])), storeId, resourceId, storeId, release, toIso(start));
  const calendarStatements = (now: string) => {
    if (!remove) return [];
    const action = db.prepare(`
      INSERT INTO calendar_sync_jobs (id, dedupe_key, owner_type, owner_id, google_action, status, available_at, created_at, updated_at)
      VALUES (?, ?, 'reservation', ?, 'delete', 'queued', ?, datetime(?), ?)
    `).bind(crypto.randomUUID(), remove, r.id, now, now, now);
    return [action, requireOneChange(db, now)];
  };
  const isSyncing = async () => {
    const result = await db.prepare(`SELECT (${CALENDAR}) AS data`).bind(storeId, r.id).first<{ data: string }>();
    return result?.data && syncing(JSON.parse(result.data), r.store_id);
  };
  return { storeId, resourceId, timezone: row.timezone, chosen, guard, calendarStatements, remove, isSyncing,
    preview: { menuIds, currentMinutes, minutes, end, release, prices, seen, tell: "none" } } as const;
}
