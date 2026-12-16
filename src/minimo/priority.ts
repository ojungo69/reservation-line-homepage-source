import type { MinimoAccount } from "./config";
import type { MinimoSchedule } from "./schedule";

export type PriorityDay = {
  account: MinimoAccount;
  date: string;
  reservationIds: Set<string>;
};

// Leave the global lease available for the scheduled sweep at minutes 07, 17, ... 57.
export function priorityDeadline(now: number): number {
  const tick = 10 * 60_000;
  const elapsed = (now + 3 * 60_000) % tick;
  if (elapsed < 20_000) return now;
  return now + Math.min(90_000, tick - elapsed - 15_000);
}

/** A start that has passed during the two re-reads must survive a full-day replacement. */
export function closureHasStarted(before: MinimoSchedule, plan: MinimoSchedule, now: number) {
  return before.entries.some((entry, index) => {
    const retained = new Set(plan.entries[index].openSlots);
    return entry.openSlots.some(slot => Date.parse(slot) <= now && !retained.has(slot));
  });
}

// The signal is a hint, not a saved time. A moved booking protects its current day.
export async function groupPriorityDays(
  db: D1Database, accounts: MinimoAccount[], ids: readonly string[], now: number
): Promise<PriorityDay[]> {
  const iso = new Date(now).toISOString();
  const rows = await db.prepare(`SELECT r.id, r.store_id, r.resource_id, date(r.start_at, '+9 hours') AS day
    FROM reservations r WHERE r.id IN (SELECT value FROM json_each(?))
      AND (r.status='confirmed' OR (r.status='pending_approval'
        AND (r.pending_expires_at IS NULL OR julianday(r.pending_expires_at)>julianday(?))))
      AND julianday(r.end_at)>julianday(?)
      AND NOT EXISTS (SELECT 1 FROM minimo_schedule_state d WHERE d.store_id=r.store_id
        AND d.date=date(r.start_at, '+9 hours') AND d.status='pending')
    ORDER BY r.start_at, r.id`).bind(JSON.stringify(ids), iso, iso)
    .all<{ id: string; store_id: string; resource_id: string; day: string }>();
  const groups = new Map<string, PriorityDay>();
  for (const row of rows.results) {
    const account = accounts.find(a => a.storeId === row.store_id);
    if (!account?.staff.some(s => s.resourceId === row.resource_id)) continue;
    const key = `${account.storeId}:${row.day}`;
    const day = groups.get(key) ?? { account, date: row.day, reservationIds: new Set<string>() };
    day.reservationIds.add(row.id);
    groups.set(key, day);
  }
  return [...groups.values()];
}
