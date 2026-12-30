import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AdminUser } from "../src/admin/access";
import { setAdminCustomerArchiveStatus } from "../src/admin/customer-actions";
import { createAdminCustomer } from "../src/admin/customer-create";
import { executeAdminCustomerMerge } from "../src/admin/customer-merge";
import { addAdminCustomerVisit } from "../src/admin/customer-visits";
import { linkLineFriend } from "../src/admin/line-friends";
import { createAdminReservation } from "../src/admin/reservation-create";
import { sha256Hex } from "../src/crypto-utils";
import * as sentry from "../src/sentry-helpers";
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

const operator = async () => (await db.prepare(
  "SELECT id, email, role, staff_member_id, NULL AS store_id FROM admin_users WHERE id = 'operator'"
).first<AdminUser>())!;

it.each(["booking", "manual visit", "LINE link"])("rejects a %s if withdrawal wins just before its batch", async (addition) => {
  const time = openTime(), storeId = String(time.storeId), customerId = String((await register()).json.customerId);
  const writer = { db: phone.bindings.DB, admin: await operator() };
  let winner;
  beforeBatch(async () => { winner = await phone.send("POST", `/customers/${customerId}/withdraw`, { key: randomUUID() }); });

  if (addition === "booking") {
    const { id } = db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = ? AND active = 1").get(storeId)!;
    expect(await createAdminReservation({ ...writer, request: {
      idempotencyKey: randomUUID(), source: "phone_admin", customerId, storeId, resourceId: String(id), serviceIds: time.menuIds, startAt: time.start
    } })).toEqual({ ok: false, reason: "customer_not_found" });
  } else if (addition === "manual visit") {
    expect(await addAdminCustomerVisit({ ...writer, customerId, request: {
      idempotencyKey: randomUUID(), storeId, visitedAt: "2027-01-06"
    } })).toEqual({ ok: false, reason: "not_found" });
  } else {
    const channelId = "channel", lineUserId = "U" + "a".repeat(32);
    db.sqlite.prepare("INSERT INTO line_friend_directory (channel_id, line_user_id, profile_status) VALUES (?, ?, 'fetched')").run(channelId, lineUserId);
    expect(await linkLineFriend({ ...writer, channelId, lineUserId, request: { mode: "existing", storeId, customerId } }))
      .toEqual({ ok: false, error: "customer_not_found" });
  }
  expect(winner).toMatchObject({ status: 200, json: { ok: true, customerId } });
  expect(db.sqlite.prepare("SELECT id FROM customers WHERE id = ? AND archived_at IS NOT NULL").get(customerId)).toEqual({ id: customerId });
  expect(["reservations", "customer_visits", "line_identities", "audit_logs"].map(count)).toEqual([0, 0, 0, 2]);
});

const anotherOperator = () => {
  const device = createDeviceKey();
  db.sqlite.exec(`
    INSERT INTO admin_users (id, email, access_subject, role) VALUES ('other', 'other@example.invalid', 'other', 'system_admin');
    INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      SELECT 'other', 'other', 'other.access', 'other-token', label, lower(hex(randomblob(32))), pair_expires_at, created_at, updated_at
      FROM app_devices WHERE id = 'device-1'`);
  db.sqlite.prepare("UPDATE app_devices SET public_key = ? WHERE id = 'other'").run(device.publicKey);
  db.sqlite.prepare("UPDATE app_devices SET paired_at = ? WHERE id = 'other'").run(NOW);
  return { access: accessToken("other.access"), proof: { key: device.privateKey } };
};

const details = async (id: string) => (await phone.send("GET", `/customers/${id}`)).json;
const edit = (id: string, was: unknown, set: unknown, extra: Record<string, unknown> = {}) =>
  phone.send("POST", `/customers/${id}/edit`, { key: randomUUID(), was, set, ...extra });
const withdraw = (id: string, key = randomUUID()) => phone.send("POST", `/customers/${id}/withdraw`, { key });
const registered = async (body = {}) => String((await register(body)).json.customerId);
const original = { name: "新規", kana: null, phone: null, memo: null, allergy: null };
const changed = { name: "訂正", kana: "テスト", phone: "09000000001", memo: "記録", allergy: "注意" };

