-- Expand-only menu guard. reservation_services is the menu list of a reservation
-- and its display_order 0 row is the primary. reservations.service_id mirrors that row.
-- A reservation without list rows (made before 0006) stays valid and keeps service_id as its only menu.
-- Validates future list writes only. Existing rows are neither checked nor rewritten.
-- AFTER, so the 0056 store checks and the UNIQUE and FK errors keep their messages.
-- No DELETE trigger: a menu change deletes the whole list before it writes the new one.
-- No trigger on reservations: a menu change updates service_id before it rewrites the list.

CREATE TRIGGER IF NOT EXISTS trg_reservation_services_primary_insert
AFTER INSERT ON reservation_services
WHEN NEW.display_order = 0 AND EXISTS (
  SELECT 1 FROM reservations WHERE id = NEW.reservation_id AND service_id <> NEW.service_id
)
BEGIN
  SELECT RAISE(ABORT, 'reservation_primary_service_mismatch');
END;

CREATE TRIGGER IF NOT EXISTS trg_reservation_services_primary_update
AFTER UPDATE OF reservation_id, service_id, display_order ON reservation_services
WHEN NEW.display_order = 0 AND EXISTS (
  SELECT 1 FROM reservations WHERE id = NEW.reservation_id AND service_id <> NEW.service_id
)
BEGIN
  SELECT RAISE(ABORT, 'reservation_primary_service_mismatch');
END;
