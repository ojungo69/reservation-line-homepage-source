import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { runRetentionSweepPhase1 } from "../src/retention-sweep";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/015-notification-retention. D1 reports meta.changes as a total_changes() delta,
// which includes the notification_logs removed by ON DELETE CASCADE, so the sweep must
// count the deleted notification jobs some other way. The node:sqlite shim cannot show
// this: its run().changes leaves cascades out.
describe("notification retention on D1", () => {
  beforeAll(async () => {
    for (const name of Object.keys(hotPathMigrations).sort()) {
      const statements = migrationStatements(hotPathMigrations[name]);
      await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
    }
  });

  it("counts the deleted jobs, not the logs that cascade with them", async () => {
    const old = "2026-01-01T00:00:00.000Z";
    const statements: D1PreparedStatement[] = [];
    for (const job of ["job-1", "job-2", "job-3"]) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO notification_jobs
             (id, dedupe_key, template_key, recipient_type, recipient_id, status, created_at, updated_at)
           VALUES (?, ?, 'reservation_confirmed', 'customer', 'rcpt-d1', 'succeeded', ?, ?)`
        ).bind(job, `dedupe-${job}`, old, old)
      );
      for (const attempt of [1, 2]) {
        statements.push(
          env.DB.prepare(
            `INSERT INTO notification_logs
               (id, notification_job_id, template_key, recipient_type, recipient_id, attempt, status, sent_count, created_at)
             VALUES (?, ?, 'reservation_confirmed', 'customer', 'rcpt-d1', ?, 'succeeded', 1, ?)`
          ).bind(`${job}-log-${attempt}`, job, attempt, old)
        );
      }
    }
    await env.DB.batch(statements);

    const result = await runRetentionSweepPhase1({
      db: env.DB,
      now: () => Date.UTC(2026, 5, 7, 12),
      notificationRetention: true
    });
    if (result.skipped) throw new Error("unexpected skip");

    expect(result.deleted.notification_jobs).toBe(3);
    const remaining = await env.DB.prepare("SELECT COUNT(*) AS n FROM notification_logs").first<{ n: number }>();
    expect(remaining?.n).toBe(0);
  });
});
