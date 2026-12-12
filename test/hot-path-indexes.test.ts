import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claimQueuePlans, claimQueueSeed, deadNotificationIndexColumns, hotPathMigrations, hotPathPlans, migrationStatements } from "./helpers/hot-path-indexes";

describe("hot-path migration on a seeded SQLite database", () => {
  let db: DatabaseSync;
  beforeAll(() => {
    db = new DatabaseSync(":memory:");
    const migrations = Object.entries(hotPathMigrations).sort(([a], [b]) => a.localeCompare(b));
    const hotPath = migrations.findIndex(([name]) => name.endsWith("0063_hot_path_indexes.sql"));
    if (hotPath === -1) throw new Error("Missing hot-path migration");
    for (const [, migration] of migrations.slice(0, hotPath)) {
      for (const statement of migrationStatements(migration)) db.exec(statement);
    }
    db.exec(readFileSync("seeds/dev.sql", "utf8"));
    const [, migration] = migrations[hotPath];
    const indexes = migrationStatements(migration);
    expect(indexes).toHaveLength(11);
    for (const statement of indexes) expect(statement).toMatch(/^CREATE INDEX IF NOT EXISTS\b/i);
    db.exec(migration);
    db.exec(migration);
    for (const [, later] of migrations.slice(hotPath + 1)) db.exec(later);
  });

  afterAll(() => db?.close());

  it.each(hotPathPlans)("$name uses its intended index", ({ sql, bindings, indexes, sorts, forbids }) => {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings)
      .map(({ detail }) => detail).join("\n");
    for (const index of indexes) expect(plan).toContain(index);
    for (const forbidden of forbids ?? []) expect(plan).not.toContain(forbidden);
    if (!sorts) expect(plan).not.toContain("USE TEMP B-TREE");
  });

  it("has the status and updated-at index for Q9", () => {
    expect(db.prepare(deadNotificationIndexColumns).all().map(({ name }) => name)).toEqual(["status", "updated_at"]);
  });

  it("Q10 and Q11 seek by availability on the full dispatcher SQL without optimizer statistics", async () => {
    for (const sql of claimQueueSeed) db.exec(sql);
    const plans = await claimQueuePlans();
    expect(plans.map(({ table }) => table)).toEqual(["notification_jobs", "notification_jobs", "calendar_sync_jobs"]);
    for (const { table, sql, bindings, branches } of plans) {
      const results = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings);
      const details = results.map(({ detail }) => String(detail));
      const rangeSeek = `SEARCH ${table} USING INDEX idx_${table}_status_available_dt (status=? AND <expr><?)`;
      expect(details.filter((detail) => detail.includes(rangeSeek))).toHaveLength(branches);
      expect(details.join("\n")).not.toContain(`SCAN ${table}`);
    }
  });
});
