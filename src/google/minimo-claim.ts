type Block = {
  job_id: string; google_action: string; external_block_id: string; store_id: string;
  calendar_id: string; minimo_reservation_id: string | null; google_event_etag: string | null;
};

// Reuse this guard throughout the batch. A pending ID becomes the linked ID, and the
// returned ETag replaces the old one. A schedule change alone must not lose that link.
export function minimoWriteClaim(
  row: Block,
  event: { id: string; etag?: string; updated?: string },
  claim: { attempts: number; lockedUntil: string },
  nowIso: string,
  state: "active" | "cancelled"
) {
  return {
    sql: `SELECT 1 FROM calendar_sync_jobs j
      JOIN external_blocks b ON j.owner_type='external_block' AND j.owner_id=b.id
      JOIN stores s ON s.id=b.store_id
      LEFT JOIN google_calendar_events g ON g.calendar_id=s.google_calendar_id AND g.google_event_id=?
      WHERE j.id=? AND j.google_action=? AND j.status='processing' AND j.attempts=?
        AND j.locked_until=? AND j.locked_until>?
        AND b.id=? AND b.source='minimo' AND b.status=? AND b.minimo_reservation_id=?
        AND b.store_id=? AND s.google_calendar_id=?
        AND (b.google_event_id=? OR (b.google_event_id IS NULL AND EXISTS (
          SELECT 1 FROM minimo_calendar_creations c WHERE c.external_block_id=b.id
            AND c.calendar_id=s.google_calendar_id AND c.google_event_id=?)))
        AND (b.google_event_etag IS ? OR b.google_event_etag IS ?)
        AND NOT EXISTS (SELECT 1 FROM external_blocks x WHERE x.google_event_id=? AND x.id<>b.id)
        AND NOT EXISTS (SELECT 1 FROM google_calendar_events x WHERE x.external_block_id=b.id AND x.status='active'
          AND (x.calendar_id<>s.google_calendar_id OR x.google_event_id<>?))
        AND (g.google_event_id IS NULL OR (g.store_id=b.store_id AND g.external_block_id=b.id AND g.source_type='external_block'
          AND g.status IN ('active','conflict','deleted') AND (g.google_updated_at IS NULL OR g.google_updated_at=?
            OR julianday(g.google_updated_at)<=julianday(?))))`,
    bindings: [event.id, row.job_id, row.google_action, claim.attempts, claim.lockedUntil, nowIso,
      row.external_block_id, state, row.minimo_reservation_id, row.store_id, row.calendar_id, event.id, event.id,
      row.google_event_etag, event.etag ?? null, event.id, event.id, event.updated ?? null, event.updated ?? null]
  };
}
