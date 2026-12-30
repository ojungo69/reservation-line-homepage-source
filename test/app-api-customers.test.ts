import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hashRateLimitKey } from "../src/auth/reservation-gate";
import { accessToken, createAppFixture, createDeviceKey, watchDatabase } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const off = vi.hoisted(() => new Set<string>());
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (...[env, group]: Parameters<typeof real.isAppApiEnabled>) => !off.has(group) && real.isAppApiEnabled(env, group) };
});

const NOW = "2027-01-07T03:00:00.000Z";
let db: SqliteD1Database;
let phone: ReturnType<typeof createAppFixture>;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(NOW), toFake: ["Date"] });
  db = createMigratedSqliteD1();
  phone = createAppFixture(db);
});
afterEach(() => {
  off.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.sqlite.close();
});

const register = (body: Record<string, unknown> = {}) => phone.send("POST", "/customers", { key: randomUUID(), name: "新規", ...body });
const ask = async (key: string) => (await phone.send("GET", `/sent/register/${key}`)).json;
const count = (table: string) => db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n;
const totals = () => ["customers", "audit_logs", "idempotency_keys", "reservations", "notification_jobs", "calendar_sync_jobs", "line_identities"].map(count);

const openTime = () => {
  createShop(db);
  const { store_id: storeId } = db.sqlite.prepare("SELECT store_id FROM services WHERE id = 'menu-60'").get()!;
  return { storeId, menuIds: ["menu-60"], start: jst("2027-01-08", "10:00") };
};

const secondDevice = () => {
  const device = createDeviceKey();
  phone.addDevice("device-2", { paired: true, publicKey: device.publicKey });
  return { access: accessToken("device-2.access"), proof: { key: device.privateKey } };
};

const beforeBatch = (interrupt: () => void | Promise<void>) => {
  const batch = db.batch.bind(db);
  vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
    await interrupt();
    return batch(statements);
  });
};

it("registers a name alone, then uses the customer in a separate booking", async () => {
  const time = openTime();
  const key = randomUUID(), { status, json, headers } = await register({ key, name: "　新規 " });
  expect([status, json, headers.get("Cache-Control")]).toEqual([200, { ok: true, customerId: expect.any(String) }, "no-store"]);
  const { customerId } = json;
  expect(await ask(key)).toEqual({ ...json, done: true });
  expect(await phone.send("GET", `/customers/${customerId}`)).toMatchObject({
    status: 200, json: { customer: { id: customerId, name: "新規", kana: null, phoneTail: null }, phone: null, tell: "none", next: [], past: [] }
  });
  expect(totals()).toEqual([3, 1, 1, 0, 0, 0, 0]);
  const booking = { ...time, key: randomUUID(), customerId };
  expect(await phone.send("POST", "/bookings", booking)).toMatchObject({ status: 200, json: { booking: { customer: { id: customerId } }, tell: "none" } });
  expect(await ask(booking.key)).toEqual({ ok: true, done: false });
});

it("keeps the new customer when another device takes the time first", async () => {
  const time = openTime();
  const { id } = db.sqlite.prepare("SELECT id FROM customers LIMIT 1").get()!;
  const { customerId } = (await register()).json;
  expect((await phone.send("POST", "/bookings", { ...time, key: randomUUID(), customerId: id }, secondDevice())).status).toBe(200);
  expect(await phone.send("POST", "/bookings", { ...time, key: randomUUID(), customerId })).toMatchObject({ status: 409, json: { error: "taken" } });
  expect([count("customers"), count("reservations")]).toEqual([3, 1]);
  expect((await phone.send("GET", `/customers/${customerId}`)).json.next).toEqual([]);
});

it("accepts 120 characters after trimming, and blank optional fields", async () => {
  const name = "名".repeat(120), kana = "カ".repeat(120);
  expect((await register({ name: ` ${name} `, kana: ` ${kana} `, phone: " " })).status).toBe(200);
  expect((await register({ kana: "　", phone: "" })).status).toBe(200);
  expect(db.sqlite.prepare("SELECT display_name, display_name_kana, phone_normalized FROM customers ORDER BY rowid").all()).toEqual([
    { display_name: name, display_name_kana: kana, phone_normalized: null }, { display_name: "新規", display_name_kana: null, phone_normalized: null }
  ]);
});