it.each(["source", "target"])("rejects a merge if its %s is withdrawn just before the batch", async (side) => {
  const shop = createShop(db), sourceId = await registered({ phone: changed.phone });
  const targetId = await registered({ name: "別", phone: changed.phone, seen: [sourceId] });
  const id = side === "source" ? sourceId : targetId;
  if (side === "target") shop.book({ customer: sourceId, start: NOW, minutes: 5 });
  const merge = { db: phone.bindings.DB, admin: await operator(), sourceId, targetId };
  beforeBatch(async () => { expect((await withdraw(id)).status).toBe(200); });
  expect(await executeAdminCustomerMerge(merge)).toEqual({ ok: false, error: "not_found" });
  expect(db.sqlite.prepare("SELECT id FROM customers WHERE merged_into_id IS NOT NULL").all()).toEqual([]);
  if (side === "target") expect(db.sqlite.prepare("SELECT customer_id FROM reservations").get()).toEqual({ customer_id: sourceId });
  expect([count("audit_logs"), count("calendar_sync_jobs")]).toEqual([3, 0]);
});

it("edits all five fields and refreshes only manual phone locks and the calendar titles on the request clock", async () => {
  const shop = createShop(db), id = await registered();
  const send = vi.fn();
  phone.bindings.GOOGLE_SYNC_QUEUE = { send } as unknown as Queue;
  shop.book({ id: "public", customer: id, start: jst("2027-01-08", "10:00"), minutes: 5 });
  db.sqlite.exec("UPDATE reservations SET source = 'web_line'");
  beforeBatch(() => {
    db.sqlite.exec(`
      INSERT INTO services (id, store_id, name, duration_minutes)
        SELECT 'other', store_id, 'Other', 5 FROM store_resources WHERE store_id != (SELECT store_id FROM services WHERE id = 'menu-60') LIMIT 1;
      INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes)
        SELECT 'manual', 'manual', r.store_id, 'other', p.customer_id, r.id, 'admin', 'confirmed', '2027-01-08T02:00:00.000Z', '2027-01-08T02:05:00.000Z', 5
        FROM store_resources r JOIN services s ON s.store_id = r.store_id JOIN reservations p ON p.id = 'public' WHERE s.id = 'other' LIMIT 1;
      INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status)
        SELECT 'manual', customer_id, start_at, 'reservation', id, 'confirmed' FROM reservations WHERE id = 'manual'`);
    shop.book({ id: "phone", customer: id, start: jst("2027-01-08", "12:00"), minutes: 5 });
  });
  phone.bindings.DB = watchDatabase(db, () => { vi.setSystemTime(Date.parse(NOW) + 1000); });
  const key = randomUUID(), result = await edit(id, original, { ...changed, name: " 訂正 ", memo: " 記録　", phone: "+81 90-0000-0001" }, { key });
  expect(result.status).toBe(200);
  expect(result.json).toEqual(await details(id));
  expect(result.json).toMatchObject({ customer: { id, name: changed.name, kana: changed.kana }, phone: changed.phone,
    notes: { memo: changed.memo, allergy: changed.allergy }, can: { edit: true, withdraw: false } });
  const hash = await sha256Hex(changed.phone);
  expect(db.sqlite.prepare("SELECT updated_at, phone_hash FROM customers WHERE id = ?").get(id)).toEqual({ updated_at: NOW, phone_hash: hash });
  expect(db.sqlite.prepare("SELECT owner_id, phone_hash FROM customer_time_locks ORDER BY owner_id").all()).toEqual(
    ["manual", "phone", "public"].flatMap((owner_id) => Array(owner_id === "manual" ? 1 : 2).fill({ owner_id, phone_hash: owner_id === "public" ? null : hash }))
  );
  expect(db.sqlite.prepare("SELECT google_action, owner_id, available_at, created_at, updated_at FROM calendar_sync_jobs ORDER BY owner_id").all())
    .toEqual(["manual", "phone", "public"].map((owner_id) => ({
      owner_id, google_action: "upsert", available_at: NOW, created_at: "2027-01-07 03:00:00", updated_at: NOW
    })));
  expect(send).toHaveBeenCalledTimes(1);
  const audits = db.sqlite.prepare("SELECT * FROM audit_logs WHERE action != 'customer.create_manual' ORDER BY rowid").all();
  expect(audits.map((row) => row.action)).toEqual(["customer.profile_update", "customer.memo_update"]);
  for (const row of audits) {
    expect(row).toMatchObject({ actor_type: "staff", actor_id: "operator", target_type: "customer", target_id: id, created_at: NOW });
    expect(JSON.parse(String(row.metadata_json))).toMatchObject({ deviceId: "device-1", operation: `app:profile:${key}` });
  }
  expect(JSON.parse(String(audits[0].metadata_json))).toMatchObject({
    display_name_updated: true, display_name_kana_updated: true, phone_updated: true, allergy_notes_updated: true
  });
  expect(JSON.parse(String(audits[1].metadata_json)).memo_length).toBe(2);
  const number = db.sqlite.prepare("SELECT * FROM idempotency_keys WHERE idempotency_key = ?").get(`app:profile:${key}`);
  expect(number).toMatchObject({ created_at: NOW, updated_at: NOW, expires_at: "2027-01-08T03:00:00.000Z", target_id: id });
  for (const value of [original.name, ...Object.values(changed)]) expect(JSON.stringify([audits, number])).not.toContain(value);
  expect((await edit(id, { phone: changed.phone, kana: changed.kana, memo: changed.memo, allergy: changed.allergy },
    { phone: null, kana: " ", memo: null, allergy: " " })).json).toMatchObject({ phone: null, customer: { kana: null }, notes: { memo: null, allergy: null } });
  expect(db.sqlite.prepare("SELECT DISTINCT phone_hash FROM customer_time_locks").all()).toEqual([{ phone_hash: null }]);
  expect([count("notification_jobs"), count("calendar_sync_jobs"), send.mock.calls.length]).toEqual([0, 3, 1]);
});

