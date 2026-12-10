-- Rollback of 0066 (spec 016 US2), prepared before its promotion and used only if the
-- guard blocks a real writer. It removes the two triggers and changes no row. If this
-- is applied, US3's lock-owner migration moves to the next free number.
DROP TRIGGER IF EXISTS trg_reservation_services_primary_insert;
DROP TRIGGER IF EXISTS trg_reservation_services_primary_update;
