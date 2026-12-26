import { availabilityKey, carryOwnership, type MinimoEdit } from "./outbound";
import type { MinimoSchedule } from "./schedule";

export type StoredDay = { snapshot_json: string; owned_json: string; pending_snapshot_json: string | null; pending_owned_json: string | null };
type RecoveredDay = [status: "verified" | "blocked", snapshot: string, owned: string];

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
): RecoveredDay | null {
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
 * plan too: a start that our write reopened and someone closed again looks like one, so its right goes. A day that is
 * neither the plan nor the schedule before it is taken as it is. Nobody knows whether the write arrived, so it is judged
 * from the one of the two that leaves less for a person to have changed.
 */
export function settledDayState(
  row: StoredDay, observed: MinimoSchedule, nowMs: number
): { owned: Record<string, string[]>; edit: MinimoEdit | null } {
  // Only an older version's write leaves no planned rights. It wrote on a day held for review, where nothing was sure.
  if (row.pending_owned_json === null || row.pending_snapshot_json === null) return { owned: {}, edit: null };
  const verified = JSON.parse(row.owned_json) as Record<string, string[]>;
  const [landed, lost] = [row.pending_snapshot_json, row.snapshot_json].map((json) =>
    carryOwnership({ snapshot: JSON.parse(json) as MinimoSchedule, owned: verified }, observed, nowMs));
  const editSize = ({ edit }: typeof landed) => edit ? edit.closed + edit.opened : 0;
  // The second count is for a lost reopening: from the plan it looks like a cutoff, which is no person's change either.
  const { owned, edit } = (editSize(lost) - editSize(landed) || lost.changes - landed.changes) < 0 ? lost : landed;
  return { owned: JSON.parse(retainedOwnership(JSON.stringify(owned), row.pending_owned_json)) as Record<string, string[]>, edit };
}
