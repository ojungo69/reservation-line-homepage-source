-- Monthly LINE quota accounting and per-reservation notification history.
CREATE INDEX IF NOT EXISTS idx_notification_logs_dt_sent
  ON notification_logs(datetime(created_at), sent_count);
CREATE INDEX IF NOT EXISTS idx_notification_jobs_reservation
  ON notification_jobs(reservation_id, created_at DESC) WHERE reservation_id IS NOT NULL;

-- Reservation lifecycle, customer history, and unpaid fees.
CREATE INDEX IF NOT EXISTS idx_customer_time_locks_owner
  ON customer_time_locks(owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_reservations_line_identity
  ON reservations(line_identity_id, end_at) WHERE line_identity_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_reservations_confirmed_end
  ON reservations(end_at) WHERE status = 'confirmed';
CREATE INDEX IF NOT EXISTS idx_reservations_unpaid_fee
  ON reservations(cancellation_fee_unpaid_at, id) WHERE cancellation_fee_unpaid_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_jd
  ON audit_logs(julianday(created_at) DESC, id DESC);

-- Index the SET NULL foreign key as well as the reservation detail lookup.
CREATE INDEX IF NOT EXISTS idx_google_outbound_writes_sync_job
  ON google_calendar_outbound_writes(calendar_sync_job_id) WHERE calendar_sync_job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_calendar_sync_jobs_owner
  ON calendar_sync_jobs(owner_type, owner_id, created_at DESC);

-- Preserve the all-store list's descending ID tie-break for equal start times.
CREATE INDEX IF NOT EXISTS idx_external_blocks_status_time
  ON external_blocks(status, start_at DESC, id DESC, end_at);
CREATE INDEX IF NOT EXISTS idx_notification_jobs_status_updated
  ON notification_jobs(status, updated_at DESC);
