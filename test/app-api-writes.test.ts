import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppFixture, watchDatabase } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const NOW = Date.parse("2027-01-07T03:00:00.000Z");
const AT = jst("2027-01-08", "10:00"), LATER = jst("2027-01-08", "15:00");

type Shop = { db: SqliteD1Database; phone: ReturnType<typeof createAppFixture>; shop: ReturnType<typeof createShop> };
let line: () => Response | Promise<Response>;
let current: Shop;
const opened: SqliteD1Database[] = [];

const open = (hook?: Parameters<typeof watchDatabase>[1]): Shop => {
  const db = createMigratedSqliteD1(), shop = createShop(db);
  opened.push(db);
  shop.line("hana-line", "hana");
  shop.book({ id: "ask", status: "pending_approval", start: AT, minutes: 60, expires: "2027-01-08T00:00:00.000Z", line: "hana-line", menus: ["menu-60"] });
  shop.book({ id: "set", start: jst("2027-01-09", "10:00"), minutes: 60, line: "hana-line", menus: ["menu-60"] });
  const phone = createAppFixture(db, {
    LINE_CHANNEL_ID: "channel", LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "token", ...(hook && { DB: watchDatabase(db, hook) })
  });
  const keys = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => (String(input).startsWith("https://api.line.me/") ? Promise.resolve(line()) : keys(input, init)));
  return { db, phone, shop };
};

const send = async ({ phone }: Shop, path: string, body: Record<string, unknown>) => phone.send("POST", path, body);
/** What the app asks when no answer came. */
const ask = async ({ phone }: Shop, operation: string, key: string) => (await phone.send("GET", `/sent/${operation}/${key}`)).json;
const count = ({ db }: Shop, sql: string) => Number(Object.values(db.sqlite.prepare(`SELECT COUNT(*) FROM ${sql}`).get() ?? {})[0]);
const row = ({ db }: Shop, id: string) => db.sqlite.prepare("SELECT status, version, start_at FROM reservations WHERE id = ?").get(id) as { status: string; version: number; start_at: string };
const messages = (shop: Shop) => count(shop, "notification_jobs WHERE recipient_type = 'customer'");

/** Everything a change to a booking writes to. */
const records = ({ db }: Shop) => JSON.stringify([
  "reservations", "slot_locks", "customer_time_locks", "reservation_change_operations", "idempotency_keys", "audit_logs", "notification_jobs", "calendar_sync_jobs"
].map((table) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));

const booking = { customerId: "hana", storeId: "kyoto", menuIds: ["menu-60"], start: LATER };
/** One press of each button, and what it leaves behind when it worked. */
const presses: [string, string, Record<string, unknown>, string, { status: string; message: string }][] = [
  ["approve", "/bookings/ask/approve", { version: 1 }, "ask", { status: "confirmed", message: "reservation_confirmed" }],
  ["reject", "/bookings/ask/reject", { version: 1, reason: "満席" }, "ask", { status: "rejected", message: "reservation_rejected" }],
  ["move", "/bookings/set/move", { version: 1, start: jst("2027-01-09", "15:00") }, "set", { status: "confirmed", message: "reservation_time_changed" }],
  ["cancel", "/bookings/set/cancel", { version: 1 }, "set", { status: "cancelled", message: "reservation_cancelled_by_admin" }],
  ["create", "/bookings", booking, "", { status: "confirmed", message: "reservation_confirmed" }]
];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  line = () => new Response("{}");
  current = open();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) db.sqlite.close();
});