it("rejects invalid profile input before a replay or rate charge", async () => {
  const id = await registered(), key = randomUUID(), valid = { key, was: { memo: null }, set: { memo: "x" } };
  expect((await edit("x".repeat(129), valid.was, valid.set)).status).toBe(400);
  expect((await edit(id, valid.was, valid.set, { key })).status).toBe(200);
  const mismatch = await edit(id, { phone: null }, valid.set, { key });
  expect([mismatch.status, mismatch.json]).toEqual([400, { ok: false, error: "invalid" }]);
  for (const bad of [
    { key: "x" }, { key: "A" + key.slice(1) }, { key: [key] }, { version: 1 }, { was: null }, { set: null }, { was: [] }, { set: [] },
    { was: {}, set: {} }, { was: { memo: null, name: "x" } }, { was: { memo: 0 } }, { set: { memo: [] } },
    { seen: null }, { seen: {} }, { seen: [0] }, { seen: [" "] }, { seen: ["x".repeat(65)] }, { seen: Array(21).fill("x") },
    { was: { constructor: null }, set: { constructor: "x" } }, { was: { gender: null }, set: { gender: "male" } }
  ]) {
    expect((await phone.send("POST", `/customers/${id}/edit`, { ...valid, ...bad })).status, JSON.stringify(bad)).toBe(400);
  }
  for (const [field, was, set] of [
    ["name", null, "x"], ["name", "x", null], ["name", "x", " "], ["name", "x", "x".repeat(121)],
    ["kana", null, "x".repeat(121)], ["memo", null, "x".repeat(1001)], ["allergy", null, "x".repeat(2001)],
    ["phone", null, "****1234"], ["phone", null, "0000000000"], ["phone", null, "x"], ["name", "x", " x "]
  ] as const) {
    expect(await edit(id, { [field]: was }, { [field]: set }, { key })).toMatchObject({ status: 400, json: { error: "invalid", field } });
  }
  for (const body of [{}, { key: [key] }, { key: "x" }, { key, version: 1 }, { key, seen: [] }]) {
    expect((await phone.send("POST", `/customers/${id}/withdraw`, body)).status).toBe(400);
  }
  expect(count("rate_limit_events")).toBe(2);
  expect((await edit(id, { name: original.name, kana: null, memo: "x", allergy: null },
    { name: "x".repeat(120), kana: "x".repeat(120), memo: "x".repeat(1000), allergy: "x".repeat(2000) })).status).toBe(200);
});

it("keeps different edits from two operators in the same second and never normalizes untouched legacy data", async () => {
  const id = await registered(), other = anotherOperator();
  db.sqlite.prepare("UPDATE customers SET phone_normalized = '123', memo = ' ' WHERE id = ?").run(id);
  const memo = await edit(id, { memo: " " }, { memo: "a" });
  expect(memo.json.phone).toBe("123");
  beforeBatch(async () => {
    expect((await phone.send("POST", `/customers/${id}/edit`, { key: randomUUID(), was: { memo: "a" }, set: { memo: "b" } }, other)).status).toBe(200);
  });
  expect((await edit(id, { phone: "123" }, { phone: changed.phone })).json).toMatchObject({ phone: changed.phone, notes: { memo: "b" } });
});

