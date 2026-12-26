-- specs/035-calendar-moves
-- A Google event moved or shared to another store's calendar keeps its id, so the id is unique per store, not overall.
-- The id comes first: Minimo's writers look an event up by its id alone.
DROP INDEX idx_external_blocks_google_event;
CREATE UNIQUE INDEX idx_external_blocks_google_event ON external_blocks(google_event_id, store_id)
  WHERE google_event_id IS NOT NULL;

-- A Minimo booking's event id stays unique overall, as before: its writers refuse an id that any other block holds
-- (src/google/minimo-event.ts), so a second holder would keep that booking's changes from reaching Google.
CREATE TRIGGER IF NOT EXISTS trg_external_blocks_minimo_event_insert
BEFORE INSERT ON external_blocks
WHEN NEW.google_event_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM external_blocks
  WHERE google_event_id = NEW.google_event_id AND (source = 'minimo' OR NEW.source = 'minimo')
)
BEGIN
  SELECT RAISE(ABORT, 'minimo_event_id_taken');
END;

CREATE TRIGGER IF NOT EXISTS trg_external_blocks_minimo_event_update
BEFORE UPDATE OF google_event_id, source ON external_blocks
WHEN NEW.google_event_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM external_blocks
  WHERE google_event_id = NEW.google_event_id AND id <> NEW.id AND (source = 'minimo' OR NEW.source = 'minimo')
)
BEGIN
  SELECT RAISE(ABORT, 'minimo_event_id_taken');
END;

-- A plan moved onto a taken time used to leave an open warning. The import now gives up its old time and records the
-- overlap as resolved, as it does for a new plan (0035).
UPDATE google_calendar_conflicts
SET resolution_status = 'ignored',
    resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    resolved_by = 'system:auto_external_block_overlap'
WHERE conflict_type = 'external_block_slot_conflict' AND resolution_status = 'open';