describe("one press", () => {
  it.each(presses)("%s does it once, tells the customer once and is recorded under the operator", async (_name, path, body, id, { status, message }) => {
    const key = randomUUID(), first = await send(current, path, { key, ...body });
    expect(first).toMatchObject({ status: 200, json: { ok: true, tell: "line", booking: { status, ...(id && { id, version: 2 }) } } });
    const { id: made } = first.json.booking as { id: string };
    expect(current.db.sqlite.prepare("SELECT template_key, reservation_id, status FROM notification_jobs WHERE recipient_type = 'customer'").all()).toEqual([{ template_key: message, reservation_id: made, status: "queued" }]);
    expect(current.db.sqlite.prepare("SELECT actor_id, json_extract(metadata_json, '$.deviceId') AS device FROM audit_logs WHERE target_id = ?").all(made)).toEqual([{ actor_id: "operator", device: "device-1" }]);
    expect(count(current, `calendar_sync_jobs WHERE owner_id = '${made}'`)).toBe(1);

    expect(await send(current, path, { key, ...body })).toMatchObject({ status: 200, json: first.json });
    expect([messages(current), count(current, `audit_logs WHERE target_id = '${made}'`)]).toEqual([1, 1]);
  });

  it.each(presses)("%s still answers for its number after someone else changed the booking", async (name, path, body) => {
    const key = randomUUID();
    expect(await ask(current, name, key)).toEqual({ ok: true, done: false });
    const { id } = (await send(current, path, { key, ...body })).json.booking as { id: string };
    current.db.sqlite.prepare("UPDATE reservations SET status = 'cancelled_by_admin', version = version + 1 WHERE id = ?").run(id);
    expect(await ask(current, name, key)).toMatchObject({ ok: true, done: true, tell: "line", booking: { id, status: "cancelled" } });
    // The number of one operation says nothing about another.
    expect(await ask(current, name === "cancel" ? "reject" : "cancel", key)).toEqual({ ok: true, done: false });
    expect(await send(current, path, { key, ...body })).toMatchObject({ status: 200, json: { booking: { id, status: "cancelled" } } });
  });

  it.each([["approve", "1"], ["delete", "00000000-0000-4000-8000-000000000001"]])("does not look for %s %s", async (operation, key) => {
    expect(await ask(current, operation, key)).toEqual({ ok: false, error: "invalid" });
  });

  it("answers only for a successful, unexpired admin registration of this number", async () => {
    const key = randomUUID(), { db } = current;
    db.sqlite.prepare(`INSERT INTO idempotency_keys (id, scope, idempotency_key, status, target_type, target_id, expires_at)
      VALUES ('result', 'admin_action', ?, 'succeeded', 'customer', 'customer-id', '2027-01-08T03:00:00.000Z')`).run(`app:register:${key}`);
    const askAgain = () => ask(current, "register", key);
    expect(await askAgain()).toEqual({ ok: true, done: true, customerId: "customer-id" });
    expect(await ask(current, "register", randomUUID())).toEqual({ ok: true, done: false });
    expect(await ask(current, "create", key)).toEqual({ ok: true, done: false });
    for (const change of ["scope = 'public_submit'", "status = 'started'", "status = 'failed'", "target_type = 'reservation'", "target_id = NULL"]) {
      db.sqlite.exec(`SAVEPOINT original; UPDATE idempotency_keys SET ${change} WHERE id = 'result'`);
      expect(await askAgain(), change).toEqual({ ok: true, done: false });
      db.sqlite.exec("ROLLBACK TO original; RELEASE original");
    }
    vi.setSystemTime(NOW + 86_400_000);
    expect(await askAgain()).toEqual({ ok: true, done: false });
    expect(db.sqlite.prepare("SELECT action FROM audit_logs").all()).toEqual([{ action: "system_reservation_expired" }]);
  });

  it("does not report an unreadable registration as unfinished", async () => {
    const { db, phone } = current, prepare = db.prepare.bind(db);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM idempotency_keys")) throw new Error("read failed");
      return prepare(sql);
    });
    expect(await phone.send("GET", `/sent/register/${randomUUID()}`)).toMatchObject({ status: 500, json: { ok: false, error: "failed" } });
    expect(log.mock.calls).toEqual([["[app-api] reading a registration failed"]]);
  });

  it.each([["approve", "ask"], ["reject", "ask"], ["cancel", "set"], ["move", "set"]])("%s refuses what the person was not looking at", async (operation, id) => {
    current.db.sqlite.prepare("UPDATE reservations SET version = 2 WHERE id = ?").run(id);
    const body = { key: randomUUID(), version: 1, start: LATER };
    expect(await send(current, `/bookings/${id}/${operation}`, body)).toMatchObject({ status: 409, json: { error: "changed", booking: { id, version: 2 } } });
    expect(messages(current)).toBe(0);
  });

  it.each([
    ["approve", "set"], ["reject", "set"], ["cancel", "ask"], ["move", "ask"], ["cancel", "over"], ["move", "over"], ["approve", "refused"]
  ])("%s is not possible for the booking '%s'", async (operation, id) => {
    current.shop.book({ id: "over", start: jst("2027-01-07", "10:00"), minutes: 60, line: "hana-line" });
    current.shop.book({ id: "refused", status: "rejected", start: LATER, minutes: 60, locks: false, line: "hana-line" });
    const before = row(current, id);
    expect(await send(current, `/bookings/${id}/${operation}`, { key: randomUUID(), version: 1, start: jst("2027-01-08", "17:00") })).toMatchObject({ status: 409, json: { error: "done", booking: { id } } });
    expect([row(current, id), messages(current)]).toEqual([before, 0]);
  });
});