it.each(["name", "kana", "phone", "memo", "allergy"] as const)("rolls back all five fields on a concurrent %s edit", async (field) => {
  const shop = createShop(db), id = await registered(), key = randomUUID();
  shop.book({ customer: id, start: jst("2027-01-08", "10:00"), minutes: 5 });
  const other = field === "phone" ? "09000000002" : "別";
  const column = { name: "display_name", kana: "display_name_kana", phone: "phone_normalized", memo: "memo", allergy: "allergy_notes" }[field];
  beforeBatch(() => { db.sqlite.prepare(`UPDATE customers SET ${column} = ? WHERE id = ?`).run(other, id); });
  const result = await edit(id, original, changed, { key });
  expect([result.status, result.json]).toEqual([409, { ok: false, error: "changed", fields: [field], current: { ...original, [field]: other } }]);
  expect(db.sqlite.prepare("SELECT DISTINCT phone_hash FROM customer_time_locks").all()).toEqual([{ phone_hash: null }]);
  expect(totals()).toEqual([3, 1, 1, 1, 0, 0, 0]);
});

it("requires newly matching names and phones, excluding self and unchanged fields", async () => {
  const id = await registered({ name: "新 規", phone: changed.phone });
  expect((await edit(id, { name: "新 規" }, { name: "新規" })).status).toBe(200);
  db.sqlite.exec(`INSERT INTO customers (id, display_name, phone_normalized) VALUES ('a','新規','09000000002'), ('b','訂 正',NULL)`);
  expect((await edit(id, { memo: null }, { memo: "x" })).status).toBe(200);
  const key = randomUUID(), send = (seen: string[]) => edit(id, { name: "新規", phone: changed.phone }, { name: "訂正", phone: "09000000002" }, { key, seen });
  beforeBatch(() => db.sqlite.exec("INSERT INTO customers (id, display_name) VALUES ('c','訂正')"));
  const result = await send(["a", "b"]);
  expect([result.status, result.json]).toEqual([409, { ok: false, error: "similar", more: false, matches: [
    { id: "a", name: "新規", kana: null, phoneTail: "0002" }, { id: "b", name: "訂 正", kana: null, phoneTail: null },
    { id: "c", name: "訂正", kana: null, phoneTail: null }
  ] }]);
  expect((await send(["b", "c"])).json.error).toBe("similar");
  expect((await send(["a", "b", "c"])).status).toBe(200);
  const seen = Array.from({ length: 20 }, (_, i) => String(i));
  for (const match of [...seen, "last"]) db.sqlite.prepare("INSERT INTO customers (id, display_name) VALUES (?, '同じ')").run(match);
  const tooMany = await edit(id, { name: "訂正" }, { name: "同じ" }, { seen });
  expect(tooMany.json).toMatchObject({ error: "similar", more: true });
  expect(tooMany.json.matches).toHaveLength(20);
});

it("refuses a shared phone collision without changing locks, profile, audits or jobs", async () => {
  const shop = createShop(db), id = await registered(), other = await registered({ name: "別", phone: changed.phone });
  const start = jst("2027-01-08", "10:00");
  shop.book({ customer: id, start, minutes: 5 });
  shop.book({ id: "other", customer: other, start, minutes: 5, locks: false });
  db.sqlite.prepare(`INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status, phone_hash)
    SELECT 'lock', id, ?, 'reservation', 'other', 'confirmed', phone_hash FROM customers WHERE id = ?`).run(start, other);
  expect(await edit(id, original, changed, { seen: [other] })).toMatchObject({ status: 409, json: { error: "double" } });
  expect(await details(id)).toMatchObject({ customer: { name: original.name }, phone: null });
  expect(totals()).toEqual([4, 2, 2, 2, 0, 0, 0]);
});

