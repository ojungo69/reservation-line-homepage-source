import type { WorkerBindings } from "../bindings";
import { JST_OFFSET_MS } from "../time-utils";
import { parseMinimoConfig } from "./config";

const STALE_MS = 2 * 60 * 60 * 1000;
// A day is written under a 90-second lease, so a younger pending mark is a write still in flight.
const PENDING_MS = 3 * 60 * 1000;
// These mean the sweep is not moving, although attempts and priority closes keep other times fresh.
const STUCK_ERRORS = new Set(["minimo_duration_exceeds_mapping", "minimo_outbound_stalled"]);

type StoreRow = {
  store_id: string; paused_reason: string | null; last_inbound_success_at: string | null;
  last_success_at: string | null; last_attempt_at: string | null; last_error: string | null;
};
type DayRow = { store_id: string; date: string; status: string; updated_at: string };

export async function readMinimoHealth(env: WorkerBindings, now = Date.now()) {
  const { mode, accounts } = parseMinimoConfig(env);
  if (mode !== "apply") return { status: "off", stores: [] };
  const [stores, days] = await env.DB.batch([
    env.DB.prepare(`SELECT store_id, paused_reason, last_inbound_success_at, last_success_at, last_attempt_at, last_error
      FROM minimo_sync_state`),
    env.DB.prepare("SELECT store_id, date, status, updated_at FROM minimo_schedule_state WHERE date >= ? ORDER BY date")
      .bind(new Date(now + JST_OFFSET_MS).toISOString().slice(0, 10))
  ]);
  // A missing or unreadable time compares false, so it reports late.
  const fresh = (at: string | null | undefined, limit = STALE_MS) => now - Date.parse(at ?? "") <= limit;
  // The engine stops every store while any row is paused, also one that left the configuration.
  const paused = (stores.results as StoreRow[]).some((row) => row.paused_reason);
  return {
    status: "ok",
    stores: accounts.map(({ storeId, intervalMinutes }) => {
      const store = (stores.results as StoreRow[]).find((row) => row.store_id === storeId);
      const current = (days.results as DayRow[]).filter((row) => row.store_id === storeId);
      const held = current.filter((row) => row.status === "blocked"
        || (row.status === "pending" && now - Date.parse(row.updated_at) >= PENDING_MS));
      const limit = Math.max(STALE_MS, 2 * intervalMinutes * 60_000);
      // A held day keeps a sweep from finishing, so a saved day, or an attempt while one is held, also shows it running.
      const swept = fresh(store?.last_success_at, limit) || (!STUCK_ERRORS.has(store?.last_error ?? "")
        && (current.some((row) => row.status === "verified" && fresh(row.updated_at, limit))
          || (held.length > 0 && fresh(store?.last_attempt_at, limit))));
      return {
        storeId,
        state: paused ? "paused" : fresh(store?.last_inbound_success_at) && swept ? "ok" : "late",
        held: held.map((row) => row.date)
      };
    })
  };
}
