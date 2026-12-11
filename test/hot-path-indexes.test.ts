import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claimQueueSeed, hotPathMigrations, hotPathPlans, migrationStatements } from "./helpers/hot-path-indexes";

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

  it("keeps the claim queues on their expression indexes after ANALYZE", () => {
    for (const sql of claimQueueSeed) db.exec(sql);
    db.exec("ANALYZE");
    for (const { sql, bindings, indexes } of hotPathPlans.filter(({ name }) => /^Q1[01] /.test(name))) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings).map(({ detail }) => detail).join("\n");
      for (const index of indexes) expect(plan).toContain(index);
      expect(plan).not.toMatch(/SCAN (notification|calendar_sync)_jobs/);
    }
  });
});
