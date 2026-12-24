import { availabilityKey } from "./outbound";
import type { MinimoSchedule } from "./schedule";

export type StoredDay = { snapshot_json: string; owned_json: string; pending_snapshot_json: string | null; pending_owned_json: string | null };
export type SettledDay = [status: "verified" | "blocked", snapshot: string, owned: string];

// Matching slots cannot prove that our POST closed a slot. Keep only previously verified rights.
function retainedOwnership(verified: string, planned: string): string {
  const previous = JSON.parse(verified) as Record<string, string[]>;
  const next = JSON.parse(planned) as Record<string, string[]>;
  return JSON.stringify(Object.fromEntries(Object.entries(previous).flatMap(([staff, slots]) => {
    if (!Object.hasOwn(next, staff)) return [];
    const kept = slots.filter(slot => next[staff].includes(slot));
    return kept.length ? [[staff, kept]] : [];
  })));
}

export function recoveredDayState(
  row: StoredDay, observed: MinimoSchedule, nowMs: number, discardOwnership = false
): SettledDay | null {
  if (discardOwnership) return ["verified", JSON.stringify(observed), "{}"];
  // Open slots per staff decide whether a pending write landed; reservations can change on their own.
  const observedKey = availabilityKey(observed, nowMs);
  const matches = (json: string | null) => json !== null && observedKey === availabilityKey(JSON.parse(json), nowMs);
  if (matches(row.pending_snapshot_json)) {
    // A close-only write owns nothing; keep the day blocked on its reviewed baseline.
    return row.pending_owned_json === null
      ? ["blocked", row.snapshot_json, row.owned_json] : ["verified", JSON.stringify(observed), retainedOwnership(row.owned_json, row.pending_owned_json)];
  }
  // If the pending write never landed, keep the verified ownership.
  return matches(row.snapshot_json) ? ["verified", JSON.stringify(observed), row.owned_json] : null;
}

/**
 * The same decision without an operator, except that a write that never landed keeps only the rights shared with the
 * plan too. A close-only write never releases its day, not even when Minimo shows the reviewed baseline, and a day that
 * matches neither the plan nor the schedule before it is held for review.
 */
export function settledDayState(row: StoredDay, observed: MinimoSchedule, nowMs: number): SettledDay {
  const planned = row.pending_owned_json;
  if (planned === null || !recoveredDayState(row, observed, nowMs)) return ["blocked", row.snapshot_json, row.owned_json];
  // A start that our write reopened and someone closed again looks like a write that never landed, so its right goes too.
  return ["verified", JSON.stringify(observed), retainedOwnership(row.owned_json, planned)];
}
