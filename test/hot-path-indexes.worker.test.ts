import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { processDueLineNotificationJobs } from "../src/line/notifications";

import { claimQueuePlans, claimQueueSeed, deadNotificationIndexColumns, hotPathMigrations, hotPathPlans, migrationStatements } from "./helpers/hot-path-indexes";

describe("D1 hot path index migration", () => {
  beforeAll(async () => {
    for (const name of Object.keys(hotPathMigrations).sort()) {
      const statements = migrationStatements(hotPathMigrations[name]);
      await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
    }
  });

  it.each(hotPathPlans)("$name uses its intended index", async ({ sql, bindings, indexes, sorts, forbids }) => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...bindings).all<{ detail: string }>();
    const plan = results.map(({ detail }) => detail).join("\n");
    for (const index of indexes) expect(plan).toContain(index);
    for (const forbidden of forbids ?? []) expect(plan).not.toContain(forbidden);
    if (!sorts) expect(plan).not.toContain("USE TEMP B-TREE");
  });

  it.each([
    { jobId: "worker-unlinked", recipient: null, httpStatus: 400, expectedStatus: "dead", reason: "line-recipient-missing" },
    { jobId: "worker-bad-request", recipient: "U00000000000000000000000000000001", httpStatus: 400, expectedStatus: "dead", reason: "line-http-400" },
    { jobId: "worker-provider-error", recipient: "U00000000000000000000000000000002", httpStatus: 503, expectedStatus: "retryable", reason: "line-http-503" }
  ])("persists $expectedStatus and frees the claim for $jobId", async ({ jobId, recipient, httpStatus, expectedStatus, reason }) => {
    const db = env.DB;
    const nowIso = "2026-08-01T00:00:00.000Z";
    const identityId = recipient ? `${jobId}-identity` : null;
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO stores (id, name, timezone) VALUES ('phase2b-store', 'Fixture', 'Asia/Tokyo')"),
      db.prepare("INSERT OR IGNORE INTO services (id, store_id, name, duration_minutes) VALUES ('phase2b-service', 'phase2b-store', 'Fixture', 60)"),
      db.prepare("INSERT OR IGNORE INTO store_resources (id, store_id, name) VALUES ('phase2b-resource', 'phase2b-store', 'Fixture')"),
      db.prepare("INSERT INTO customers (id, display_name) VALUES (?, 'Fixture')").bind(jobId),
      ...(recipient ? [
        db.prepare("INSERT INTO line_identities (id, customer_id, channel_id, line_user_id) VALUES (?, ?, 'fixture-channel', ?)")
          .bind(identityId, jobId, recipient)
      ] : []),
      db.prepare(`INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, line_identity_id,
        source, status, start_at, end_at, duration_minutes, idempotency_key)
        VALUES (?, 'phase2b-store', 'phase2b-service', ?, 'phase2b-resource', ?, 'admin', 'confirmed',
          '2026-08-02T00:00:00.000Z', '2026-08-02T01:00:00.000Z', 60, ?)`).bind(jobId, jobId, identityId, jobId),
      db.prepare(`INSERT INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id,
        reservation_id, status, available_at)
        VALUES (?, ?, 'reservation_confirmed', 'customer', ?, ?, 'queued', ?)`).bind(jobId, jobId, jobId, jobId, nowIso)
    ]);

    const cancel = vi.fn();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: httpStatus }));
    const result = await processDueLineNotificationJobs({
      db,
      env: { LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "fixture-token", ENVIRONMENT: "production" },
      fetcher,
      now: () => Date.parse(nowIso),
      jobIdsFilter: [jobId]
    });
    expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1 });
    expect(fetcher).toHaveBeenCalledTimes(recipient ? 1 : 0);
    expect(cancel).toHaveBeenCalledTimes(recipient ? 1 : 0);
    await expect(db.prepare("SELECT status, attempts, last_error, locked_until FROM notification_jobs WHERE id = ?")
      .bind(jobId).first()).resolves.toEqual({ status: expectedStatus, attempts: 1, last_error: reason, locked_until: null });
    await expect(db.prepare("SELECT status, sent_count FROM notification_logs WHERE notification_job_id = ?")
      .bind(jobId).first()).resolves.toEqual({ status: "failed", sent_count: 0 });
  });

  it("has the status and updated-at index for Q9", async () => {
    const { results } = await env.DB.prepare(deadNotificationIndexColumns).all<{ name: string }>();
    expect(results.map(({ name }) => name)).toEqual(["status", "updated_at"]);
  });

  it("Q10 and Q11 seek by availability on the full dispatcher SQL without optimizer statistics", async () => {
    await env.DB.batch(claimQueueSeed.map((sql) => env.DB.prepare(sql)));
    const plans = await claimQueuePlans();
    expect(plans.map(({ table }) => table)).toEqual(["notification_jobs", "notification_jobs", "calendar_sync_jobs"]);
    for (const { table, sql, bindings, branches } of plans) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...bindings).all<{ detail: string }>();
      const details = results.map(({ detail }) => String(detail));
      const rangeSeek = `SEARCH ${table} USING INDEX idx_${table}_status_available_dt (status=? AND <expr><?)`;
      expect(details.filter((detail) => detail.includes(rangeSeek))).toHaveLength(branches);
      expect(details.join("\n")).not.toContain(`SCAN ${table}`);
    }
  });
});