describe("approving", () => {
  const approve = (body: Record<string, unknown> = {}) => send(current, "/bookings/ask/approve", { key: randomUUID(), version: 1, ...body });

  it.each([
    ["LINE says the person is gone", () => { line = () => new Response("{}", { status: 404 }); }, 409, "no_line"],
    ["the person is no longer a friend", () => { current.db.sqlite.exec("UPDATE line_identities SET official_friend_status = 'blocked'"); }, 409, "no_line"],
    ["LINE does not answer", () => { line = () => Promise.reject(new Error("timeout")); }, 503, "line_unsure"]
  ])("changes nothing when %s", async (_name, prepare, status, error) => {
    prepare();
    expect(await approve()).toMatchObject({ status, json: { error, booking: { status: "pending" } } });
    expect([row(current, "ask"), messages(current)]).toEqual([{ status: "pending_approval", version: 1, start_at: AT }, 0]);
  });

  it("asks again however many things sit on that time", async () => {
    for (let index = 0; index < 11; index++) current.shop.block("google_calendar", AT, LATER);
    const { clashes } = (await approve()).json as { clashes: { id: string }[] };
    expect(clashes).toHaveLength(11);
    expect(await approve({ clashes: clashes.slice(0, 10).map(({ id }) => id) })).toMatchObject({ status: 409, json: { error: "overlap" } });
  });

  it("asks again when something from outside sits on that time and was not shown", async () => {
    current.shop.block("minimo", AT, LATER);
    const { clashes: [first] } = (await approve()).json as { clashes: { id: string }[] };
    expect(await approve()).toMatchObject({ status: 409, json: { error: "overlap", booking: { status: "pending" }, clashes: [{ start: AT, end: LATER, label: "ミニモの予約" }] } });
    current.shop.block("google_calendar", jst("2027-01-08", "10:30"), LATER);
    expect(await approve({ clashes: [first.id] })).toMatchObject({ json: { error: "overlap", clashes: [{ id: first.id }, { label: "Google の予定" }] } });
    const both = current.db.sqlite.prepare("SELECT id FROM external_blocks").all() as { id: string }[];
    expect(await approve({ clashes: both.map(({ id }) => id) })).toMatchObject({ status: 200, json: { booking: { status: "confirmed" } } });
  });

  it("is over once the visit should have begun, though the stored deadline is later", async () => {
    current.shop.book({ id: "today", status: "pending_approval", start: jst("2027-01-07", "11:59"), minutes: 60, expires: "2027-01-08T00:00:00.000Z", line: "hana-line" });
    expect(await send(current, "/bookings/today/approve", { key: randomUUID(), version: 1 })).toMatchObject({ status: 400, json: { error: "closed", booking: { status: "pending" } } });
  });

  it("says that the time to answer has passed, not that somebody has answered", async () => {
    current.shop.book({ id: "late", status: "pending_approval", start: LATER, minutes: 60, expires: "2027-01-07T02:59:00.000Z", line: "hana-line" });
    expect(await send(current, "/bookings/late/approve", { key: randomUUID(), version: 1 })).toMatchObject({ status: 400, json: { error: "closed", booking: { status: "expired" } } });
    expect(row(current, "late").status).toBe("expired");
  });

  it("does not take the number of an approval as proof of a refusal", async () => {
    const key = randomUUID();
    await approve({ key });
    expect(await send(current, "/bookings/ask/reject", { key, version: 1 })).toMatchObject({ status: 409, json: { error: "done", booking: { status: "confirmed" } } });
  });

  it("says that the message will not arrive once the month's quota is used up", async () => {
    current.shop.quota(200);
    expect(await approve()).toMatchObject({ status: 200, json: { tell: "none" } });
  });

  it.each([{ key: "1" }, { key: undefined }, { version: undefined }, { version: "1" }, { version: 0 }])("refuses a press without its number or version %#", async (body) => {
    expect(await approve(body)).toMatchObject({ status: 400, json: { error: "invalid" } });
  });

  it("refuses a reason longer than the message can carry", async () => {
    expect((await send(current, "/bookings/ask/reject", { key: randomUUID(), version: 1, reason: "あ".repeat(301) })).status).toBe(400);
    expect((await send(current, "/bookings/ask/reject", { key: randomUUID(), version: 1, reason: 5 })).status).toBe(400);
  });
});