it("refuses malformed or extra fields before the rate limit or a replay", async () => {
  const key = randomUUID();
  await register({ key });
  for (const bad of [
    { key: [key] }, { key: "x" }, { key: "A" + key.slice(1) }, { name: "　" }, { name: null }, { name: "名".repeat(121) },
    { kana: 0 }, { kana: "カ".repeat(121) }, { phone: null }, { phone: "abc" }, { phone: "0000000000" },
    { seen: null }, { seen: "id" }, { seen: [12] }, { seen: [" "] }, { seen: ["x".repeat(65)] }, { seen: Array(21).fill("id") },
    { role: "owner" }, { storeId: "other" }, { lineIdentityId: "other" }, { memo: "text" }, { deviceId: "other" }, { tell: true }
  ]) {
    const { status, json } = await register({ key, ...bad });
    expect([status, json], JSON.stringify(bad)).toEqual([400, { ok: false, error: "invalid" }]);
  }
  expect(count("rate_limit_events")).toBe(1);
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it("requires a signed request without a query and limits its size and frequency", async () => {
  const body = { key: randomUUID(), name: "新規" };
  const post = (options: Parameters<typeof phone.send>[3]) => phone.send("POST", "/customers", body, options);
  expect(await post({ proof: null })).toMatchObject({ status: 401, json: { error: "device" } });
  expect(await post({ access: null })).toMatchObject({ status: 401, json: { error: "device" } });
  expect(await post({ proof: { iat: 1 } })).toMatchObject({ status: 401, json: { error: "clock" } });
  expect(await post({ rawPath: "/customers?q=x" })).toMatchObject({ status: 404, json: { error: "off" } });
  expect(await register({ name: "x".repeat(65536) })).toMatchObject({ status: 413, json: { error: "invalid" } });
  const hash = await hashRateLimitKey("admin_mutation", "operator");
  const insert = db.sqlite.prepare("INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at) VALUES (?, 'admin_mutation', ?, ?)");
  for (let i = 0; i < 300; i++) insert.run(String(i), hash, NOW);
  expect(await register()).toMatchObject({ status: 429, json: { ok: false, error: "wait" } });
  expect(totals()).toEqual([0, 0, 0, 0, 0, 0, 0]);
});

it("shows all exact matches, including blocked customers, and needs every new match to be seen", async () => {
  db.sqlite.exec(`INSERT INTO customers (id, display_name, display_name_kana, phone_normalized) VALUES
    ('a', '新　 規', 'カナ', NULL), ('b', '別', NULL, '09000000001'), ('c', '新規分', '新規', '09000000002'),
    ('d', '新規', NULL, NULL), ('e', '新規', NULL, NULL);
    UPDATE customers SET block_status = 'blocked' WHERE id = 'a';
    UPDATE customers SET merged_into_id = 'a' WHERE id = 'd';
    UPDATE customers SET archived_at = '2026-01-01' WHERE id = 'e'`);
  const body = { name: "新 規", phone: "+81 90-0000-0001" }, key = randomUUID();
  const matches = [{ id: "b", name: "別", kana: null, phoneTail: "0001" }, { id: "a", name: "新　 規", kana: "カナ", phoneTail: null }];
  const batch = vi.spyOn(db, "batch"), first = await register({ ...body, key });
  expect([first.status, first.json]).toEqual([409, { ok: false, error: "similar", matches, more: false }]);
  expect(batch).not.toHaveBeenCalled();
  expect(await ask(key)).toEqual({ ok: true, done: false });
  db.sqlite.exec("INSERT INTO customers (id, display_name) VALUES ('f', '新規')");
  expect((await register({ ...body, seen: ["a", "b"] })).json).toEqual({ ...first.json, matches: [...matches, { id: "f", name: "新規", kana: null, phoneTail: null }] });
  expect(totals()).toEqual([6, 0, 0, 0, 0, 0, 0]);
  expect((await register({ ...body, seen: ["a", "b", "f"] })).status).toBe(200);
  expect(totals()).toEqual([7, 1, 1, 0, 0, 0, 0]);
});

it("shows a phone match first even when more than 20 names match", async () => {
  const insert = db.sqlite.prepare("INSERT INTO customers (id, display_name, phone_normalized) VALUES (?, ?, ?)");
  for (let i = 0; i < 21; i++) insert.run(String(i), "新規", i === 0 ? null : "09000000002");
  insert.run("z", "別", "09000000001");
  const { status, json } = await register({ phone: "09000000001" });
  const matches = json.matches as { id: string }[];
  expect([status, json.error, json.more, matches.length]).toEqual([409, "similar", true, 20]);
  expect(matches.slice(0, 2)).toMatchObject([{ id: "z" }, { id: "0" }]);
});

it("permits 20 acknowledged matches, never 21", async () => {
  const seen = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, "0"));
  for (const id of seen) db.sqlite.prepare("INSERT INTO customers (id, display_name) VALUES (?, '新規')").run(id);
  expect((await register()).json.more).toBe(false);
  expect((await register({ seen })).status).toBe(200);
  const { status, json } = await register({ seen });
  expect([status, json.error, json.more, json.matches]).toEqual([409, "similar", true, expect.any(Array)]);
  expect(json.matches).toHaveLength(20);
  expect(totals()).toEqual([21, 1, 1, 0, 0, 0, 0]);
});

