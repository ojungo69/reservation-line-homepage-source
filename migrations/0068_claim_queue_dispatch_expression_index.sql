-- The claim queries compare datetime(available_at). Without an index on that exact expression they
-- keep only the status-prefix search, and a table scan once ANALYZE or PRAGMA optimize has run.
-- This index must exist before anyone runs either in production (spec 016 R4/T051).
CREATE INDEX IF NOT EXISTS idx_notification_jobs_status_available_dt
  ON notification_jobs(status, datetime(available_at));
CREATE INDEX IF NOT EXISTS idx_calendar_sync_jobs_status_available_dt
  ON calendar_sync_jobs(status, datetime(available_at));