it("shows a web-archived customer's bookings read-only, including when profile is off", async () => {
  const shop = createShop(db), id = await registered();
  const next = shop.book({ customer: id, start: jst("2027-01-08", "10:00"), minutes: 5 });
  const past = shop.book({ customer: id, start: jst("2027-01-06", "10:00"), minutes: 5, status: "completed" });
  const archive = await setAdminCustomerArchiveStatus({
    db: phone.bindings.DB, admin: await operator(), action: "archive", customerId: id,
    request: { idempotencyKey: randomUUID(), reason: "registration_undo" }
  });
  expect(archive.ok).toBe(true);
  const page = await details(id);
  expect(page).toMatchObject({ customer: { id }, next: [{ id: next }], past: [{ id: past }], can: { edit: false, withdraw: false } });
  expect((await edit(id, original, changed)).status).toBe(404);
  off.add("profile");
  expect(await details(id)).toEqual(page);
  expect((await phone.send("POST", "/customers/search", { text: original.name })).json.customers).toEqual([]);
});

it("withdraws once even for another operator, preserving the original registration and web restore", async () => {
  const id = await registered();
  expect((await details(id)).can).toEqual({ edit: true, withdraw: true });
  vi.setSystemTime(Date.parse(NOW) + 86_399_000);
  const other = anotherOperator(), key = randomUUID(), send = () => phone.send("POST", `/customers/${id}/withdraw`, { key }, other);
  phone.bindings.DB = watchDatabase(db, () => { vi.setSystemTime(Date.parse(NOW) + 86_400_000); });
  expect(await send()).toMatchObject({ status: 200, json: { ok: true, customerId: id } });
  expect((await send()).status).toBe(200);
  expect(await withdraw(id)).toMatchObject({ status: 409, json: { error: "done" } });
  expect(await details(id)).toEqual({ ok: false, error: "gone" });
  expect((await edit(id, original, changed)).status).toBe(404);
  off.add("profile");
  expect(await phone.send("GET", `/customers/${id}`)).toMatchObject({ status: 404, json: { error: "gone" } });
  off.clear();
  expect((await phone.send("POST", "/customers/search", { text: "" })).json.customers).toEqual([]);
  const time = "2027-01-08T02:59:59.000Z";
  expect(db.sqlite.prepare("SELECT archived_at, updated_at FROM customers").get()).toEqual({ archived_at: time, updated_at: time });
  const audit = db.sqlite.prepare("SELECT * FROM audit_logs WHERE action = 'admin_customer_archived'").get()!;
  expect(audit).toMatchObject({ actor_id: "other", target_type: "customer", target_id: id, created_at: time });
  expect(JSON.parse(String(audit.metadata_json))).toMatchObject({ deviceId: "other", operation: `app:withdraw:${key}`, reason: "registration_undo" });
  expect(totals()).toEqual([1, 2, 2, 0, 0, 0, 0]);
  const restore = await setAdminCustomerArchiveStatus({
    db: phone.bindings.DB, admin: await operator(), action: "unarchive", customerId: id, request: { idempotencyKey: randomUUID() }
  });
  expect(restore.ok).toBe(true);
  expect((await details(id)).can).toEqual({ edit: true, withdraw: false });
  const archive = await setAdminCustomerArchiveStatus({
    db: phone.bindings.DB, admin: await operator(), action: "archive", customerId: id, now: () => Date.parse(time), request: { idempotencyKey: randomUUID() }
  });
  expect(archive.ok).toBe(true);
  expect(await details(id)).toMatchObject({ customer: { id }, can: { edit: false, withdraw: false } });
});

it("uses the precise creation audit for the 24 hour cutoff, never the latest edit", async () => {
  vi.setSystemTime(Date.parse(NOW) + 678);
  const id = await registered();
  vi.setSystemTime(Date.parse(NOW) + 86_400_677);
  expect((await edit(id, { memo: null }, { memo: "x" })).json.can).toEqual({ edit: true, withdraw: true });
  vi.setSystemTime(Date.parse(NOW) + 86_400_678);
  expect((await details(id)).can).toEqual({ edit: true, withdraw: false });
  expect(await withdraw(id)).toMatchObject({ status: 409, json: { error: "too_late" } });
  expect(totals()).toEqual([1, 2, 2, 0, 0, 0, 0]);
});