it("records only one customer and one audit under the authenticated operator and device, on the request clock", async () => {
  phone.bindings.DB = watchDatabase(db, () => { vi.setSystemTime(Date.parse(NOW) + 1000); });
  const key = randomUUID(), body = { key, kana: "ヒミツ", phone: "+81 90-0000-0001" };
  const { customerId } = (await register(body)).json;
  expect(db.sqlite.prepare("SELECT phone_normalized, created_at, updated_at FROM customers").get()).toEqual({
    phone_normalized: "09000000001", created_at: "2027-01-07 03:00:00", updated_at: NOW
  });
  expect(db.sqlite.prepare("SELECT idempotency_key, target_id, target_type, created_at, updated_at, expires_at FROM idempotency_keys").get()).toEqual({
    idempotency_key: `app:register:${key}`, target_id: customerId, target_type: "customer", created_at: NOW, updated_at: NOW, expires_at: "2027-01-08T03:00:00.000Z"
  });
  const audit = db.sqlite.prepare("SELECT * FROM audit_logs").get()!;
  expect(audit).toMatchObject({ actor_id: "operator", action: "customer.create_manual", target_type: "customer", target_id: customerId, created_at: NOW });
  expect(JSON.parse(String(audit.metadata_json))).toEqual({ customer_id: customerId, has_phone: true, admin_role: "system_admin", created_store_id: null, deviceId: "device-1" });
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it("answers both sends of one number and a correction", async () => {
  const key = randomUUID(), body = { key, name: "新規" };
  const [first, second] = await Promise.all([register(body), register(body)]);
  expect([first.status, second.status, second.json]).toEqual([200, 200, first.json]);
  expect(await ask(key)).toEqual({ ...first.json, done: true });
  expect((await register(body)).json).toEqual(first.json);
  expect((await register({ key, name: "訂正", phone: "09000000001" })).json).toEqual(first.json);
  expect(db.sqlite.prepare("SELECT display_name, phone_normalized FROM customers").all()).toEqual([{ display_name: "新規", phone_normalized: null }]);
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it("does not mistake its own concurrent success for an unseen match", async () => {
  const key = randomUUID(), prepare = db.prepare.bind(db);
  let checking = false, lost = 0;
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
    if (sql.includes("FROM idempotency_keys")) checking = true;
    return prepare(sql);
  });
  phone.bindings.DB = watchDatabase(db, async (_, when) => {
    if (!checking || when !== "after") return;
    spy.mockRestore();
    checking = false;
    lost = (await register({ key })).status;
  });
  const { status, json } = await register({ key });
  expect([lost, status, json]).toEqual([200, 200, { ok: true, customerId: expect.any(String) }]);
  expect(await ask(key)).toEqual({ ...json, done: true });
  expect((await register({ key })).json).toEqual(json);
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it("returns the first success even if a different body wins the same number during the batch", async () => {
  const key = randomUUID();
  let winner;
  beforeBatch(async () => { winner = (await register({ key, name: "別" })).json; });
  const result = await register({ key });
  expect([result.status, result.json]).toEqual([200, winner]);
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it.each([{ name: "新　規" }, { name: "別", phone: "+81-90-0000-0001" }])("rolls back if a second device registers a match before the batch: %j", async (other) => {
  const device = secondDevice(), key = randomUUID(), otherKey = randomUUID();
  let winner;
  beforeBatch(async () => { winner = (await phone.send("POST", "/customers", { key: otherKey, ...other }, device)).json.customerId; });
  const { status, json } = await register({ key, phone: "09000000001" });
  expect(winner).toEqual(expect.any(String));
  expect([status, json]).toEqual([409, { ok: false, error: "similar", more: false, matches: [
    { id: winner, name: other.name, kana: null, phoneTail: "phone" in other ? "0001" : null }
  ] }]);
  expect(await ask(key)).toEqual({ ok: true, done: false });
  expect(await ask(otherKey)).toEqual({ ok: true, done: true, customerId: winner });
  expect(db.sqlite.prepare("SELECT json_extract(metadata_json, '$.deviceId') AS device FROM audit_logs").get()).toEqual({ device: "device-2" });
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it.each([
  ["UPDATE app_devices SET stopped_at = '2027-01-07T03:00:00.000Z'", 401, "stopped"],
  ["UPDATE admin_users SET active = 0 WHERE id = 'operator'", 401, "stopped"],
  ["UPDATE admin_users SET staff_member_id = (SELECT id FROM staff_members LIMIT 1) WHERE id = 'operator'", 403, "forbidden"]
] as const)("rechecks the authenticated writer at commit after %s", async (change, status, error) => {
  beforeBatch(() => db.sqlite.exec(change));
  expect(await register()).toMatchObject({ status, json: { ok: false, error } });
  expect(totals()).toEqual([0, 0, 0, 0, 0, 0, 0]);
});

it("allows either write group independently and answers for a registration with read alone", async () => {
  const time = openTime();
  off.add("answer");
  const key = randomUUID(), { json } = await register({ key });
  expect(json.ok).toBe(true);
  const book = () => phone.send("POST", "/bookings", { ...time, key: randomUUID(), customerId: json.customerId });
  expect(await book()).toMatchObject({ status: 404, json: { error: "off" } });
  off.add("register");
  expect(await ask(key)).toEqual({ ...json, done: true });
  off.delete("answer");
  expect(await register({ name: "別" })).toMatchObject({ status: 404, json: { error: "off" } });
  expect((await book()).status).toBe(200);
  off.add("read");
  expect(await ask(key)).toEqual({ ok: false, error: "off" });
});

it("distinguishes an in-flight number from an unrelated target and never re-creates a missing customer", async () => {
  const key = randomUUID(), { json } = await register({ key });
  db.sqlite.exec("DELETE FROM customers");
  expect((await register({ key })).json).toEqual(json);
  expect(await phone.send("GET", `/customers/${json.customerId}`)).toMatchObject({ status: 404, json: { error: "gone" } });
  db.sqlite.exec("UPDATE idempotency_keys SET target_type = 'reservation'");
  expect(await register({ key })).toMatchObject({ status: 409, json: { error: "done" } });
  db.sqlite.exec("UPDATE idempotency_keys SET target_type = 'customer', target_id = NULL");
  expect(await register({ key })).toMatchObject({ status: 409, json: { error: "done" } });
  db.sqlite.exec("UPDATE idempotency_keys SET status = 'started', target_type = NULL");
  expect(await register({ key })).toMatchObject({ status: 503, json: { error: "running" } });
  expect(count("customers")).toBe(0);
});

it("does not take a failed match lookup for an empty list", async () => {
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    if (sql.includes("FROM customers")) throw new Error("read failed");
    return prepare(sql);
  });
  expect(await register()).toMatchObject({ status: 500, json: { ok: false, error: "failed" } });
  expect(totals()).toEqual([0, 0, 0, 0, 0, 0, 0]);
});

it("rolls back an audit failure without logging the submitted fields", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  db.sqlite.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, '新規 ヒミツ 09000000001'); END`);
  const { status, json } = await register({ kana: "ヒミツ", phone: "09000000001" });
  expect([status, json]).toEqual([500, { ok: false, error: "failed" }]);
  expect(log.mock.calls).toEqual([["[app-api] registering a customer failed", { step: "write_failed" }]]);
  expect(totals()).toEqual([0, 0, 0, 0, 0, 0, 0]);
});
