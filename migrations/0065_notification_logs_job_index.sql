-- specs/015-notification-retention: the retention sweep deletes old notification_jobs,
-- and the ON DELETE CASCADE finds each job's notification_logs by notification_job_id.
CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(notification_job_id);
