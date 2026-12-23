import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Pairing also looks at the database's own clock, so the times here are relative to the real one.
const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();
const at = minutes(0), soon = minutes(10);
const key = "B".repeat(87), nul = "' || char(0) || '";
let db: SqliteD1Database;

const insertPerson = (id: string, role = "system_admin", values = { active: 1, machine: 0 }) => db.sqlite.prepare(`
  INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token) VALUES (?, ?, ?, ?, ?, ?)
`).run(id, `${id}@example.invalid`, id, role, values.active, values.machine);

/** SQL values by column; `insert` and `update` both take them, so that every rule is tried on both ways in. */
type Row = Record<string, string>;
const text = (value: string) => `'${value}'`;
const fresh = (id: string, person = "operator"): Row => ({
  id: text(id), admin_user_id: text(person), access_client_id: text(`${id}.access`), access_token_id: text(`${id}-token`), label: text("iPhone"),
  pair_code_hash: text(id.padEnd(64, "0")), pair_expires_at: text(soon), created_at: text(at), updated_at: text(at)
});
const insert = (row: Row, verb = "INSERT") => db.sqlite.exec(`${verb} INTO app_devices (${Object.keys(row).join()}) VALUES (${Object.values(row).join()})`);
const update = (id: string, set: string, verb = "UPDATE") => db.sqlite.exec(`${verb} app_devices SET ${set} WHERE id = '${id}'`);
const device = (id: string) => db.sqlite.prepare("SELECT * FROM app_devices WHERE id = ?").get(id);
const pair = (id: string, ownKey = key) => {
  update(id, `public_key = '${ownKey}'`);
  update(id, `paired_at = '${at}'`);
};

beforeEach(() => {
  db = createMigratedSqliteD1();
  insertPerson("operator");
  insert(fresh("a1"));
});
afterEach(() => db.sqlite.close());

