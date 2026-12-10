-- Rollback of 0067 (spec 016 US3), prepared before its promotion and used only if the
-- lock owner triggers block a real writer. It removes the five triggers and changes no row.
-- If this is applied, the next migration moves to the next free number.
DROP TRIGGER IF EXISTS trg_slot_locks_owner_insert;
DROP TRIGGER IF EXISTS trg_customer_time_locks_owner_insert;
DROP TRIGGER IF EXISTS trg_slot_locks_owner_immutable;
DROP TRIGGER IF EXISTS trg_customer_time_locks_owner_immutable;
DROP TRIGGER IF EXISTS trg_reservations_delete_requires_released_locks;