describe("booking and moving", () => {
  const create = (body: Record<string, unknown> = {}) => send(current, "/bookings", { key: randomUUID(), ...booking, ...body });

  it.each([
    ["another booking is there", { start: jst("2027-01-09", "10:30"), customerId: "mao" }, 409, "taken"],
    ["the customer has another booking then", { start: jst("2027-01-09", "10:30") }, 409, "double"],
    ["the shop is closed", { start: jst("2027-01-13", "10:00") }, 400, "closed"],
    ["the treatment would run past closing", { start: jst("2027-01-08", "18:30") }, 400, "closed"],
    ["the time has passed", { start: jst("2027-01-07", "10:00") }, 400, "closed"],
    ["the customer may not book", { customerId: "stopped" }, 409, "blocked"],
    ["the menu is not on offer", { menuIds: ["nothing"] }, 400, "invalid"],
    ["the customer does not exist", { customerId: "nobody" }, 400, "invalid"],
    ["there is no time", { start: "soon" }, 400, "invalid"],
    ["there is no such day", { start: "2027-02-29T01:00:00.000Z" }, 400, "invalid"],
    ["there is no menu", { menuIds: [] }, 400, "invalid"],
    ["one of the menus cannot be read", { menuIds: ["menu-60", "x".repeat(129)] }, 400, "invalid"]
  ])("does not book when %s", async (_name, body, status, error) => {
    current.db.sqlite.exec("INSERT INTO customers (id, display_name, block_status) VALUES ('stopped', 'Stopped', 'blocked')");
    // As if that booking were at another shop: only the customer's own time is taken.
    if (error === "double") current.db.sqlite.exec("DELETE FROM slot_locks");
    const before = count(current, "reservations");
    expect(await create(body)).toMatchObject({ status, json: { error } });
    expect(count(current, "reservations")).toBe(before);
  });

  it("books nothing where it is not clear which chair is meant", async () => {
    current.db.sqlite.exec("INSERT INTO store_resources (id, store_id, name, resource_type) VALUES ('second', 'kyoto', 'Second', 'staff_calendar')");
    expect(await create()).toMatchObject({ status: 400, json: { error: "invalid" } });
  });

  it("keeps the number usable after a refusal, and names the booking it has already made", async () => {
    const key = randomUUID();
    expect(await create({ key, start: jst("2027-01-13", "10:00") })).toMatchObject({ json: { error: "closed" } });
    expect(await create({ key })).toMatchObject({ status: 200, json: { booking: { start: LATER } } });
    // Corrected before it was sent again: the app sees what went in, and compares.
    expect(await create({ key, start: jst("2027-01-08", "17:00"), menuIds: ["menu-15"] })).toMatchObject({ status: 200, json: { booking: { start: LATER, menus: [{ id: "menu-60" }] } } });
    // Moved by somebody else since then.
    current.db.sqlite.prepare("UPDATE reservations SET start_at = ?, version = version + 1 WHERE start_at = ?").run(jst("2027-01-08", "16:00"), LATER);
    expect(await create({ key })).toMatchObject({ status: 200, json: { booking: { start: jst("2027-01-08", "16:00") } } });
    expect(await create({ key, customerId: "mao" })).toMatchObject({ status: 409, json: { error: "done" } });
    expect(count(current, "reservations")).toBe(3);
  });

  it.each([
    ["another booking is there", AT, 409, "taken"], ["the shop is closed", jst("2027-01-13", "10:00"), 400, "closed"], ["it is where it was", jst("2027-01-09", "10:00"), 400, "invalid"],
    ["there is no time", undefined, 400, "invalid"]
  ])("does not move when %s", async (_name, start, status, error) => {
    expect(await send(current, "/bookings/set/move", { key: randomUUID(), version: 1, start })).toMatchObject({ status, json: { error } });
    expect(row(current, "set")).toMatchObject({ version: 1, start_at: jst("2027-01-09", "10:00") });
  });
});

