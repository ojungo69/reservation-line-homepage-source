import { jstDayKey } from "../admin/shared";
import type { WorkerBindings } from "../bindings";
import { parseMinimoConfig } from "./config";

const STALE_MS = 2 * 60 * 60 * 1000;
// A day is written under a 90-second lease, so a younger pending mark is a write still in flight.
const PENDING_MS = 3 * 60 * 1000;
// A held day leaves one of these on every sweep. They say nothing against the sweep itself.
const HOLD_ERRORS = new Set(["minimo_remote_changed", "minimo_write_review_required"]);
// These pass by themselves. Any other minimo_ error comes back in every sweep until a person acts.
const PASSING_ERRORS = new Set(["minimo_local_changed", "minimo_write_unverified", "minimo_lease_lost"]);

type StoreRow = {
  store_id: string; paused_reason: string | null; last_inbound_success_at: string | null;
  last_success_at: string | null; next_outbound_at: string; last_error: string | null; outbound_stalls: number;
};
type DayRow = { store_id: string; date: string; status: string; updated_at: string; close_only: number };

export async function readMinimoHealth(env: WorkerBindings, now = Date.now()) {
  const { mode, accounts } = parseMinimoConfig(env);
  if (mode !== "apply") return { status: "off", stores: [] };
  const today = jstDayKey(now);
  const [stores, days] = await env.DB.batch([
    env.DB.prepare(`SELECT store_id, paused_reason, last_inbound_success_at, last_success_at, next_outbound_at, last_error, outbound_stalls
      FROM minimo_sync_state`),
    env.DB.prepare(`SELECT store_id, date, status, updated_at, pending_owned_json IS NULL AS close_only
      FROM minimo_schedule_state WHERE date >= ? ORDER BY date`).bind(today)
  ]);
  // A missing or unreadable time compares false, so it reports late.
  const fresh = (at: string | null | undefined, limit = STALE_MS) => now - Date.parse(at ?? "") <= limit;
  const sweeps = (store: StoreRow, current: DayRow[], intervalMs: number) => {
    const limit = Math.max(STALE_MS, 2 * intervalMs);
    if (fresh(store.last_success_at, limit)) return true;
    // Two runs in a row passed no day. The error can hide that, as a held day's error is carried along.
    if (store.outbound_stalls > 1) return false;
    const error = store.last_error;
    // A held day keeps a sweep from finishing, but each run that ends books the next one.
    if (!error || HOLD_ERRORS.has(error)) return fresh(store.next_outbound_at, limit - intervalMs);
    if (error.startsWith("minimo_") && !PASSING_ERRORS.has(error)) return false;
    // One failure must not raise an alarm beside a held day, so the last saved day counts for a while.
    return current.some((row) => fresh(row.updated_at, limit));
  };
  // The engine stops every store while any row is paused, also one that left the configuration.
  const paused = (stores.results as StoreRow[]).some((row) => row.paused_reason);
  return {
    status: "ok",
    stores: accounts.map(({ storeId, intervalMinutes }) => {
      const store = (stores.results as StoreRow[]).find((row) => row.store_id === storeId);
      const current = (days.results as DayRow[]).filter((row) => row.store_id === storeId);
      const runs = store && fresh(store.last_inbound_success_at) && sweeps(store, current, intervalMinutes * 60_000);
      const state = runs ? "ok" : "late";
      return {
        storeId,
        state: paused ? "paused" : state,
        // Today is over before a person could act on it. A close-only write happens on a blocked day alone, which stays held.
        held: current.filter((row) => row.date > today && (row.status === "blocked"
          || (row.status === "pending" && (row.close_only || now - Date.parse(row.updated_at) >= PENDING_MS)))).map((row) => row.date)
      };
    })
  };
}
