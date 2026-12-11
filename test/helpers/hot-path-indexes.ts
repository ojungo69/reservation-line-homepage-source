// The test runner transforms this glob into the raw SQL modules.
declare global {
  interface ImportMeta {
    glob<T>(pattern: string, options: { eager: true; query: "?raw"; import: "default" }): Record<string, T>;
  }
}
// Migrations use one top-level statement per block. Keep a trigger body
// together, since D1 batches accept one complete statement per entry.
export const hotPathMigrations = import.meta.glob<string>("../../migrations/*.sql", {
  eager: true, query: "?raw", import: "default"
});

export const migrationStatements = (sql: string): string[] => {
  const statements: string[] = [];
  let statement = "";
  for (const line of sql.split("\n")) {
    if (line.trimStart().startsWith("--") || !line.trim()) continue;
    statement += `${line}\n`;
    const trigger = /^CREATE TRIGGER\b/i.test(statement.trimStart());
    if (trigger ? line === "END;" : line.trimEnd().endsWith(";")) {
      statements.push(statement.trim());
      statement = "";
    }
  }
  if (statement.trim()) throw new Error("Incomplete D1 fixture migration");
  return statements;
};

const date = "2026-08-01T00:00:00.000Z";
export const hotPathPlans = [
  {
    name: "Q1 monthly LINE send quota",
    sql: "SELECT COALESCE(SUM(sent_count), 0) FROM notification_logs WHERE datetime(created_at) >= datetime(?)",
    bindings: [date],
    indexes: ["idx_notification_logs_dt_sent"]
  },
  {
    name: "Q2 reservation notification history",
    sql: "SELECT id, template_key FROM notification_jobs WHERE reservation_id = ? ORDER BY created_at DESC LIMIT 20",
    bindings: ["reservation"],
    indexes: ["idx_notification_jobs_reservation"]
  },
  {
    name: "Q3 reservation customer-lock deletion",
    sql: "DELETE FROM customer_time_locks WHERE owner_type = 'reservation' AND owner_id = ?",
    bindings: ["reservation"],
    indexes: ["idx_customer_time_locks_owner"]
  },
  {
    name: "Q4 upcoming reservations by LINE identity or admin-booked customer",
    sql: `SELECT r.id, r.start_at FROM reservations r
      JOIN stores ON stores.id = r.store_id
      JOIN store_resources ON store_resources.id = r.resource_id
      JOIN services ON services.id = r.service_id
      WHERE (r.line_identity_id = ? OR (r.line_identity_id IS NULL
        AND r.source IN ('phone_admin', 'admin')
        AND r.customer_id = (SELECT customer_id FROM line_identities WHERE id = ?)))
      AND r.status IN ('pending_approval', 'confirmed')
      AND (r.status != 'pending_approval' OR r.pending_expires_at IS NULL OR julianday(r.pending_expires_at) > julianday(?))
      AND r.end_at > ?
      ORDER BY r.start_at ASC LIMIT ?`,
    bindings: ["identity", "identity", date, date, 30],
    indexes: ["idx_reservations_line_identity", "idx_reservations_customer_time"],
    sorts: true
  },
  {
    name: "Q5 confirmed reservation sweep",
    sql: "SELECT id, customer_id FROM reservations WHERE status = 'confirmed' AND end_at <= ? ORDER BY end_at ASC LIMIT ?",
    bindings: [date, 100],
    indexes: ["idx_reservations_confirmed_end"]
  },
  {
    name: "Q6 Activity history",
    sql: "SELECT id, action FROM audit_logs ORDER BY julianday(created_at) DESC, id DESC LIMIT ?",
    bindings: [200],
    indexes: ["idx_audit_logs_created_jd"]
  },
  {
    name: "Q7 calendar sync job retention and child lookup",
    sql: "DELETE FROM calendar_sync_jobs WHERE id = ?",
    bindings: ["job"],
    indexes: ["idx_google_outbound_writes_sync_job"]
  },
  {
    name: "Q7 reservation calendar sync job history",
    sql: "SELECT id, google_action FROM calendar_sync_jobs WHERE owner_type = 'reservation' AND owner_id = ? ORDER BY created_at DESC LIMIT 20",
    bindings: ["reservation"],
    indexes: ["idx_calendar_sync_jobs_owner"]
  },
  {
    name: "Q8 unpaid cancellation fees",
    sql: `SELECT reservations.id, customers.display_name FROM reservations
      JOIN customers ON customers.id = reservations.customer_id
      JOIN stores ON stores.id = reservations.store_id
      JOIN services ON services.id = reservations.service_id
      WHERE reservations.cancellation_fee_unpaid_at IS NOT NULL
      ORDER BY reservations.cancellation_fee_unpaid_at ASC, reservations.id ASC LIMIT ?`,
    bindings: [101],
    indexes: ["idx_reservations_unpaid_fee"]
  },
  {
    name: "Q9 all-store external blocks with a status and date filter",
    sql: `SELECT external_blocks.id, stores.name FROM external_blocks
      JOIN stores ON stores.id = external_blocks.store_id
      JOIN store_resources ON store_resources.id = external_blocks.resource_id
      WHERE external_blocks.start_at < ? AND external_blocks.end_at > ? AND external_blocks.status = ?
      ORDER BY external_blocks.start_at DESC, external_blocks.id DESC LIMIT 201`,
    bindings: ["2026-09-01T00:00:00.000Z", date, "active"],
    indexes: ["idx_external_blocks_status_time"]
  },
  {
    // datetime(updated_at) cannot use a range seek, so only the status prefix narrows the scan.
    name: "Q9 recent dead notification jobs",
    sql: `SELECT COUNT(*) FROM notification_jobs WHERE status = 'dead' AND datetime(updated_at) >= datetime(?)
      AND NOT EXISTS (SELECT 1 FROM audit_logs WHERE target_type = 'notification_jobs'
        AND target_id = notification_jobs.id AND action = 'admin_sync_job_acknowledged')`,
    bindings: [date],
    // Every status-led index of notification_jobs gives the same prefix seek here, and the planner
    // picks among them (since 0068 it takes the claim-queue index), so pin the family, not one name.
    indexes: ["idx_notification_jobs_status_", "(status=?)"],
    forbids: ["SCAN notification_jobs"]
  },
  // The expression index matches datetime(available_at) exactly, so the claim queue keeps a range seek.
  {
    name: "Q10 LINE notification claim queue",
    sql: `SELECT id FROM notification_jobs WHERE recipient_type IN ('customer', 'owner')
      AND ((status IN ('queued', 'retryable') AND datetime(available_at) <= datetime(?))
        OR (status = 'processing' AND locked_until < ? AND attempts < ?))`,
    bindings: [date, date, 5],
    indexes: ["idx_notification_jobs_status_available_dt", "<expr><?"],
    forbids: ["SCAN notification_jobs"]
  },
  {
    name: "Q11 calendar sync claim queue",
    sql: `SELECT id FROM calendar_sync_jobs
      WHERE ((status IN ('queued', 'retryable') AND datetime(available_at) <= datetime(?))
        OR (status = 'processing' AND locked_until < ? AND attempts < ?))`,
    bindings: [date, date, 5],
    indexes: ["idx_calendar_sync_jobs_status_available_dt", "<expr><?"],
    forbids: ["SCAN calendar_sync_jobs"]
  }
];


// Mostly finished rows, so ANALYZE sees a skewed status column like the real queues.
const seedQueue = (table: string, columns: string, values: string) => `
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
  INSERT INTO ${table} (id, dedupe_key, ${columns}, status, available_at)
  SELECT '${table}-' || i, '${table}-' || i, ${values},
    CASE WHEN i <= 250 THEN 'succeeded' WHEN i <= 270 THEN 'dead' WHEN i <= 285 THEN 'queued'
      WHEN i <= 295 THEN 'retryable' ELSE 'processing' END,
    '2026-07-' || printf('%02d', 1 + i % 28) || 'T00:00:00.000Z'
  FROM n`;
export const claimQueueSeed = [
  seedQueue("notification_jobs", "template_key, recipient_type, recipient_id", "'t', 'customer', 'r'"),
  seedQueue("calendar_sync_jobs", "owner_type, owner_id, google_action", "'reservation', 'o' || i, 'insert'")
];