describe("app_devices", () => {
  it.each([
    ["owner", "owner", { active: 1, machine: 0 }],
    ["a store login", "staff", { active: 1, machine: 0 }],
    ["a person who was turned off", "system_admin", { active: 0, machine: 0 }],
    ["a machine", "system_admin", { active: 1, machine: 1 }]
  ])("refuses a device for %s", (_name, role, values) => {
    insertPerson("other", role, values);
    expect(() => insert(fresh("b2", "other"))).toThrow("app_device_owner");
  });

  it.each<[string, string]>([
    ["access_client_id", "''"], ["access_client_id", `'${"c".repeat(129)}'`], ["access_client_id", `'a${nul}b'`],
    ["access_token_id", "''"], ["access_token_id", `'${"t".repeat(65)}'`], ["access_token_id", `'t${nul}t'`],
    ["label", "'  '"], ["label", `'x${" ".repeat(60)}'`], ["label", `'x${nul}y'`],
    ["pair_code_hash", `'${"0".repeat(63)}'`], ["pair_code_hash", `'${"G".repeat(64)}'`], ["pair_code_hash", `'${"0".repeat(64)}${nul}0'`],
    ["pair_expires_at", "'garbage'"], ["pair_expires_at", "'2027-01-07T09:00:00.000+09:00'"], ["pair_expires_at", "'2027-01-07T09:00:00Z'"],
    ["rowid", "-1"], ["pair_expires_at", "'-2027-01-07T09:00:00.000Z'"],
    ["pair_expires_at", "'2027-02-29T09:00:00.000Z'"], ["pair_expires_at", "'2027-01-07T09:00:00.000 Z'"], ["pair_expires_at", `'2027-01-07T09:00:00.000Z${nul}x'`],
    ["model", `'${"m".repeat(61)}'`], ["model", `'m${nul}${"x".repeat(99)}'`], ["app_version", `'${"1".repeat(61)}'`], ["app_version", `'1${nul}0'`]
  ])("refuses %s = %s", (column, value) => {
    expect(() => insert({ ...fresh("b2"), [column]: value })).toThrow("CHECK constraint failed");
  });

  it("refuses a deadline that would always be now", () => {
    expect(() => insert({ ...fresh("b2"), pair_expires_at: text("now") })).toThrow("non-deterministic");
  });

  it.each(["public_key", "paired_at", "stopped_at"])("starts without %s", (column) => {
    expect(() => insert({ ...fresh("b2"), [column]: text(column === "public_key" ? key : at) })).toThrow("app_device_forward_only");
  });

  it.each([
    `'${"B".repeat(86)}'`, `'${"B".repeat(86)}='`, `'${key}${nul}!'`
  ])("refuses the key %s", (value) => {
    expect(() => update("a1", `public_key = ${value}`)).toThrow("CHECK constraint failed");
  });

  it("pairs only after a key has arrived, and keeps both", () => {
    expect(() => update("a1", `paired_at = '${at}'`)).toThrow("app_device_forward_only");
    expect(() => update("a1", `public_key = '${key}', paired_at = '${at}'`)).toThrow("app_device_forward_only");
    pair("a1");
    expect(() => update("a1", `public_key = '${"C".repeat(87)}'`)).toThrow("app_device_forward_only");
    expect(() => update("a1", "public_key = NULL, paired_at = NULL")).toThrow("app_device_forward_only");
    expect(() => update("a1", `paired_at = '${minutes(1)}'`)).toThrow("app_device_forward_only");
  });

  it.each([
    ["after the deadline", soon, minutes(11), "app_device_forward_only"],
    ["with an older time written in after the deadline", minutes(-1), minutes(-2), "app_device_forward_only"],
    ["at a time that cannot be read", soon, "garbage", "app_device_forward_only"], ["at a word for the time", soon, "now", "non-deterministic"],
    ["at a time that is not a date", soon, "2026-02-29T00:00:00.000Z", "CHECK constraint failed"]
  ])("does not pair %s", (_name, expires, paired, error) => {
    insert({ ...fresh("b2"), pair_expires_at: text(expires) });
    update("b2", `public_key = '${key}'`);
    expect(() => update("b2", `paired_at = '${paired}'`)).toThrow(error);
  });

  it.each(["id", "admin_user_id", "access_client_id", "access_token_id", "pair_code_hash", "pair_expires_at", "created_at"])("never changes %s", (column) => {
    insertPerson("second");
    expect(() => update("a1", `${column} = ${fresh("b2", "second")[column] === fresh("a1")[column] ? text(minutes(20)) : fresh("b2", "second")[column]}`)).toThrow("app_device_forward_only");
  });

  it("gives a push address only to a paired device, with its environment", () => {
    const address = "push_token = 'ab', push_environment = 'sandbox'";
    expect(() => update("a1", address)).toThrow("CHECK constraint failed");
    pair("a1");
    for (const wrong of ["push_token = 'ab'", "push_token = 'AB', push_environment = 'sandbox'", `push_token = 'ab${nul}ZZ', push_environment = 'sandbox'`,
      "push_token = '', push_environment = 'sandbox'", `push_token = '${"a".repeat(201)}', push_environment = 'sandbox'`, "push_token = 'ab', push_environment = 'test'"]) {
      expect(() => update("a1", wrong)).toThrow("CHECK constraint failed");
    }
    update("a1", address);
    expect(() => update("a1", `stopped_at = '${at}'`)).toThrow("CHECK constraint failed");
    update("a1", `stopped_at = '${at}', push_token = NULL, push_environment = NULL`);
    expect(() => update("a1", address)).toThrow("CHECK constraint failed");
  });

  it("never restarts a stopped device", () => {
    update("a1", `public_key = '${key}'`);
    update("a1", `stopped_at = '${at}'`);
    for (const set of ["stopped_at = NULL", `stopped_at = '${soon}'`, `paired_at = '${at}'`]) expect(() => update("a1", set)).toThrow("app_device_forward_only");
    // Stopped while it was still waiting for its key.
    insert(fresh("b2"));
    update("b2", `stopped_at = '${at}'`);
    expect(() => update("b2", `public_key = '${"C".repeat(87)}'`)).toThrow("app_device_forward_only");
  });

  it("is not replaced through the hidden rowid", () => {
    update("a1", `stopped_at = '${at}'`);
    const { rowid } = db.sqlite.prepare("SELECT rowid FROM app_devices").get() as { rowid: number };
    expect(() => insert({ rowid: String(rowid), ...fresh("b2") }, "INSERT OR REPLACE")).toThrow("app_device_forward_only");
    insert(fresh("b2"));
    expect(() => update("b2", `rowid = ${rowid}`, "UPDATE OR REPLACE")).toThrow("app_device_forward_only");
    expect(device("a1")).toMatchObject({ stopped_at: at });
  });

  it.each(["id", "access_client_id", "access_token_id", "pair_code_hash"])("is not replaced through the same %s", (column) => {
    update("a1", `stopped_at = '${at}'`);
    expect(() => insert({ ...fresh("b2"), [column]: fresh("a1")[column] }, "INSERT OR REPLACE")).toThrow("app_device_forward_only");
    expect(device("a1")).toMatchObject({ stopped_at: at });
  });

  it("is not replaced by a device that hands in the same key", () => {
    pair("a1");
    update("a1", `stopped_at = '${at}'`);
    insert(fresh("b2"));
    expect(() => update("b2", `public_key = '${key}'`, "UPDATE OR REPLACE")).toThrow("app_device_forward_only");
    expect(device("a1")).toMatchObject({ stopped_at: at });
  });

  it.each([
    ["turned off", "active = 0", "active = 1"],
    ["given another role", "role = 'owner'", "role = 'system_admin'"],
    ["made a machine", "is_service_token = 1", "is_service_token = 0"]
  ])("stops every device of a person who is %s, for good", (_name, change, back) => {
    insertPerson("second");
    insert(fresh("b2", "second"));
    insert(fresh("a3"));
    pair("a1");
    update("a1", "push_token = 'ab', push_environment = 'sandbox'");
    update("a3", `stopped_at = '${at}'`);
    db.sqlite.exec(`UPDATE admin_users SET ${change} WHERE id = 'operator'`);
    db.sqlite.exec(`UPDATE admin_users SET ${back} WHERE id = 'operator'`);
    expect(device("a1")).toMatchObject({ stopped_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/), push_token: null, push_environment: null });
    expect(device("a3")).toMatchObject({ stopped_at: at });
    expect(device("b2")).toMatchObject({ stopped_at: null });
  });

  it("leaves devices alone when a person only signs in again", () => {
    db.sqlite.exec(`UPDATE admin_users SET last_seen_at = '${at}', active = 1, role = 'system_admin' WHERE id = 'operator'`);
    expect(device("a1")).toMatchObject({ stopped_at: null, updated_at: at });
  });
});
