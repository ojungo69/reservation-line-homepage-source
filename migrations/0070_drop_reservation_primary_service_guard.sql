-- Rollback of 0066 (spec 016 US2), prepared before its promotion and used only if the
-- guard blocks a real writer. It removes the two triggers and changes no row.
-- Renumbered from 0067, then 0069: US3 took 0067 (lock owner integrity), spec 016 T051 took
-- 0068 (claim queue indexes), and the US3 rollback is 0069 on the branch
-- 016-us3-rollback-ready. The two rollbacks drop different triggers.
DROP TRIGGER IF EXISTS trg_reservation_services_primary_insert;
DROP TRIGGER IF EXISTS trg_reservation_services_primary_update;
