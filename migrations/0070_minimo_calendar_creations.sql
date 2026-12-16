-- Allocate an ID before sending a new Minimo event. A lost response must not
-- turn that ID into either a confirmed link or a different retry target.
CREATE TABLE minimo_calendar_creations (
  external_block_id TEXT NOT NULL PRIMARY KEY REFERENCES external_blocks(id) ON DELETE CASCADE,
  calendar_id TEXT NOT NULL CHECK (length(trim(calendar_id)) BETWEEN 1 AND 320 AND instr(calendar_id, char(0)) = 0),
  google_event_id TEXT NOT NULL UNIQUE CHECK (
    length(google_event_id) = 36 AND instr(google_event_id, char(0)) = 0
    AND substr(google_event_id, 1, 4) = 'mn01'
    AND substr(google_event_id, 5) NOT GLOB '*[^0-9a-f]*'
  ),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TRIGGER trg_minimo_calendar_creation_owner
BEFORE INSERT ON minimo_calendar_creations
BEGIN
  SELECT RAISE(ABORT, 'invalid_minimo_calendar_owner') WHERE NOT EXISTS (
    SELECT 1 FROM external_blocks b JOIN stores s ON s.id = b.store_id
    WHERE b.id = NEW.external_block_id AND b.source = 'minimo' AND b.status = 'active'
      AND b.google_event_id IS NULL AND s.google_calendar_id = NEW.calendar_id
  );
  -- REPLACE deletes the original row, bypassing a BEFORE UPDATE guard.
  SELECT RAISE(ABORT, 'minimo_calendar_creation_conflict') WHERE EXISTS (
    SELECT 1 FROM minimo_calendar_creations
    WHERE external_block_id = NEW.external_block_id OR google_event_id = NEW.google_event_id
  );
END;

CREATE TRIGGER trg_minimo_calendar_creation_immutable
BEFORE UPDATE ON minimo_calendar_creations
BEGIN
  SELECT RAISE(ABORT, 'minimo_calendar_creation_immutable');
END;