it("skips withdrawal checks when disabled and rejects unreadable registration evidence when enabled", async () => {
  const id = await registered();
  db.sqlite.exec("UPDATE audit_logs SET metadata_json = '{'");
  off.add("profile");
  const prepare = vi.spyOn(db, "prepare");
  expect((await details(id)).can).toEqual({ edit: false, withdraw: false });
  expect(prepare).not.toHaveBeenCalledWith(expect.stringContaining("customer.create_manual"));
  off.clear();
  expect((await details(id)).can).toEqual({ edit: true, withdraw: false });
  expect(await withdraw(id)).toMatchObject({ status: 403, json: { error: "forbidden" } });
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it("never accepts an app-shaped registration key from the web or an unrelated creation audit", async () => {
  await registered();
  const result = await createAdminCustomer({ db: phone.bindings.DB, admin: await operator(),
    request: { idempotencyKey: `app:register:${randomUUID()}`, displayName: "別" } });
  if (!result.ok) throw new Error("registration failed");
  const id = result.customerId;
  expect((await edit(id, { memo: null }, { memo: "x" })).json.can).toEqual({ edit: true, withdraw: false });
  expect(await withdraw(id)).toMatchObject({ status: 403, json: { error: "forbidden" } });
});

it.each(["booking", "visit", "line", "merge"] as const)("rechecks every %s link at withdrawal, including inactive records", async (reason) => {
  const shop = createShop(db), id = await registered();
  expect((await details(id)).can).toMatchObject({ withdraw: true });
  beforeBatch(() => {
    if (reason === "booking") shop.book({ customer: id, start: NOW, minutes: 5, status: "cancelled_by_admin", locks: false });
    if (reason === "visit") db.sqlite.prepare(`INSERT INTO customer_visits
      (id, customer_id, store_id, visited_at, visit_source, status, recorded_by, voided_by, voided_at, void_reason)
      SELECT 'visit', ?, id, ?, 'manual_import', 'voided', 'operator', 'operator', ?, 'test' FROM stores LIMIT 1`).run(id, NOW, NOW);
    if (reason === "line") shop.line("blocked", id, "blocked");
    if (reason === "merge") db.sqlite.prepare("INSERT INTO customers (id, display_name, merged_into_id) VALUES ('old', '旧', ?)").run(id);
  });
  expect(await withdraw(id)).toMatchObject({ status: 409, json: { error: "linked", reason } });
  expect((await details(id)).can).toEqual({ edit: true, withdraw: false });
  expect([count("audit_logs"), count("idempotency_keys")]).toEqual([1, 1]);
});

it.each([
  ["archived_at = '2027-01-07'", "done"], ["merged_into_id = 'other'", "gone"], ["block_status = 'blocked'", "blocked"]
])("checks the customer state again at commit after %s", async (change, error) => {
  const id = await registered();
  beforeBatch(() => db.sqlite.exec(`UPDATE customers SET ${change}`));
  expect((await withdraw(id)).json.error).toBe(error);
  if (error !== "blocked") {
    expect(await edit(id, original, changed)).toMatchObject({ status: 404, json: { error: "gone" } });
    if (error === "gone") expect(await details(id)).toEqual({ ok: false, error: "gone" });
    else expect(await details(id)).toMatchObject({ customer: { id }, can: { edit: false, withdraw: false } });
  }
  expect([count("audit_logs"), count("idempotency_keys")]).toEqual([1, 1]);
});

it("confirms a past edit without disclosing details after withdrawal", async () => {
  const id = await registered(), key = randomUUID(), path = `/sent/profile/${key}`;
  expect((await edit(id, { memo: null }, { memo: "first" }, { key })).status).toBe(200);
  expect((await withdraw(id)).status).toBe(200);
  expect(await details(id)).toEqual({ ok: false, error: "gone" });
  expect((await phone.send("GET", path)).json).toEqual({ ok: true, done: true, customerId: id });
  expect((await phone.send("GET", path, undefined, anotherOperator())).json).toEqual({ ok: true, done: false });
});

it.each(["edit", "withdraw"])("replays %s only for the same person, operation and target, including after a lost reply", async (action) => {
  vi.setSystemTime(Date.parse(NOW) + 1);
  const other = anotherOperator(), registerKey = randomUUID(), id = await registered({ key: registerKey }), key = randomUUID();
  const editing = action === "edit", op = editing ? "profile" : "withdraw";
  const body = editing ? { key, was: { memo: null }, set: { memo: "first" } } : { key };
  const path = `/customers/${id}/${action}`, sent = `/sent/${op}/${key}`;
  const post = () => phone.send("POST", path, body);
  let winner;
  beforeBatch(async () => { winner = (await post()).json; });
  const result = await post();
  expect([result.status, result.json]).toEqual([200, winner]);
  expect((await phone.send("GET", sent)).json).toEqual({ ...result.json, done: true });
  expect((await phone.send("GET", sent, undefined, other)).json).toEqual({ ok: true, done: false });
  expect((await phone.send("GET", `/sent/${editing ? "withdraw" : "profile"}/${key}`)).json).toEqual({ ok: true, done: false });
  expect(await phone.send("POST", path, body, other)).toMatchObject({ status: 409, json: { error: "done" } });
  expect(await phone.send("POST", `/customers/other/${action}`, body)).toMatchObject({ status: 409, json: { error: "done" } });
  expect(await registered({ key: registerKey })).toBe(id);
  expect(await ask(registerKey)).toEqual({ ok: true, done: true, customerId: id });
  expect(totals()).toEqual([1, 2, 2, 0, 0, 0, 0]);
  if (editing) {
    db.sqlite.exec("UPDATE customers SET memo = 'later'");
    expect((await edit(id, { memo: "later" }, { memo: "ignored" }, { key })).json).toMatchObject({ notes: { memo: "later" } });
  } else {
    expect(await details(id)).toEqual({ ok: false, error: "gone" });
  }
  off.add("profile");
  expect(await post()).toMatchObject({ status: 404, json: { error: "off" } });
  const current = editing ? await details(id) : result.json;
  if (editing) expect(current.can).toEqual({ edit: false, withdraw: false });
  expect((await phone.send("GET", sent)).json).toEqual({ ...current, done: true });
  expect((await register({ name: "別" })).status).toBe(200);
  vi.setSystemTime(Date.parse(NOW) + 86_400_000);
  expect((await phone.send("GET", sent)).json.done).toBe(true);
  vi.setSystemTime(Date.parse(NOW) + 86_400_001);
  expect((await phone.send("GET", sent)).json).toEqual({ ok: true, done: false });
});

for (const action of ["edit", "withdraw"]) {
  it.each([
    ["UPDATE app_devices SET stopped_at = '2027-01-07T03:00:00.000Z'", 401, "stopped"],
    ["UPDATE admin_users SET active = 0 WHERE id = 'operator'", 401, "stopped"],
    ["UPDATE admin_users SET staff_member_id = (SELECT id FROM staff_members LIMIT 1) WHERE id = 'operator'", 403, "forbidden"]
  ] as const)(`rechecks the ${action} writer at commit after %s`, async (change, status, error) => {
    const id = await registered();
    beforeBatch(() => db.sqlite.exec(change));
    const result = action === "edit" ? await edit(id, original, changed) : await withdraw(id);
    expect(result).toMatchObject({ status, json: { error } });
    expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
  });
}

it.each(["edit", "withdraw"])("limits %s requests", async (action) => {
  const id = await registered(), send = () => action === "edit" ? edit(id, original, changed) : withdraw(id);
  const hash = await hashRateLimitKey("admin_mutation", "operator");
  const insert = db.sqlite.prepare("INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at) VALUES (?, 'admin_mutation', ?, ?)");
  for (let i = 0; i < 300; i++) insert.run(String(i), hash, NOW);
  expect(await send()).toMatchObject({ status: 429, json: { error: "wait" } });
});

it.each(["profile", "withdraw"])("reports a failed %s replay lookup without the database message", async (operation) => {
  const id = await registered(), capture = vi.spyOn(sentry, "captureBatchWriteFailure");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql) => {
    if (sql.includes("FROM idempotency_keys")) throw new Error("新規 記録 注意 09000000001");
    return prepare(sql);
  });
  const result = operation === "profile" ? await edit(id, original, changed) : await withdraw(id);
  expect(result).toMatchObject({ status: 500, json: { ok: false, error: "failed" } });
  expect(capture).toHaveBeenCalledExactlyOnceWith(new Error("Customer write failed"),
    { component: "customer-actions", op: "batch_write_failed", helper: operation });
  expect(log).toHaveBeenCalledExactlyOnceWith(new Error("reservation_handled_failure"));
});

