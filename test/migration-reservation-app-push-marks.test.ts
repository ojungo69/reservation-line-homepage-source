import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const migration = "0072_reservation_app_push_marks.sql";
const directory = join(process.cwd(), "migrations");
let sqlite: DatabaseSync;

const run = (file: string) => sqlite.exec(readFileSync(join(directory, file), "utf8"));
const rows = () => sqlite.prepare("SELECT * FROM reservations ORDER BY id").all();
/** Names no column of this migration, like the Worker that is still running while it is applied. */
const ask = (id: string) => {
  sqlite.prepare("INSERT INTO customers (id, display_name) VALUES (?1, ?1)").run(id);
  sqlite.prepare(`
    INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes, pending_expires_at)
    VALUES (?1, ?1, 'kyoto', 'service_kyoto_default_60', ?1, 'resource_kyoto_calendar', 'web_line', 'pending_approval',
      '2027-01-12T05:00:00.000Z', '2027-01-12T06:00:00.000Z', 60, '2027-01-11T05:00:00.000Z')
  `).run(id);
};

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql") && name < migration).sort()) run(file);
  sqlite.exec(readFileSync(join(process.cwd(), "seeds/dev.sql"), "utf8"));
  ask("before");
});
afterEach(() => sqlite.close());

describe("0072 marks for the notices of the operators' app", () => {
  it("adds two empty columns to reservations and changes nothing else", () => {
    const others = () => sqlite.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name <> 'reservations' ORDER BY type, name").all();
    const columns = () => sqlite.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('reservations')").all();
    const before = { rows: rows(), others: others(), columns: columns() };
    run(migration);
    expect(rows()).toEqual(before.rows.map((row) => ({ ...row, app_request_pushed_at: null, app_expiring_pushed_at: null })));
    expect(others()).toEqual(before.others);
    expect(columns()).toEqual([...before.columns, ...["app_request_pushed_at", "app_expiring_pushed_at"].map((name) => (
      { name, type: "TEXT", notnull: 0, dflt_value: null, pk: 0 }
    ))]);
  });

  it("still takes a request from a Worker that does not know the columns", () => {
    run(migration);
    ask("after");
    expect(rows()).toEqual([
      expect.objectContaining({ id: "after", app_request_pushed_at: null, app_expiring_pushed_at: null }),
      expect.objectContaining({ id: "before" })
    ]);
  });

  it("keeps the first mark, and leaves the version and every other column as they were", () => {
    run(migration);
    const [before] = rows();
    const mark = (column: string, at: string) =>
      sqlite.prepare(`UPDATE reservations SET ${column} = ? WHERE id = 'before' AND ${column} IS NULL`).run(at).changes;
    expect([mark("app_request_pushed_at", "2027-01-10T05:00:01.000Z"), mark("app_request_pushed_at", "2027-01-10T05:00:02.000Z")]).toEqual([1, 0]);
    expect(mark("app_expiring_pushed_at", "2027-01-11T04:00:00.000Z")).toBe(1);
    expect(rows()).toEqual([{ ...before, app_request_pushed_at: "2027-01-10T05:00:01.000Z", app_expiring_pushed_at: "2027-01-11T04:00:00.000Z" }]);
  });
});
