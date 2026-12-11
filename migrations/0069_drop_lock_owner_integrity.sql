-- Rollback of 0067 (spec 016 US3), prepared before its promotion and used only if the
-- lock owner triggers block a real writer. It removes the five triggers and changes no row.
-- If this is applied, the next migration moves to the next free number.
-- Renumbered from 0068: spec 016 T051 took 0068 (claim queue indexes). The US2 rollback is
-- 0070 on the branch 016-us2-rollback-ready. The two rollbacks drop different triggers.
DROP TRIGGER IF EXISTS trg_slot_locks_owner_insert;
DROP TRIGGER IF EXISTS trg_customer_time_locks_owner_insert;
DROP TRIGGER IF EXISTS trg_slot_locks_owner_immutable;
DROP TRIGGER IF EXISTS trg_customer_time_locks_owner_immutable;
DROP TRIGGER IF EXISTS trg_reservations_delete_requires_released_locks;
