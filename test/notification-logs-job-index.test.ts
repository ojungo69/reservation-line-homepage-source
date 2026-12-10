import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/015-notification-retention: deleting a notification job cascades to its
// notification_logs, which SQLite finds by notification_job_id. Without this index
// each deleted job scans the whole log table.
const MIGRATION = "0065_notification_logs_job_index.sql";

describe("0065 notification_logs job index migration", () => {
  let db: DatabaseSync;
  let migration = "";

  beforeAll(() => {
    db = new DatabaseSync(":memory:");
    const migrations = Object.entries(hotPathMigrations).sort(([a], [b]) => a.localeCompare(b));
    const found = migrations.find(([name]) => name.endsWith(MIGRATION));
    if (!found) throw new Error(`Missing migration ${MIGRATION}`);
    migration = found[1];
    for (const [, sql] of migrations) {
      for (const statement of migrationStatements(sql)) db.exec(statement);
    }
  });

  afterAll(() => db?.close());

  it("only adds the index, so the deployed Worker keeps working", () => {
    expect(migrationStatements(migration)).toEqual([
      "CREATE INDEX IF NOT EXISTS idx_notification_logs_job ON notification_logs(notification_job_id);"
    ]);
  });

  it("indexes notification_logs(notification_job_id) and can be applied twice", () => {
    db.exec(migration);
    const columns = db.prepare("SELECT name FROM pragma_index_info('idx_notification_logs_job')").all()
      .map(({ name }) => name);
    expect(columns).toEqual(["notification_job_id"]);
  });

  it("is used to find a job's logs, the lookup the cascade delete makes", () => {
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM notification_logs WHERE notification_job_id = ?")
      .all("job").map(({ detail }) => detail).join("\n");
    expect(plan).toContain("idx_notification_logs_job");
  });
});
