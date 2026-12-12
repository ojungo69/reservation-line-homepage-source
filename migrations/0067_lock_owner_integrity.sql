-- Lock owner integrity (specs/016-db-consistency, US3). Expand only: triggers, no data rewrite, no table rebuild.
-- slot_locks and customer_time_locks name their owner by owner_type and owner_id without a foreign key.
-- Every writer inserts the owner row before its locks in the same batch and releases the locks before
-- it deletes a reservation, so the running Worker stays compatible with these triggers.
-- They check future writes only. Existing rows are not inspected, backfilled or changed.
-- Before applying, the count of locks whose owner is missing (check PF1) must be 0 in the target database.
-- The RAISE messages avoid the words slot_locks, customer_time_locks and store_closed,
-- because src/reservations/write-error.ts classifies write errors by those substrings.
-- admin_hold has no owner table and no writer, so a lock of that kind is always refused.
-- Rollback: DROP TRIGGER IF EXISTS for each of the five names below. No row changes.

CREATE TRIGGER IF NOT EXISTS trg_slot_locks_owner_insert
BEFORE INSERT ON slot_locks
WHEN NOT (
  (NEW.owner_type = 'reservation'
    AND EXISTS (SELECT 1 FROM reservations WHERE id = NEW.owner_id))
  OR (NEW.owner_type = 'external_block'
    AND EXISTS (SELECT 1 FROM external_blocks WHERE id = NEW.owner_id))
)
BEGIN
  SELECT RAISE(ABORT, 'lock_owner_missing');
END;

CREATE TRIGGER IF NOT EXISTS trg_customer_time_locks_owner_insert
BEFORE INSERT ON customer_time_locks
WHEN NOT EXISTS (SELECT 1 FROM reservations WHERE id = NEW.owner_id)
BEGIN
  SELECT RAISE(ABORT, 'lock_owner_missing');
END;

CREATE TRIGGER IF NOT EXISTS trg_slot_locks_owner_immutable
BEFORE UPDATE OF owner_type, owner_id ON slot_locks
WHEN OLD.owner_type IS NOT NEW.owner_type OR OLD.owner_id IS NOT NEW.owner_id
BEGIN
  SELECT RAISE(ABORT, 'lock_owner_immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_customer_time_locks_owner_immutable
BEFORE UPDATE OF owner_type, owner_id ON customer_time_locks
WHEN OLD.owner_type IS NOT NEW.owner_type OR OLD.owner_id IS NOT NEW.owner_id
BEGIN
  SELECT RAISE(ABORT, 'lock_owner_immutable');
END;

-- No foreign key cascades a delete into reservations, so only a direct DELETE fires this trigger.
-- external_blocks gets no such guard: a store or resource delete can cascade to external_blocks
-- before slot_locks, and a guard there would abort that cascade.
CREATE TRIGGER IF NOT EXISTS trg_reservations_delete_requires_released_locks
BEFORE DELETE ON reservations
WHEN EXISTS (SELECT 1 FROM slot_locks WHERE owner_type = 'reservation' AND owner_id = OLD.id)
  OR EXISTS (SELECT 1 FROM customer_time_locks WHERE owner_type = 'reservation' AND owner_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'reservation_has_locks');
END;
