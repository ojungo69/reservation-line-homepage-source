import { expirePendingReservations } from "./expiration";

// `drain` defaults to true for the request-time path (shouldExpireBeforeFetch)
// and the queue handler: those must fully clear expired holds (so a just-expired
// slot shows free on the very next read) and are NOT under the cron watchdog.
//
// The cron PRELUDE passes `drain: false` so a scheduled tick does a SINGLE
// bounded batch (≤200 rows) instead of looping over an unbounded backlog. The
// prelude runs sequentially ahead of the claim fan-out under a fixed
// PRELUDE_TASK_TIMEOUT_MS budget, so an unbounded drain there could false-kill a
// large-but-legitimate backlog (and starve the downstream dispatch). Bounding it
// per tick keeps the budget honest; any overflow drains over later cron ticks
// and the on-read request path (which still drains fully).
export const expireReservationsBeforeSideEffects = async (
  db: D1Database,
  options: { drain?: boolean } = {}
) => {
  const result = await expirePendingReservations({
    db,
    maxReservations: 200,
    drain: options.drain ?? true
  });
  if (!result.ok) {
    if (result.reason === "d1_export_locked") {
      // A long-running D1 export (backup-verify's weekly `wrangler d1 export`) is
      // transiently rejecting writes. Skip this tick's bounded expiry sweep rather
      // than throwing — a throw would escape to the cron / queue boundary as a
      // generic `pending_reservation_expiration_*` error that is no longer
      // recognizable as the transient export-lock, and get captured. The sweep
      // drains on a later tick once the export clears. Sentry RESERVATION-LINE-HOMEPAGE-D.
      console.warn("pending_reservation_expiration_d1_export_locked", { event: "d1_export_locked" });
      return;
    }
    if (result.reason === "transient_d1") {
      // D1 側の一過性インフラ障害で掃除処理が失敗しても本来の request / cron / queue
      // を落とさず、次回 sweep に回す。原エラーは expiration 側で capture 済みなので
      // 観測性は維持される。Sentry RESERVATION-LINE-HOMEPAGE-E/F。
      console.warn("pending_reservation_expiration_transient_d1", { event: "transient_d1" });
      return;
    }
    throw new Error(`pending_reservation_expiration_${result.reason}`);
  }
};