it.each(["edit", "withdraw"])("rolls back %s on a zero-row change or a failed side effect without logging input", async (action) => {
  const shop = createShop(db), id = await registered(), log = vi.spyOn(console, "error").mockImplementation(() => {});
  const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
  const editing = action === "edit";
  if (editing) shop.book({ customer: id, start: jst("2027-01-08", "10:00"), minutes: 5 });
  const before = totals();
  for (const trigger of [
    "UPDATE ON customers BEGIN SELECT RAISE(IGNORE)", "UPDATE ON idempotency_keys BEGIN SELECT RAISE(IGNORE)",
    "INSERT ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'failure')",
    ...[editing ? "customer.profile_update" : "admin_customer_archived", ...(editing ? ["customer.memo_update"] : [])].map((name) =>
      `INSERT ON audit_logs WHEN NEW.action = '${name}' BEGIN SELECT RAISE(ABORT, '新規 記録 注意 09000000001')`),
    ...(editing ? ["UPDATE ON customer_time_locks BEGIN SELECT RAISE(IGNORE)", "INSERT ON calendar_sync_jobs BEGIN SELECT RAISE(ABORT, 'failure')"] : [])
  ]) {
    db.sqlite.exec(`CREATE TRIGGER fail_write BEFORE ${trigger}; END`);
    const result = editing ? await edit(id, original, changed) : await withdraw(id);
    expect([result.status, result.json], trigger).toEqual([500, { ok: false, error: "failed" }]);
    expect(capture).toHaveBeenCalledExactlyOnceWith(new Error("Customer write failed"),
      { component: "customer-actions", op: "batch_write_failed", helper: editing ? "profile" : "withdraw" });
    expect(log).toHaveBeenCalledExactlyOnceWith(new Error("reservation_handled_failure"));
    capture.mockClear();
    log.mockClear();
    expect(totals()).toEqual(before);
    expect(db.sqlite.prepare("SELECT display_name, phone_hash, archived_at FROM customers WHERE id = ?").get(id))
      .toEqual({ display_name: original.name, phone_hash: null, archived_at: null });
    expect(db.sqlite.prepare("SELECT 1 FROM customer_time_locks WHERE phone_hash IS NOT NULL").get()).toBeUndefined();
    db.sqlite.exec("DROP TRIGGER fail_write");
  }
});