it("refuses a move for good also when it is too late to offer one", async () => {
  const press = { key: randomUUID(), version: 1, start: jst("2027-01-09", "15:00") };
  let isAlone = true, again: Awaited<ReturnType<typeof send>> | undefined;
  const shop: Shop = open(async () => {
    if (!isAlone || count(shop, "reservation_change_operations WHERE status = 'started'") === 0) return;
    isAlone = false;
    vi.setSystemTime(jst("2027-01-09", "10:01"));
    again = await send(shop, "/bookings/set/move", press);
    vi.setSystemTime(NOW);
  });
  await send(shop, "/bookings/set/move", press);
  expect([again?.status, again?.json.error]).toEqual([409, "done"]);
  expect(row(shop, "set")).toEqual({ status: "confirmed", version: 1, start_at: jst("2027-01-09", "10:00") });
});

it("refuses a move for good, even while the first request with that number is still running", async () => {
  const press = { key: randomUUID(), version: 1, start: jst("2027-01-09", "15:00") };
  let isAlone = true, again: Awaited<ReturnType<typeof send>> | undefined;
  const shop: Shop = open(async () => {
    if (!isAlone || count(shop, "reservation_change_operations WHERE status = 'started'") === 0) return;
    isAlone = false;
    // The time is taken only for as long as the second request looks.
    shop.shop.block("minimo", press.start, jst("2027-01-09", "16:00"));
    again = await send(shop, "/bookings/set/move", press);
    shop.db.sqlite.exec("DELETE FROM external_blocks");
  });
  const first = await send(shop, "/bookings/set/move", press);
  expect([again?.status, again?.json.error]).toEqual([409, "taken"]);
  expect([first.status, first.json.error]).toEqual([409, "changed"]);
  expect([row(shop, "set"), messages(shop)]).toEqual([{ status: "confirmed", version: 1, start_at: jst("2027-01-09", "10:00") }, 0]);
});

