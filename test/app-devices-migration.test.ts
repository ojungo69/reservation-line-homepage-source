import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const at = "2027-01-07T00:00:00.000Z";
const key = "B".repeat(87);
let db: SqliteD1Database;

const insertPerson = (id: string, role = "system_admin", values = { active: 1, machine: 0 }) => db.sqlite.prepare(`
  INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token) VALUES (?, ?, ?, ?, ?, ?)
`).run(id, `${id}@example.invalid`, id, role, values.active, values.machine);

const insertDevice = (id: string, person: string) => db.sqlite.prepare(`
  INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'iPhone', ?, ?, ?, ?)
`).run(id, person, `${id}.access`, `${id}-token`, id.padEnd(64, "0"), at, at, at);

const update = (id: string, set: string) => db.sqlite.prepare(`UPDATE app_devices SET ${set} WHERE id = ?`).run(id);
const device = (id: string) => db.sqlite.prepare("SELECT * FROM app_devices WHERE id = ?").get(id);

beforeEach(() => {
  db = createMigratedSqliteD1();
  insertPerson("operator");
  insertDevice("a1", "operator");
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
    expect(() => insertDevice("b2", "other")).toThrow("app_device_owner");
  });

  it("does not pair without a key, and keeps the key once it is there", () => {
    expect(() => update("a1", `paired_at = '${at}'`)).toThrow("app_device_forward_only");
    expect(() => update("a1", `public_key = '${key}', paired_at = '${at}'`)).toThrow("app_device_forward_only");
    update("a1", `public_key = '${key}'`);
    expect(() => update("a1", "paired_at = '2027-01-07T00:00:00.001Z'")).toThrow("app_device_forward_only");
    expect(() => update("a1", "pair_expires_at = '2028-01-01T00:00:00.000Z'")).toThrow("app_device_forward_only");
    update("a1", `paired_at = '${at}', last_seen_at = '${at}'`);
    expect(() => update("a1", `public_key = '${"C".repeat(87)}'`)).toThrow("app_device_forward_only");
    expect(() => update("a1", "public_key = NULL, paired_at = NULL")).toThrow("app_device_forward_only");
    insertPerson("second");
    expect(() => update("a1", "admin_user_id = 'second'")).toThrow("app_device_forward_only");
  });

  it("never restarts a stopped device or gives it a push address", () => {
    update("a1", `public_key = '${key}'`);
    update("a1", `stopped_at = '${at}'`);
    expect(() => update("a1", "stopped_at = NULL")).toThrow("app_device_forward_only");
    expect(() => update("a1", `paired_at = '${at}'`)).toThrow("app_device_forward_only");
    expect(() => update("a1", "push_token = 'ab', push_environment = 'production'")).toThrow("app_device_forward_only");
  });

  it.each([
    ["turned off", "active = 0", "active = 1"],
    ["given another role", "role = 'owner'", "role = 'system_admin'"],
    ["made a machine", "is_service_token = 1", "is_service_token = 0"]
  ])("stops every device of a person who is %s, for good", (_name, change, back) => {
    insertPerson("second");
    insertDevice("b2", "second");
    insertDevice("a3", "operator");
    update("a1", `public_key = '${key}'`);
    update("a1", `paired_at = '${at}', push_token = 'ab', push_environment = 'sandbox'`);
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
