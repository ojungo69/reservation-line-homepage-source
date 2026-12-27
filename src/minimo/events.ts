export type MinimoEvent = { id: string; storeId: string } & (
  { kind: "taken" | "closed"; startAt: string } | { kind: "accepted"; date: string; closed: number; opened: number });

/**
 * What a person should hear of in the last 48 hours, oldest first: a Minimo booking that came to a time already taken, or
 * to a day on which the store is closed, and a day that was taken as someone left it on Minimo. Times, stores and counts
 * only: no customer, title or stylist (specs/036-minimo-accept-and-tell). The newest win when there are more than one
 * answer holds.
 */
export async function readMinimoEvents(db: D1Database, nowMs = Date.now()): Promise<MinimoEvent[]> {
  const { results } = await db.prepare(`
    SELECT substr(id, 1, 16) AS id, target_id AS storeId, action, metadata_json AS metadata FROM audit_logs
    WHERE julianday(created_at) >= julianday(?)
      AND CASE action
        WHEN 'minimo_sync_conflict' THEN json_extract(metadata_json, '$.reason') IN ('slot_conflict', 'store_closed')
          AND json_extract(metadata_json, '$.start_at') IS NOT NULL
        WHEN 'minimo_sync_accept' THEN json_extract(metadata_json, '$.closed') + json_extract(metadata_json, '$.opened') > 0
      END
    ORDER BY julianday(created_at) DESC, id DESC LIMIT 128`)
    .bind(new Date(nowMs - 48 * 60 * 60_000).toISOString())
    .all<{ id: string; storeId: string; action: string; metadata: string }>();
  return results.reverse().map(({ id, storeId, action, metadata }) => {
    const { reason, start_at: startAt, date, closed, opened } = JSON.parse(metadata) as {
      reason: string; start_at: string; date: string; closed: number; opened: number;
    };
    if (action === "minimo_sync_accept") return { id, storeId, kind: "accepted", date, closed, opened };
    return { id, storeId, kind: reason === "store_closed" ? "closed" : "taken", startAt };
  });
}