it("requires a matching staff creation audit with a device, dated no later than this request", async () => {
  const id = await registered();
  const audit = db.sqlite.prepare("SELECT * FROM audit_logs").get()!;
  for (const change of [
    "target_type = 'other'", "target_id = 'other'", "action = 'customer.profile_update'", "actor_type = 'system'",
    "metadata_json = '{}'", "metadata_json = '{\"deviceId\":1}'", "metadata_json = '{\"deviceId\":\" \"}'",
    "created_at = '2027-01-07T03:00:00.001Z'"
  ]) {
    db.sqlite.exec(`UPDATE audit_logs SET ${change}`);
    expect(await withdraw(id), change).toMatchObject({ status: 403, json: { error: "forbidden" } });
    db.sqlite.prepare("UPDATE audit_logs SET target_type = ?, target_id = ?, action = ?, actor_type = ?, metadata_json = ?, created_at = ?")
      .run(audit.target_type, audit.target_id, audit.action, audit.actor_type, audit.metadata_json, audit.created_at);
  }
  expect(totals()).toEqual([1, 1, 1, 0, 0, 0, 0]);
});

it("does not delete a profile number still live by one millisecond at commit", async () => {
  const id = await registered(), key = randomUUID();
  beforeBatch(() => {
    db.sqlite.prepare(`INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
      VALUES ('live', 'admin_action', ?, 'started', '2027-01-07T03:00:00.001Z')`).run(`app:profile:${key}`);
  });
  expect(await edit(id, { memo: null }, { memo: "new" }, { key })).toMatchObject({ status: 503, json: { error: "running" } });
  expect(db.sqlite.prepare("SELECT memo FROM customers").get()).toEqual({ memo: null });
});

it("recovers a committed rename after losing the reply without repeating the audit or jobs", async () => {
  const shop = createShop(db), id = await registered(), key = randomUUID();
  const send = vi.fn();
  phone.bindings.GOOGLE_SYNC_QUEUE = { send } as unknown as Queue;
  shop.book({ customer: id, start: jst("2027-01-08", "10:00"), minutes: 5 });
  const batch = db.batch.bind(db);
  vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
    await batch(statements);
    throw new Error("reply lost");
  });
  const result = await edit(id, { name: original.name }, { name: changed.name }, { key });
  expect(result.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  const again = vi.mocked(db.batch).mockClear();
  expect((await edit(id, { memo: null }, { memo: "ignored" }, { key })).json).toEqual(result.json);
  expect(send).toHaveBeenCalledTimes(2);
  expect(again).toHaveBeenCalledTimes(1);
  expect(totals()).toEqual([3, 2, 2, 1, 0, 1, 0]);
});
