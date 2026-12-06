CREATE TABLE reservation_menu_change_operations (
  operation_id TEXT NOT NULL PRIMARY KEY,
  reservation_id TEXT NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  -- length() stops at a NUL in text, so a NUL is refused for the limit to hold; a BLOB keeps its type here.
  idempotency_key TEXT NOT NULL CHECK (
    typeof(idempotency_key) = 'text'
    AND length(idempotency_key) <= 128
    AND instr(idempotency_key, char(0)) = 0
  ),
  request_hash TEXT NOT NULL CHECK (
    typeof(request_hash) = 'text'
    AND length(request_hash) = 64
    AND instr(request_hash, char(0)) = 0
    AND request_hash NOT GLOB '*[^0-9a-f]*'
  ),
  status TEXT NOT NULL CHECK (status IN ('started', 'succeeded', 'not_applied')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  before_version INTEGER,
  applied_version INTEGER,
  before_snapshot_json TEXT,
  after_snapshot_json TEXT,
  effects_json TEXT,
  UNIQUE (actor_id, idempotency_key),
  CHECK (
    (status = 'succeeded'
      AND typeof(before_version) = 'integer'
      AND typeof(applied_version) = 'integer'
      AND before_version >= 1
      AND applied_version = before_version + 1
      AND applied_version <= 9007199254740991
      -- json_valid() stops at a NUL in text too, so the stored JSON must have none to parse whole.
      AND CASE
        WHEN typeof(before_snapshot_json) = 'text' AND json_valid(before_snapshot_json)
          AND typeof(after_snapshot_json) = 'text' AND json_valid(after_snapshot_json)
          AND typeof(effects_json) = 'text' AND json_valid(effects_json)
        THEN json_type(before_snapshot_json) = 'object'
          AND json_type(after_snapshot_json) = 'object'
          AND json_type(effects_json) = 'object'
          AND instr(before_snapshot_json, char(0)) = 0
          AND instr(after_snapshot_json, char(0)) = 0
          AND instr(effects_json, char(0)) = 0
        ELSE 0
      END
    ) OR (status IN ('started', 'not_applied')
      AND before_version IS NULL AND applied_version IS NULL
      AND before_snapshot_json IS NULL AND after_snapshot_json IS NULL AND effects_json IS NULL)
  )
);

-- The reminder sender and dispatcher count a reservation's succeeded menu changes by applied version (spec 011,
-- research D7).
CREATE INDEX idx_reservation_menu_change_operations_reservation
  ON reservation_menu_change_operations(reservation_id, status, applied_version);

CREATE TRIGGER trg_reservation_menu_change_operations_finalized
BEFORE UPDATE ON reservation_menu_change_operations
WHEN OLD.status IN ('succeeded', 'not_applied')
BEGIN
  SELECT RAISE(ABORT, 'reservation_menu_change_operation_finalized');
END;

CREATE TRIGGER trg_reservation_menu_change_operations_identity_immutable
BEFORE UPDATE ON reservation_menu_change_operations
WHEN OLD.operation_id IS NOT NEW.operation_id
  OR OLD.reservation_id IS NOT NEW.reservation_id
  OR OLD.actor_id IS NOT NEW.actor_id
  OR OLD.idempotency_key IS NOT NEW.idempotency_key
  OR OLD.request_hash IS NOT NEW.request_hash
  OR OLD.created_at IS NOT NEW.created_at
BEGIN
  SELECT RAISE(ABORT, 'reservation_menu_change_operation_identity_immutable');
END;