// Whoever may no longer use the app at all has their devices stopped by the database. This one is only somebody else by now.
it("shows how the booking stands when the person changed in the middle of a change", async () => {
  let calls = 0, shop = open((call) => { calls = call + 1; });
  const press = () => send(shop, "/bookings/set/cancel", { key: randomUUID(), version: 1 }), answers: unknown[] = [];
  await press();
  for (let at = 1; at < calls; at++) {
    shop = open((call, when) => { if (call === at && when === "before") shop.db.sqlite.exec("UPDATE admin_users SET staff_member_id = (SELECT id FROM staff_members LIMIT 1)"); });
    const { status, json } = await press();
    if (status === 403) answers.push([json.error, (json.booking as { status: string } | undefined)?.status]);
  }
  expect(answers.length).toBeGreaterThan(0);
  expect(answers).toEqual(answers.map(() => ["forbidden", "confirmed"]));
});

// The network, the Worker or the database can give up at any point. Whatever was reached, sending the same thing again
// must settle it, and it must have happened once.
describe.each(presses)("%s, cut off", (name, path, body, id, { status }) => {
  it("settles with the same number wherever the first request died", async () => {
    let calls = 0;
    await send(open((call) => { calls = call + 1; }), path, { key: randomUUID(), ...body });
    expect(calls).toBeGreaterThan(5);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let cut = 0; cut < calls; cut++) {
      for (const moment of ["before", "after"] as const) {
        let isCut = false;
        const shop = open((call, when) => { if (!isCut && call === cut && when === moment) { isCut = true; throw new Error("D1_ERROR: cut off"); } });
        const press = { key: randomUUID(), ...body }, total = count(shop, "reservations");
        await send(shop, path, press).catch(() => undefined);
        // Asking by the number tells exactly whether the first request got through.
        expect([cut, moment, (await ask(shop, name, press.key)).done]).toEqual([cut, moment, id ? row(shop, id).version === 2 : count(shop, "reservations") > total]);
        const again = await send(shop, path, press), { id: made } = (again.json.booking ?? {}) as { id: string };
        expect([cut, moment, again.status, (again.json.booking as { status: string } | undefined)?.status]).toEqual([cut, moment, 200, status]);
        expect([messages(shop), count(shop, `audit_logs WHERE target_id = '${made}'`), count(shop, "reservations") - total]).toEqual([1, 1, id ? 0 : 1]);
        if (id) expect(row(shop, id).version).toBe(2);
      }
    }
  }, 60_000);

  it("tells both of two sends of one number the same, whenever the second one comes", async () => {
    let calls = 0;
    await send(open((call) => { calls = call + 1; }), path, { key: randomUUID(), ...body });
    for (let at = 0; at < calls; at++) {
      const press = { key: randomUUID(), ...body };
      let isAlone = true, second: Awaited<ReturnType<typeof send>> | undefined;
      const shop: Shop = open(async (call, when) => {
        if (!isAlone || call !== at || when !== "after") return;
        isAlone = false;
        second = await send(shop, path, press);
      });
      const total = count(shop, "reservations"), first = await send(shop, path, press);
      const said = [first, second].map((response) => (response?.json.booking as { status: string } | undefined)?.status);
      expect([at, first.status, second?.status, ...said]).toEqual([at, 200, 200, status, status]);
      expect([messages(shop), count(shop, "reservations") - total]).toEqual([1, id ? 0 : 1]);
    }
  }, 60_000);

  it("does nothing more from the moment the device is stopped", async () => {
    let calls = 0;
    await send(open((call) => { calls = call + 1; }), path, { key: randomUUID(), ...body });
    for (let stop = 1; stop < calls; stop++) {
      let shop: Shop | undefined, before = -1, left = "";
      shop = open((call, when) => {
        if (call !== stop || when !== "before" || !shop) return;
        before = messages(shop);
        left = records(shop);
        shop.db.sqlite.exec("UPDATE app_devices SET stopped_at = '2027-01-07T03:00:00.000Z' WHERE stopped_at IS NULL");
      });
      const response = await send(shop, path, { key: randomUUID(), ...body });
      expect([stop, messages(shop), records(shop) === left]).toEqual([stop, before, true]);
      if (before === 0) expect(response).toMatchObject({ status: 401, json: { error: "stopped" } });
    }
  }, 60_000);
});
