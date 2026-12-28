import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const migration = "0074_reservation_line_service_token.sql";
const directory = join(process.cwd(), "migrations");
let sqlite: DatabaseSync;

const run = (file: string) => sqlite.exec(readFileSync(join(directory, file), "utf8"));
const rows = () => sqlite.prepare("SELECT * FROM reservations ORDER BY id").all();
/** Does not name the new column, like the Worker that is still running while it is applied. */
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

describe("0074 key for LINE's free notices", () => {
  it("adds one empty column to reservations and changes nothing else", () => {
    const others = () => sqlite.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name <> 'reservations' ORDER BY type, name").all();
    const columns = () => sqlite.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('reservations')").all();
    const before = { rows: rows(), others: others(), columns: columns() };
    run(migration);
    expect(rows()).toEqual(before.rows.map((row) => ({ ...row, line_service_token: null })));
    expect(others()).toEqual(before.others);
    expect(columns()).toEqual([...before.columns, { name: "line_service_token", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 }]);
  });

  it("still takes a request from a Worker that does not know the column", () => {
    run(migration);
    ask("after");
    expect(rows()).toEqual([
      expect.objectContaining({ id: "after", line_service_token: null }),
      expect.objectContaining({ id: "before" })
    ]);
  });

  it("takes a key without touching the version or any other column", () => {
    run(migration);
    const [before] = rows();
    sqlite.prepare("UPDATE reservations SET line_service_token = 'mini:key' WHERE id = 'before'").run();
    expect(rows()).toEqual([{ ...before, line_service_token: "mini:key" }]);
  });
});
