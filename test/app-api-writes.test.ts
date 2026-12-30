import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAdminCustomerDelete } from "../src/admin/customer-delete";
import { executeAdminCustomerMerge } from "../src/admin/customer-merge";
import { hashRateLimitKey } from "../src/auth/reservation-gate";
import { processDueLineNotificationJobs } from "../src/line/notifications";
import * as sentry from "../src/sentry-helpers";
import { AUTO_COMPLETE_GRACE_MS, autoCompleteReservations } from "../src/reservations/auto-complete";
import { accessToken, anotherOperator, createAppFixture, PERSON, watchDatabase } from "./helpers/app-device";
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
  "reservations", "reservation_services", "customer_visits", "slot_lock_history", "slot_locks", "customer_time_locks", "reservation_change_operations", "idempotency_keys", "audit_logs", "notification_jobs", "calendar_sync_jobs"
].map((table) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));

const booking = { customerId: "hana", storeId: "kyoto", menuIds: ["menu-60"], start: LATER };
const original = jst("2027-01-09", "10:00");
const revision = { version: 1, start: LATER, minutes: 25, menuIds: ["menu-15", "menu-60"] };
/** One press of each button, and what it leaves behind when it worked. */
const presses: [string, string, Record<string, unknown>, string, { status: string; message: string }][] = [
  ["approve", "/bookings/ask/approve", { version: 1 }, "ask", { status: "confirmed", message: "reservation_confirmed" }],
  ["reject", "/bookings/ask/reject", { version: 1, reason: "満席" }, "ask", { status: "rejected", message: "reservation_rejected" }],
  ["revise", "/bookings/set/revise", revision, "set", { status: "confirmed", message: "reservation_time_changed" }],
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

  it("only replays a live successful profile number for its original customer", async () => {
    const key = randomUUID(), { db } = current, path = `/customers/${booking.customerId}/edit`;
    vi.setSystemTime(NOW + 678);
    const save = () => send(current, path, { key, was: { memo: "a memo" }, set: { memo: "new" } });
    const result = await save();
    expect(result.status).toBe(200);
    for (const change of ["status = 'started'", "status = 'failed'", "target_type = 'reservation'", "target_id = NULL", "target_id = 'other'"]) {
      db.sqlite.prepare(`UPDATE idempotency_keys SET ${change} WHERE idempotency_key = ?`).run(`app:profile:${key}`);
      expect(await ask(current, "profile", key)).toEqual({ ok: true, done: false });
      expect((await save()).json.error).toBe(change === "status = 'started'" ? "running" : "done");
      db.sqlite.prepare("UPDATE idempotency_keys SET status = 'succeeded', target_type = 'customer', target_id = ? WHERE idempotency_key = ?")
        .run(booking.customerId, `app:profile:${key}`);
    }
    const reuse = () => send(current, path, { key, was: { memo: "new" }, set: { memo: "later" } });
    vi.setSystemTime(NOW + 86_400_677);
    expect(await ask(current, "profile", key)).toMatchObject({ done: true, notes: { memo: "new" } });
    expect((await reuse()).json).toMatchObject({ notes: { memo: "new" } });
    vi.setSystemTime(NOW + 86_400_678);
    expect(await ask(current, "profile", key)).toEqual({ ok: true, done: false });
    expect(await reuse()).toMatchObject({ status: 200, json: { notes: { memo: "later" } } });
    expect(db.sqlite.prepare("SELECT memo FROM customers WHERE id = ?").get(booking.customerId)).toEqual({ memo: "later" });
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

  it.each([["approve", "ask"], ["reject", "ask"], ["cancel", "set"], ["move", "set"], ["revise", "set"]])("%s refuses what the person was not looking at", async (operation, id) => {
    current.db.sqlite.prepare("UPDATE reservations SET version = 2 WHERE id = ?").run(id);
    const body = { key: randomUUID(), ...revision };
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
    line = vi.fn(() => new Response("{}"));
    current.shop.block("minimo", AT, LATER);
    const { clashes: [first] } = (await approve()).json as { clashes: { id: string }[] };
    expect(await approve()).toMatchObject({ status: 409, json: { error: "overlap", booking: { status: "pending" }, clashes: [{ start: AT, end: LATER, label: "ミニモの予約" }] } });
    current.shop.block("google_calendar", jst("2027-01-08", "10:30"), LATER);
    expect(await approve({ clashes: [first.id] })).toMatchObject({ json: { error: "overlap", clashes: [{ id: first.id }, { label: "Google の予定" }] } });
    expect(line).not.toHaveBeenCalled();
    const both = current.db.sqlite.prepare("SELECT id FROM external_blocks").all() as { id: string }[];
    expect(await approve({ clashes: both.map(({ id }) => id) })).toMatchObject({ status: 200, json: { booking: { status: "confirmed" } } });
  });

  it("refuses both sends of one number when an unseen clash arrives while LINE is answering", async () => {
    const key = randomUUID(), before = records(current);
    let again: Awaited<ReturnType<typeof approve>> | undefined;
    line = async () => {
      current.shop.block("minimo", AT, LATER);
      line = () => new Response("{}");
      again = await approve({ key });
      return new Response("{}");
    };
    const first = await approve({ key });
    expect(first).toMatchObject({ status: 409, json: { error: "overlap", booking: { status: "pending", version: 1 }, clashes: [{ start: AT }] } });
    expect(again).toMatchObject({ status: 409, json: first.json });
    expect(records(current)).toBe(before);
    expect(await ask(current, "approve", key)).toEqual({ ok: true, done: false });
  });

  it("checks for new clashes in the approval write after LINE and returns the whole list", async () => {
    const { db, shop } = current, key = randomUUID(), later = jst("2027-01-08", "10:30");
    shop.block("minimo", AT, LATER);
    const { clashes: [seen] } = (await approve()).json as { clashes: { id: string }[] };
    const before = records(current);
    line = () => {
      const batch = db.batch.bind(db);
      vi.spyOn(db, "batch").mockImplementationOnce((statements) => {
        shop.block("google_calendar", later, LATER);
        return batch(statements);
      });
      return new Response("{}");
    };
    const result = await approve({ key, clashes: [seen.id, "removed"] });
    expect(result).toMatchObject({ status: 409, json: { error: "overlap", booking: { status: "pending" }, clashes: [seen, { start: later, end: LATER, label: "Google の予定" }] } });
    expect(records(current)).toBe(before);
    line = () => new Response("{}");
    const clashes = (result.json.clashes as { id: string }[]).map(({ id }) => id);
    expect(await approve({ key, clashes })).toMatchObject({ status: 200, json: { booking: { status: "confirmed", version: 2 } } });
    expect([messages(current), count(current, "audit_logs WHERE action = 'admin_reservation_approved'")]).toEqual([1, 1]);
  });

  it("skips the approval update itself when the booking version changes during LINE", async () => {
    const { sqlite } = current.db, attempted = vi.fn(() => 1);
    sqlite.function("attempted", attempted);
    sqlite.exec("CREATE TEMP TRIGGER approval BEFORE UPDATE OF status ON reservations WHEN NEW.status = 'confirmed' BEGIN SELECT attempted(); END");
    line = () => {
      sqlite.exec("UPDATE reservations SET version = 2 WHERE id = 'ask'");
      return new Response("{}");
    };
    expect(await approve()).toMatchObject({ status: 409, json: { error: "changed", booking: { status: "pending", version: 2 } } });
    expect(attempted).not.toHaveBeenCalled();
  });

  it("allows a new overlap confined to cleanup", async () => {
    line = () => {
      current.shop.block("google_calendar", jst("2027-01-08", "11:00"), LATER);
      return new Response("{}");
    };
    expect(await approve()).toMatchObject({ status: 200, json: { booking: { status: "confirmed" } } });
  });

  it("ignores cancelled blocks, other chairs and blocks ending at the start during approval", async () => {
    line = () => {
      const { db, shop } = current;
      shop.block("minimo", AT, LATER);
      db.sqlite.exec(`
        INSERT INTO store_resources (id,store_id,name) SELECT 'other',store_id,'other' FROM external_blocks;
        UPDATE external_blocks SET resource_id='other';
      `);
      shop.block("google_calendar", AT, LATER);
      db.sqlite.exec("UPDATE external_blocks SET status='cancelled' WHERE source='google_calendar'");
      shop.block("minimo", jst("2027-01-08", "09:00"), AT);
      return new Response("{}");
    };
    expect((await approve()).status).toBe(200);
  });

  it("keeps the deadline ahead of a new clash when the hold expires during LINE", async () => {
    const before = records(current);
    line = () => {
      current.shop.block("minimo", AT, LATER);
      vi.setSystemTime("2027-01-08T00:00:00.000Z");
      return new Response("{}");
    };
    expect(await approve()).toMatchObject({ status: 409, json: { error: "done", booking: { status: "pending" } } });
    expect(records(current)).toBe(before);
  });

  it("still allows the web admin to approve despite a clash arriving during LINE", async () => {
    const { phone, shop } = current;
    line = () => {
      shop.block("minimo", AT, LATER);
      return new Response("{}");
    };
    const token = accessToken("", { common_name: undefined, email: PERSON, sub: "operator-sub" });
    const response = await phone.app.request("/api/admin/reservations/ask/approve", {
      method: "POST", headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": token },
      body: JSON.stringify({ idempotencyKey: randomUUID(), expectedVersion: 1 })
    }, phone.bindings);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, status: "confirmed" });
    expect(count(current, "external_blocks")).toBe(1);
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

describe("revising a booking", () => {
  const revise = (body: Record<string, unknown> = {}, id = "set") =>
    send(current, `/bookings/${id}/revise`, { key: randomUUID(), ...revision, ...body });

  beforeEach(() => {
    current.db.sqlite.exec("INSERT INTO customers (id, display_name) VALUES ('second', 'second')");
  });

  const beforeEdit = (interrupt: () => void) => {
    const { db } = current, batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation((statements) => {
      if (statements.some((statement) => String(Reflect.get(statement, "sql")).includes("admin_reservation_edited"))) interrupt();
      return batch(statements);
    });
  };

  it("changes all three together and uses the request clock for the edit and notification availability", async () => {
    const { db } = current, now = new Date(NOW).toISOString();
    beforeEdit(() => vi.setSystemTime(NOW + 60_000));
    const result = await revise();
    expect(result).toMatchObject({ status: 200, json: { tell: "line", booking: {
      id: "set", start: LATER, end: jst("2027-01-08", "15:25"), release: jst("2027-01-08", "15:30"),
      version: 2, menus: [{ id: "menu-15", name: "Head" }, { id: "menu-60", name: "Body" }]
    } } });
    expect(db.sqlite.prepare("SELECT service_id, duration_minutes, updated_at FROM reservations WHERE id = 'set'").get())
      .toEqual({ service_id: "menu-15", duration_minutes: 30, updated_at: now });
    expect(db.sqlite.prepare("SELECT duration_minutes FROM reservation_services WHERE reservation_id = 'set' ORDER BY display_order").all())
      .toEqual([{ duration_minutes: 15 }, { duration_minutes: 60 }]);
    for (const table of ["slot_locks", "customer_time_locks"]) {
      expect(db.sqlite.prepare(`SELECT COUNT(*) AS n, MIN(slot_at) AS start, MAX(slot_at) AS last FROM ${table} WHERE owner_id = 'set'`).get())
        .toEqual({ n: 6, start: LATER, last: jst("2027-01-08", "15:25") });
    }
    for (const [table, n] of [
      ["slot_locks WHERE owner_id = 'set'", 6], ["customer_time_locks WHERE owner_id = 'set'", 6],
      ["slot_lock_history", 19], ["reservation_services WHERE reservation_id = 'set'", 2],
      ["idempotency_keys", 1], ["audit_logs", 1]
    ]) expect(count(current, `${table} ${String(table).includes("WHERE") ? "AND" : "WHERE"} created_at = '${now}'`), String(table)).toBe(n);
    expect(db.sqlite.prepare("SELECT available_at, updated_at FROM notification_jobs").get()).toEqual({ available_at: now, updated_at: now });
    expect(db.sqlite.prepare("SELECT available_at, created_at, updated_at FROM calendar_sync_jobs").all())
      .toEqual([{ available_at: now, created_at: "2027-01-07 03:00:00", updated_at: now }]);
    expect(db.sqlite.prepare("SELECT action, metadata_json FROM audit_logs").get()).toEqual({
      action: "admin_reservation_edited", metadata_json: JSON.stringify({
        previousServices: ["menu-60"], nextServices: revision.menuIds, previousStartAt: original, nextStartAt: LATER,
        previousMinutes: 60, nextMinutes: 25, previousVersion: 1, version: 2, notify: true, deviceId: "device-1"
      })
    });
    expect(count(current, "calendar_sync_jobs WHERE dedupe_key = 'reservation:set:google:upsert:revision:2'")).toBe(1);
    expect(count(current, "notification_jobs WHERE dedupe_key = 'reservation:set:template:reservation_time_changed:revision:2'")).toBe(1);
    expect(count(current, "calendar_sync_jobs JOIN notification_jobs USING (id)")).toBe(0);
  });

  it("orders an edit before a later SQLite notification in the same second", async () => {
    const { sqlite } = current.db;
    expect((await revise()).status).toBe(200);
    sqlite.exec(`INSERT INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, created_at)
      SELECT 'later', 'later', 'reservation_reminder', recipient_type, recipient_id, reservation_id, 'queued', datetime(created_at)
      FROM notification_jobs WHERE template_key = 'reservation_time_changed'`);
    expect(sqlite.prepare("SELECT template_key FROM notification_jobs ORDER BY created_at, rowid").all())
      .toEqual([{ template_key: "reservation_time_changed" }, { template_key: "reservation_reminder" }]);
  });

  it("signals both queues when the edit committed but the batch response was lost", async () => {
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    const { db, phone } = current, batch = db.batch.bind(db);
    const google = vi.fn(), line = vi.fn();
    phone.bindings.GOOGLE_SYNC_QUEUE = { send: google } as unknown as Queue;
    phone.bindings.LINE_NOTIFICATION_QUEUE = { send: line } as unknown as Queue;
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      const result = await batch(statements);
      if (statements.some((statement) => String(Reflect.get(statement, "sql")).includes("admin_reservation_edited"))) throw new Error("D1_ERROR: cut off");
      return result;
    });
    expect(await revise()).toMatchObject({ status: 200, json: { tell: "line", booking: { version: 2 } } });
    expect(google).toHaveBeenCalledWith({ type: "google_sync_job_available" });
    expect(line).toHaveBeenCalledWith({ type: "line_notification_job_available" });
    expect(capture).not.toHaveBeenCalled();
  });

  it("moves a booking without LINE without queuing a message", async () => {
    current.db.sqlite.exec("UPDATE reservations SET line_identity_id = NULL WHERE id = 'set'");
    expect(await revise()).toMatchObject({ status: 200, json: { tell: "none" } });
    expect(messages(current)).toBe(0);
  });

  it("keeps time and locks untouched on a menu-only edit and preserves snapshots on a length-only edit", async () => {
    const { sqlite } = current.db;
    sqlite.exec(`
      UPDATE services SET active = 0 WHERE id = 'menu-60';
      CREATE TEMP TRIGGER kept BEFORE UPDATE OF start_at, end_at, duration_minutes ON reservations BEGIN SELECT RAISE(ABORT, 'time'); END;
    `);
    current.shop.block("minimo", original, jst("2027-01-09", "10:30"));
    expect(await revise({ start: original, minutes: 60 })).toMatchObject({ status: 200, json: { tell: "none", booking: { version: 2 } } });
    expect(count(current, "slot_lock_history")).toBe(0);
    sqlite.exec("DROP TRIGGER kept; DELETE FROM external_blocks; UPDATE services SET name = 'new';");
    expect(await revise({ version: 2, start: original, minutes: 5 })).toMatchObject({
      status: 200, json: { tell: "none", booking: { release: jst("2027-01-09", "10:10"), menus: [{ name: "Head" }, { name: "Body" }] } }
    });
    expect(messages(current)).toBe(0);
  });

  it("uses the first booking or revision's own notice on replay, also after later moves", async () => {
    const createKey = randomUUID(), quiet = randomUUID(), loud = randomUUID(), noMove = randomUUID();
    current.phone.bindings.ENVIRONMENT = "production";
    expect((await revise()).json.error).toBe("off");
    const create = (value: unknown) => send(current, "/bookings", { ...booking, key: createKey, quiet: value });
    expect(await create("true")).toMatchObject({ status: 400, json: { error: "invalid" } });
    const created = await create(true);
    expect(created).toMatchObject({ status: 200, json: { tell: "none" } });
    expect((await create(false)).json).toEqual(created.json);
    expect(await ask(current, "create", createKey)).toMatchObject({ done: true, tell: "none" });
    current.phone.bindings.ENVIRONMENT = "staging";
    const id = (created.json.booking as { id: string }).id;
    expect((await revise({ key: quiet, start: AT, quiet: true })).json.error).toBe("taken");
    expect(await revise({ key: quiet, start: jst("2027-01-08", "16:05"), quiet: true }, id)).toMatchObject({ status: 200, json: { tell: "none" } });
    expect(messages(current)).toBe(0);
    current.shop.quota(190);
    expect((await revise({ key: loud, version: 2, quiet: false }, id)).json.tell).toBe("unlikely");
    expect((await revise({ key: noMove, version: 3, minutes: 30 }, id)).json.tell).toBe("none");
    expect((await revise({ key: quiet }, id)).json).toMatchObject({ tell: "none", booking: { version: 4 } });
    expect((await revise({ key: loud, quiet: true }, id)).json.tell).toBe("unlikely");
    expect((await revise({ key: loud })).json.error).toBe("done");
    expect(messages(current)).toBe(1);
    current.phone.bindings.ENVIRONMENT = "production";
    for (const [key, tell] of [[quiet, "none"], [loud, "unlikely"], [noMove, "none"]]) {
      expect(await ask(current, "revise", key)).toMatchObject({ done: true, tell, booking: { id, version: 4 } });
    }
  });

  it("supersedes pending confirmations and moves only when queuing a replacement", async () => {
    const { sqlite } = current.db;
    sqlite.exec(`INSERT INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status)
      SELECT 'old', 'old', 'reservation_confirmed', 'customer', customer_id, id, 'retryable' FROM reservations WHERE id = 'set'`);
    expect((await revise({ start: original })).status).toBe(200);
    expect(count(current, "notification_jobs WHERE status = 'retryable'")).toBe(1);
    expect((await revise({ version: 2, quiet: true })).json.tell).toBe("none");
    expect(count(current, "notification_jobs WHERE status = 'retryable'")).toBe(1);
    expect((await revise({ version: 3, start: original })).status).toBe(200);
    expect(count(current, "notification_jobs WHERE status = 'succeeded'")).toBe(1);
    expect((await revise({ version: 4, quiet: true })).json.tell).toBe("none");
    expect(count(current, "notification_jobs WHERE last_error = 'superseded_by_reservation_state'")).toBe(1);
    expect(count(current, "notification_jobs WHERE status = 'queued' AND template_key = 'reservation_time_changed'")).toBe(1);
    expect((await revise({ version: 5, start: original })).status).toBe(200);
    expect(count(current, "notification_jobs WHERE last_error = 'superseded_by_reservation_state'")).toBe(2);
  });

  it("records delivery when another move commits during the LINE push", async () => {
    expect((await revise()).status).toBe(200);
    const { sqlite } = current.db;
    const { id } = sqlite.prepare("SELECT id FROM notification_jobs").get()!;
    let status;
    await processDueLineNotificationJobs({
      db: current.phone.bindings.DB, env: { LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "token", ENVIRONMENT: "production" }, maxJobs: 1,
      fetcher: async () => {
        status = (await revise({ version: 2, start: original })).status;
        return Response.json({ sentMessages: [{ id: "sent" }] });
      }
    });
    expect(status).toBe(200);
    expect(sqlite.prepare("SELECT status, sent_count FROM notification_logs WHERE notification_job_id = ?").get(id))
      .toEqual({ status: "succeeded", sent_count: 1 });
    expect(count(current, "notification_jobs WHERE status = 'queued'")).toBe(1);
  });

  it("refuses missing, malformed, unchanged or unavailable choices without saving a number", async () => {
    const { sqlite } = current.db;
    sqlite.exec(`
      INSERT INTO stores(id,name) VALUES ('other','other');
      INSERT INTO services(id, store_id, name, duration_minutes) VALUES ('elsewhere','other','other',5);
      UPDATE services SET active = 0 WHERE id = 'menu-15';
    `);
    const before = records(current);
    for (const bad of [
      { key: "bad" }, { version: 0 }, { version: 1.5 }, { storeId: "other" }, { customerId: "other" }, { quiet: null },
      { minutes: undefined }, { minutes: 0 }, { minutes: "5" }, { minutes: 6 }, { minutes: 240 },
      { start: undefined }, { start: "2027-02-29T01:00:00.000Z" }, { start: jst("2027-01-08", "15:01") },
      { menuIds: [] }, { menuIds: ["menu-60", "menu-60"] }, { menuIds: ["menu-60", null] }, { menuIds: ["elsewhere"] },
      { menuIds: ["menu-15"] }, { menuIds: ["missing"] }, { start: original, minutes: 60 }
    ]) expect(await revise({ menuIds: ["menu-60"], ...bad }), JSON.stringify(bad)).toMatchObject({ status: 400, json: { error: "invalid" } });
    expect(records(current)).toBe(before);
  });

  it("accepts 12 ordered menus, the manual maximum and a legacy menu at a five-minute start", async () => {
    const { db, shop } = current, ids = Array.from({ length: 13 }, (_, i) => `choice${i}`);
    for (const id of ids) db.sqlite.prepare("INSERT INTO services(id, store_id, name, duration_minutes) VALUES (?, ?, ?, 5)").run(id, booking.storeId, id);
    const start = jst("2027-01-10", "14:05");
    shop.book({ id: "old", start, minutes: 5 });
    db.sqlite.exec("UPDATE services SET active = 0 WHERE id = 'menu-60'");
    expect((await revise({ start, menuIds: ids }, "old")).status).toBe(400);
    expect(await revise({ start, menuIds: ["menu-60", ...ids.slice(0, 11)], minutes: 235 }, "old"))
      .toMatchObject({ status: 200, json: { tell: "none", booking: { release: jst("2027-01-10", "18:05") } } });
    expect(messages(current)).toBe(0);
  });

  it("counts a combined treatment once and keeps the entered minutes", async () => {
    const menuIds = [`service_${booking.storeId}_hair_removal_full_60`, `service_${booking.storeId}_facial_photo_30`];
    current.db.sqlite.prepare("UPDATE services SET duration_minutes = 235 WHERE id = ?").run(menuIds[0]);
    expect((await revise({ menuIds: [...menuIds, "menu-15"] })).status).toBe(400);
    expect(await revise({ menuIds })).toMatchObject({ status: 200, json: { booking: { end: jst("2027-01-08", "15:25") } } });
  });

  it("fits treatment and cleanup in one interval, and requires both starts still ahead", async () => {
    const start = jst("2027-01-08", "12:30");
    expect((await revise({}, "ask")).json.error).toBe("done");
    expect((await revise({ start: new Date(NOW).toISOString() })).json.error).toBe("closed");
    expect((await revise({ start, minutes: 90 })).json.error).toBe("closed");
    current.db.sqlite.exec("UPDATE store_business_hours SET closes_at = '12:59' WHERE closes_at = '13:00'");
    expect((await revise({ start })).json.error).toBe("closed");
    current.db.sqlite.exec("UPDATE store_business_hours SET closes_at = '13:00' WHERE closes_at = '12:59'");
    expect((await revise({ start })).status).toBe(200);
    vi.setSystemTime(start);
    expect((await revise({ version: 2 })).json.error).toBe("done");
  });

  it("moves the same menus for 75 minutes after their standard durations grow past 235", async () => {
    expect((await revise({ start: original, minutes: 75 })).status).toBe(200);
    current.db.sqlite.exec("UPDATE services SET duration_minutes = 225 WHERE id = 'menu-60'");
    expect(await revise({ version: 2, minutes: 75 })).toMatchObject({
      status: 200, json: { booking: { start: LATER, end: jst("2027-01-08", "16:15"), release: jst("2027-01-08", "16:20") } }
    });
    expect(current.db.sqlite.prepare("SELECT duration_minutes FROM reservation_services WHERE reservation_id = 'set' ORDER BY display_order").all())
      .toEqual([{ duration_minutes: 15 }, { duration_minutes: 60 }]);
  });

  it("uses the person's minutes even if a menu duration changes at commit", async () => {
    beforeEdit(() => current.db.sqlite.exec("UPDATE services SET duration_minutes = 45 WHERE id = 'menu-15'"));
    expect(await revise()).toMatchObject({ status: 200, json: { booking: { end: jst("2027-01-08", "15:25") } } });
    expect(count(current, "reservation_services WHERE reservation_id='set' AND duration_minutes=45")).toBe(1);
  });

  it("does not save a version the app cannot send back", async () => {
    current.db.sqlite.prepare("UPDATE reservations SET version = ? WHERE id='set'").run(Number.MAX_SAFE_INTEGER);
    const before = records(current);
    expect((await revise({ version: Number.MAX_SAFE_INTEGER })).status).toBe(500);
    expect(records(current)).toBe(before);
  });

  it("keeps only the operator's successful unexpired number and does not extend it", async () => {
    const key = randomUUID(), { sqlite } = current.db;
    vi.setSystemTime(NOW + 900);
    await revise({ key });
    const { request_hash } = sqlite.prepare("SELECT request_hash FROM idempotency_keys").get() as { request_hash: string };
    for (const field of ["target_type = 'customer'", "status = 'failed'", "request_hash = 'another'"]) {
      sqlite.exec(`UPDATE idempotency_keys SET ${field}`);
      expect(await ask(current, "revise", key)).toEqual({ ok: true, done: false });
      expect((await revise({ key })).json.error).toBe("done");
      sqlite.prepare("UPDATE idempotency_keys SET target_type='reservation',status='succeeded',request_hash=?").run(request_hash);
    }
    sqlite.exec("UPDATE idempotency_keys SET status = 'started'");
    expect((await revise({ key })).json.error).toBe("running");
    sqlite.exec("UPDATE idempotency_keys SET status = 'succeeded'");
    vi.setSystemTime(NOW + 86_400_899);
    expect((await ask(current, "revise", key)).done).toBe(true);
    expect((await revise({ key })).status).toBe(200);
    vi.setSystemTime(NOW + 86_400_900);
    expect((await ask(current, "revise", key)).done).toBe(false);
    expect(await revise({ key, version: 2, minutes: 35 })).toMatchObject({ status: 200, json: { tell: "none", booking: { version: 3 } } });
    expect(count(current, "idempotency_keys WHERE idempotency_key LIKE 'app:revise:%'")).toBe(1);
  });

  it("requires a signed request and the usual write allowance", async () => {
    expect((await current.phone.send("POST", "/bookings/set/revise", { ...revision, key: randomUUID() }, { proof: null })).status).toBe(401);
    const hash = await hashRateLimitKey("admin_mutation", "operator");
    const insert = current.db.sqlite.prepare("INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at) VALUES (?, 'admin_mutation', ?, ?)");
    for (let i = 0; i < 300; i++) insert.run(String(i), hash, new Date(NOW).toISOString());
    expect(await revise()).toMatchObject({ status: 429, json: { error: "wait" } });
    expect(await send(current, "/blocks/block/revise", { key: randomUUID() })).toMatchObject({ status: 429, json: { error: "wait" } });
  });

  it.each([
    ["version", "UPDATE reservations SET version = 2 WHERE id = 'set'", "changed"],
    ["status", "UPDATE reservations SET status = 'cancelled_by_admin' WHERE id = 'set'", "changed"],
    ["arrival", "UPDATE reservations SET checked_in_at = start_at WHERE id = 'set'", "changed"],
    ["start", "UPDATE reservations SET start_at = '2027-01-01T00:00:00.000Z' WHERE id = 'set'", "changed"],
    ["end", "UPDATE reservations SET end_at = '2027-01-10T00:00:00.000Z' WHERE id = 'set'", "changed"],
    ["chair", "INSERT INTO store_resources (id, store_id, name) SELECT 'other', store_id, 'other' FROM reservations WHERE id='set'; UPDATE reservations SET resource_id='other' WHERE id='set'", "changed"],
    ["customer", "UPDATE reservations SET customer_id = 'second' WHERE id = 'set'", "changed"],
    ["LINE", "UPDATE reservations SET line_identity_id = NULL WHERE id = 'set'", "changed"],
    ["link", "UPDATE line_identities SET customer_id = 'second'", "changed"],
    ["primary", "UPDATE reservations SET service_id = 'menu-15' WHERE id = 'set'", "changed"],
    ["menus", "DELETE FROM reservation_services WHERE reservation_id = 'set'", "changed"],
    ["name", "UPDATE services SET name = 'new' WHERE id = 'menu-15'", "changed"],
    ["combined duration", "UPDATE services SET duration_minutes = 200 WHERE id = 'menu-15'", "changed"],
    ["availability", "UPDATE services SET active = 0 WHERE id = 'menu-15'", "changed"],
    ["archive", "UPDATE customers SET archived_at = '2027-01-01' WHERE id = (SELECT customer_id FROM reservations WHERE id = 'set')", "blocked"],
    ["merge", "UPDATE customers SET merged_into_id = 'second' WHERE id = (SELECT customer_id FROM reservations WHERE id = 'set')", "blocked"],
    ["block", "UPDATE customers SET block_status = 'blocked' WHERE id = (SELECT customer_id FROM reservations WHERE id = 'set')", "blocked"],
    ["blocked phone", "UPDATE customers SET phone_hash='shared'; UPDATE customers SET block_status='blocked' WHERE id='second'", "blocked"],
    ["hours", "UPDATE store_business_hours SET active = 0", "closed"],
    ["weekday", "DELETE FROM store_business_hours WHERE weekday = 5", "closed"],
    ["opening", "UPDATE store_business_hours SET opens_at = '15:05' WHERE opens_at = '14:00'", "closed"],
    ["closing", "UPDATE store_business_hours SET closes_at = '15:29' WHERE closes_at = '19:00'", "closed"],
    ["device", "UPDATE app_devices SET stopped_at = '2027-01-07T03:00:00.000Z'", "stopped"],
    ["role", "UPDATE admin_users SET role = 'owner' WHERE id = 'operator'", "stopped"],
    ["active user", "UPDATE admin_users SET active = 0 WHERE id = 'operator'", "stopped"],
    ["assignment", "UPDATE admin_users SET staff_member_id = (SELECT id FROM staff_members LIMIT 1) WHERE id = 'operator'", "forbidden"]
  ])("rechecks %s inside the edit", async (field, change, error) => {
    const { sqlite } = current.db;
    if (field === "customer") sqlite.exec("UPDATE reservations SET line_identity_id = NULL WHERE id = 'set'");
    let before = "";
    beforeEdit(() => { sqlite.exec(change); before = records(current); });
    const result = await revise();
    expect(result.json.error).toBe(error);
    if (error === "changed") expect(result.json.booking).toMatchObject({ id: "set" });
    expect(records(current)).toBe(before);
  });

  it.each([
    ["chair", "taken"], ["minimo", "taken"], ["google_calendar", "taken"], ["closure", "closed"],
    ["customer", "double"], ["phone", "double"]
  ])("checks the last five minutes on extension against a new %s", async (kind, error) => {
    const { db, shop } = current, at = jst("2027-01-09", "11:10"), end = jst("2027-01-09", "11:15");
    let before = "";
    beforeEdit(() => {
      if (kind === "chair") shop.book({ start: at, minutes: 5, customer: "second" });
      else if (kind === "closure") shop.close(at, end, null);
      else if (kind === "customer" || kind === "phone") {
        shop.book({ id: "other", start: at, minutes: 5, customer: kind === "phone" ? "second" : booking.customerId });
        db.sqlite.exec(`
          INSERT INTO stores (id, name) VALUES ('other','other');
          INSERT INTO store_resources (id, store_id, name) VALUES ('other','other','other');
          INSERT INTO services (id, store_id, name, duration_minutes) VALUES ('other','other','other',5);
          UPDATE reservations SET store_id='other', resource_id='other', service_id='other' WHERE id='other';
          UPDATE slot_locks SET store_id='other', resource_id='other' WHERE owner_id='other';
        `);
        if (kind === "phone") db.sqlite.exec("UPDATE customers SET phone_hash='shared'; UPDATE customer_time_locks SET phone_hash='shared' WHERE owner_id='other'");
      } else shop.block(kind, at, end);
      before = records(current);
    });
    expect((await revise({ start: original, menuIds: ["menu-60"], minutes: 70 })).json.error).toBe(error);
    expect(records(current)).toBe(before);
  });

  it.each([
    "UPDATE ON reservations", "INSERT ON audit_logs", "INSERT ON reservation_services WHEN NEW.display_order=1",
    "INSERT ON slot_locks WHEN NEW.slot_at='2027-01-08T06:25:00.000Z'",
    "INSERT ON customer_time_locks WHEN NEW.slot_at='2027-01-08T06:25:00.000Z'",
    "INSERT ON notification_jobs", "INSERT ON calendar_sync_jobs", "UPDATE ON idempotency_keys"
  ])("rolls back on a missed %s", async (operation) => {
    const before = records(current);
    current.db.sqlite.exec(`CREATE TEMP TRIGGER missed BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    expect((await revise()).status).toBe(409);
    expect(records(current)).toBe(before);
  });

  it.each([
    "slot_lock_history WHEN NEW.action='released'", "slot_lock_history WHEN NEW.action='created' AND NEW.new_slot_at='2027-01-08T06:25:00.000Z'",
    "reservation_services WHEN NEW.display_order=1", "audit_logs", "calendar_sync_jobs", "notification_jobs"
  ])("leaves nothing behind on failed %s", async (table) => {
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure").mockImplementation(() => {});
    const before = records(current);
    current.db.sqlite.exec(`CREATE TEMP TRIGGER interrupted BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    expect((await revise()).status).toBe(500);
    expect(records(current)).toBe(before);
    expect(capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("interrupted") }),
      expect.objectContaining({ component: "reservation-menu-change", op: "batch_write_failed" }));
  });
});

describe("visit writes", () => {
  const admin = { id: "operator", email: PERSON, role: "system_admin", staff_member_id: null, store_id: null } as const;
  const start = NOW - 60 * 60_000, iso = (time: number) => new Date(time).toISOString();
  const complete = { version: 1, feeVersion: 1, action: "complete" };
  const absent = { ...complete, action: "no-show" };
  const restore = { version: 2, feeVersion: 2, action: "restore-completed" };
  const receive = { version: 2, feeVersion: 2, unpaidAt: iso(NOW) };
  const post = (path: string, fields: Record<string, unknown>, id = "visit") =>
    send(current, `/bookings/${id}/${path}`, { key: randomUUID(), ...fields });
  const mark = (fields: Record<string, unknown>) => post("attendance", fields);
  const note = (visitId: unknown) => ({ version: 2, visitId, expected: null, note: " private-note " });
  const undo = (receiptId: unknown) => ({ version: 2, feeVersion: 3, receiptId });
  const beforeWrite = (act: () => unknown) => {
    const { db } = current, batch = db.batch.bind(db);
    const spy = vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      if (statements.some((statement) => String(Reflect.get(statement, "sql")).includes("INSERT INTO idempotency_keys"))) {
        spy.mockRestore();
        await act();
      }
      return batch(statements);
    });
  };

  const otherStore = `INSERT INTO services (id, store_id, name, duration_minutes)
    SELECT 'other-menu', id, 'other', 60 FROM stores WHERE id!=(SELECT store_id FROM reservations WHERE id='visit') LIMIT 1;
    UPDATE reservations SET (store_id, service_id, resource_id) = (
    SELECT s.store_id, s.id, r.id FROM services s JOIN store_resources r ON r.store_id=s.store_id
    WHERE s.store_id != reservations.store_id LIMIT 1) WHERE id='visit'`;
  const otherCustomer = "UPDATE reservations SET customer_id=(SELECT id FROM customers WHERE id!=reservations.customer_id LIMIT 1) WHERE id='visit'";
  const auditFee = `INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json)
    VALUES ('web', 'staff', 'operator', 'reservation.cancellation_fee_update', 'reservation', 'visit', '{"unpaid":true}')`;
  const race = (sql: string) => {
    let winner = "";
    beforeWrite(() => {
      current.db.sqlite.exec(sql);
      winner = records(current);
    });
    return () => expect(records(current)).toBe(winner);
  };

  beforeEach(() => {
    current.shop.book({ id: "visit", start: iso(start), minutes: 60, checkedIn: iso(start) });
  });

  it("keeps both locks until treatment ends, then records the visit by the request clock", async () => {
    const { sqlite } = current.db;
    vi.setSystemTime(start - 1000);
    const before = records(current);
    for (const fields of [absent, complete]) expect(await mark(fields)).toMatchObject({ status: 400, json: { error: "closed" } });
    for (const at of [start, NOW - 1]) {
      vi.setSystemTime(at);
      expect(await mark(complete)).toMatchObject({ status: 400, json: { error: "closed" } });
    }
    expect(records(current)).toBe(before);
    for (const table of ["slot_locks", "customer_time_locks"]) expect(count(current, `${table} WHERE owner_id='visit'`)).toBe(13);
    vi.setSystemTime(NOW);
    beforeWrite(() => vi.setSystemTime(NOW + 10_000));
    const result = await mark(complete);
    expect(result).toMatchObject({ status: 200, json: {
      booking: { id: "visit", status: "visited", version: 2 }, attendance: "completed", appliedVersion: 2,
      visitId: expect.any(String), tell: "none", fee: { version: 1, state: "none" }
    } });
    for (const table of ["slot_locks", "customer_time_locks"]) expect(count(current, `${table} WHERE owner_id='visit'`)).toBe(0);
    for (const [table, n] of [["slot_lock_history", 13], ["customer_visits", 1], ["audit_logs", 1], ["idempotency_keys", 1]]) {
      expect(sqlite.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last FROM ${table}`).get())
        .toEqual({ n, first: iso(NOW), last: iso(NOW) });
    }
    expect(sqlite.prepare("SELECT completed_at, updated_at FROM reservations WHERE id='visit'").get())
      .toEqual({ completed_at: iso(NOW), updated_at: iso(NOW) });
    expect(sqlite.prepare("SELECT action, actor_id, json_extract(metadata_json,'$.previousStatus') AS was FROM audit_logs").get())
      .toEqual({ action: "admin_reservation_complete", actor_id: "operator", was: "checked_in" });
    expect(sqlite.prepare("SELECT visited_at, recorded_by, visit_source FROM customer_visits").get())
      .toEqual({ visited_at: iso(start), recorded_by: "operator", visit_source: "phone_admin_completed" });
  });

  it("releases at the start for no-show but restores only at the end, creating the missing visit", async () => {
    vi.setSystemTime(start);
    expect(await mark(absent)).toMatchObject({ status: 200, json: { visitId: null, fee: { unpaidAt: iso(start) } } });
    for (const table of ["slot_locks", "customer_time_locks"]) expect(count(current, `${table} WHERE owner_id='visit'`)).toBe(0);
    vi.setSystemTime(NOW - 1);
    expect(await mark(restore)).toMatchObject({ status: 400, json: { error: "closed" } });
    expect(count(current, "customer_visits")).toBe(0);
    vi.setSystemTime(NOW);
    expect(await mark(restore)).toMatchObject({ status: 200, json: { visitId: expect.any(String), fee: { state: "none", unpaidAt: null } } });
    expect(count(current, "customer_visits")).toBe(1);
  });

  it("voids and restores the same note and recorder, and reopens a received fee on a new no-show", async () => {
    const { db, phone } = current, { sqlite } = db;
    const key = randomUUID(), { visitId } = (await mark({ ...complete, key })).json;
    const save = { ...note(visitId), key: randomUUID() };
    expect(await post("visit-note", save)).toMatchObject({ status: 200, json: { bookingId: "visit", visitId, noteVersion: 2 } });
    const correct = { action: "correct-no-show", version: 2, feeVersion: 1 };
    expect(await mark(correct)).toMatchObject({ status: 200, json: { attendance: "no_show", visitId: null, fee: { version: 2, unpaidAt: iso(NOW) } } });
    expect(sqlite.prepare("SELECT status, voided_by, voided_at, void_reason FROM customer_visits").get())
      .toEqual({ status: "voided", voided_by: "operator", voided_at: iso(NOW), void_reason: "reservation_corrected_to_no_show" });
    expect((await phone.send("GET", "/bookings/visit")).json).toMatchObject({ canWriteNote: false, visit: null });
    const hidden = { ok: true, bookingId: "visit", visitId: null, noteVersion: null };
    expect(await ask(current, "visit_note", save.key)).toEqual({ ...hidden, done: true });
    expect((await post("visit-note", save)).json).toEqual(hidden);
    expect(await post("visit-note", { ...note(visitId), version: 3 })).toMatchObject({ status: 409, json: { error: "no_visit" } });
    const received = await post("receive", { ...receive, version: 3 });
    expect(received).toMatchObject({ status: 200, json: { fee: { state: "received", version: 3, receivedAt: iso(NOW), unpaidAt: null } } });
    const other = anotherOperator(db);
    const restored = await phone.send("POST", "/bookings/visit/attendance", { ...restore, key: randomUUID(), version: 3, feeVersion: 3 }, other);
    expect(restored).toMatchObject({ status: 200, json: { visitId, attendance: "completed", fee: { state: "none", version: 4 } } });
    expect(await ask(current, "visit_note", save.key)).toEqual({ ok: true, done: true, bookingId: "visit", visitId, noteVersion: 2 });
    expect(sqlite.prepare("SELECT * FROM customer_visits").all()).toMatchObject([{
      id: visitId, recorded_by: "operator", visited_at: iso(start), treatment_notes: "private-note",
      status: "valid", voided_by: null, voided_at: null, void_reason: null
    }]);
    vi.setSystemTime(NOW + 1000);
    expect(await mark({ ...correct, version: 4, feeVersion: 4 })).toMatchObject({
      status: 200, json: { fee: { state: "unpaid", version: 5, unpaidAt: iso(NOW + 1000), receivedAt: null } }
    });
    expect(await ask(current, "attendance", key)).toMatchObject({ done: true, appliedVersion: 2, booking: { version: 5 }, attendance: "no_show", tell: "none" });
    expect(await post("undo-receipt", undo(received.json.receiptId))).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    expect([messages(current), count(current, "calendar_sync_jobs")]).toEqual([0, 0]);
    expect(sqlite.prepare("SELECT action FROM audit_logs WHERE actor_type='staff' AND json_extract(metadata_json,'$.deviceId') IS NOT NULL ORDER BY rowid").all().map((r) => r.action))
      .toEqual(["admin_reservation_complete", "customer.visit_notes_update", "admin_reservation_correct_no_show",
        "reservation.cancellation_fee_update", "admin_reservation_restore_completed", "admin_reservation_correct_no_show"]);
    for (const table of ["idempotency_keys", "audit_logs"]) expect(JSON.stringify(sqlite.prepare(`SELECT * FROM ${table}`).all())).not.toContain("private-note");
  });

  it("does not offer a second visit or fail with a duplicate when a visit arrives before completion", async () => {
    const unchanged = race(`INSERT INTO customer_visits (id, customer_id, reservation_id, store_id, visited_at, visit_source, recorded_by)
      SELECT 'v', customer_id, id, store_id, start_at, 'reservation_completed', 'test' FROM reservations WHERE id='visit'`);
    expect(await mark(complete)).toMatchObject({ status: 409, json: { error: "changed" } });
    unchanged();
    expect((await current.phone.send("GET", "/bookings/visit")).json.attendanceActions).not.toContain("complete");
  });

  it("allows a historical completion with no visit, but rolls back when a visible visit went missing", async () => {
    await mark(complete);
    const correct = { ...complete, version: 2, action: "correct-no-show" };
    const unchanged = race("DELETE FROM customer_visits");
    expect(await mark(correct)).toMatchObject({ status: 409, json: { error: "changed" } });
    unchanged();
    expect(await mark(correct)).toMatchObject({ status: 200, json: { attendance: "no_show", fee: { state: "unpaid" } } });
  });

  it.each([
    ["customer", "customer_id=(SELECT id FROM customers WHERE id!=customer_visits.customer_id LIMIT 1)"],
    ["store", "store_id=(SELECT id FROM stores WHERE id!=customer_visits.store_id LIMIT 1)"]
  ])("never voids or restores a visit belonging to another %s", async (_what, mismatch) => {
    await mark(complete);
    const correct = { ...complete, version: 2, action: "correct-no-show" };
    const sql = `UPDATE customer_visits SET ${mismatch}`;
    current.db.sqlite.exec(sql);
    expect((await current.phone.send("GET", "/bookings/visit")).json.attendanceActions).toEqual([]);
    const before = records(current);
    expect(await mark(correct)).toMatchObject({ status: 409, json: { error: "changed" } });
    expect(records(current)).toBe(before);
    current.db.sqlite.exec("UPDATE customer_visits SET (customer_id, store_id)=(SELECT customer_id, store_id FROM reservations WHERE id='visit')");
    expect((await mark(correct)).status).toBe(200);
    const unchanged = race(sql);
    expect(await mark({ ...restore, version: 3 })).toMatchObject({ status: 409, json: { error: "changed" } });
    unchanged();
    expect((await current.phone.send("GET", "/bookings/visit")).json.attendanceActions).toEqual([]);
  });

  it("only accepts the four transitions from their own states and checks both versions", async () => {
    for (const action of ["restore-completed", "correct-no-show"]) {
      expect(await mark({ ...complete, action })).toMatchObject({ status: 409, json: { error: "done" } });
    }
    for (const field of ["version", "feeVersion"]) {
      expect(await mark({ ...complete, [field]: 2 })).toMatchObject({ status: 409, json: { error: "changed", attendance: "checked_in" } });
    }
    for (const status of ["pending_approval", "cancelled_by_admin", "rejected", "expired"]) {
      current.db.sqlite.prepare("UPDATE reservations SET status=? WHERE id='visit'").run(status);
      for (const fields of [complete, absent]) expect((await mark(fields)).status).toBe(409);
    }
    expect(count(current, "idempotency_keys")).toBe(0);
  });

  it("rejects invalid bodies before writing", async () => {
    const before = records(current);
    for (const [path, fields] of [["attendance", complete], ["visit-note", note("v")], ["receive", receive], ["undo-receipt", undo(randomUUID())]] as const) {
      for (const wrong of [{ key: "bad" }, { version: 0 }, { version: 1.5 }, { version: "1" }, { extra: true },
        ...Object.keys(fields).map((name) => ({ [name]: undefined })), ...(path === "visit-note" ? [
          { expected: false }, { expected: "x".repeat(2001) }, { visitId: "" }, { note: 1 }, { note: "x".repeat(2001) }
        ] : [{ feeVersion: 0 }, { feeVersion: "1" }])]) {
        expect(await post(path, { ...fields, ...wrong }), JSON.stringify(wrong)).toMatchObject({ status: 400, json: { error: "invalid" } });
      }
    }
    expect((await mark({ ...complete, action: "confirmed" })).status).toBe(400);
    expect((await post("receive", { ...receive, unpaidAt: "bad" })).status).toBe(400);
    expect((await post("undo-receipt", undo("bad"))).status).toBe(400);
    expect(records(current)).toBe(before);
  });

  it("trims, clears and compares a note, including null, using UTF-16 length", async () => {
    const { visitId } = (await mark(complete)).json, original = note(visitId), text = "記".repeat(1998) + "🌱";
    const save = (fields: Record<string, unknown>) => post("visit-note", { ...original, ...fields });
    expect((await save({ note: text + "字" })).status).toBe(400);
    expect((await save({ note: ` ${text} ` })).json).toEqual({ ok: true, bookingId: "visit", visitId, noteVersion: 2 });
    expect(await save({})).toMatchObject({ status: 409, json: { error: "changed", visit: { note: text } } });
    expect(await save({ visitId: "someone-else" })).toMatchObject({ status: 404, json: { error: "gone" } });
    expect(await save({ expected: text, note: " \n " })).toMatchObject({ status: 200, json: { noteVersion: 3 } });
    expect(await save({ note: null })).toMatchObject({ status: 200, json: { noteVersion: 4 } });
    expect(current.db.sqlite.prepare("SELECT treatment_notes FROM customer_visits").get()).toEqual({ treatment_notes: null });
    expect(row(current, "visit").version).toBe(2);
    expect(count(current, "audit_logs WHERE action='customer.visit_notes_update'")).toBe(3);
  });

  it("does not fetch the note body for other writes, sent or a disabled visit detail", async () => {
    const { db, phone } = current, key = randomUUID();
    const { visitId } = (await mark({ ...complete, key })).json;
    const save = { ...note(visitId), key: randomUUID() };
    expect((await post("visit-note", save)).status).toBe(200);
    const batch = vi.spyOn(db, "batch");
    expect((await mark(complete)).status).toBe(409);
    expect(await ask(current, "visit_note", save.key)).toMatchObject({ done: true, visitId });
    expect(await ask(current, "attendance", key)).toMatchObject({ done: true, booking: { hasVisitNote: true } });
    phone.bindings.ENVIRONMENT = "production";
    expect((await phone.send("GET", "/bookings/visit")).status).toBe(200);
    expect(JSON.stringify(await Promise.all(batch.mock.results.map((result) => result.value)))).not.toContain("private-note");
  });

  it("undoes only the last receipt by its operator and restores the original date, even across equal timestamps", async () => {
    const { phone, db } = current;
    await mark(absent);
    vi.setSystemTime(NOW + 5000);
    const write = vi.fn();
    beforeWrite(write);
    for (const wrong of [{ version: 1 }, { feeVersion: 1 }, { unpaidAt: iso(NOW - 1) }]) {
      expect(await post("receive", { ...receive, ...wrong })).toMatchObject({ status: 409, json: { error: "changed" } });
    }
    expect(write).not.toHaveBeenCalled();
    const receipts = await Promise.all([post("receive", receive), post("receive", receive)]);
    expect(receipts.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(receipts.find((r) => r.status === 409)?.json.error).toBe("done");
    const first = receipts.find((r) => r.status === 200)!.json;
    expect(first).toMatchObject({ receiptId: expect.any(String), fee: { version: 3, receivedAt: iso(NOW + 5000) } });
    expect(count(current, "audit_logs WHERE action='reservation.cancellation_fee_update'")).toBe(1);
    const other = anotherOperator(db);
    expect(await phone.send("POST", "/bookings/visit/undo-receipt", { ...undo(first.receiptId), key: randomUUID() }, other))
      .toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    expect(await post("undo-receipt", undo(randomUUID()))).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    const undoWrite = vi.fn();
    beforeWrite(undoWrite);
    for (const wrong of [{ feeVersion: 2 }, { version: 1 }]) {
      expect(await post("undo-receipt", { ...undo(first.receiptId), ...wrong })).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    }
    expect(undoWrite).not.toHaveBeenCalled();
    expect(await post("undo-receipt", undo(first.receiptId))).toMatchObject({ status: 200, json: {
      bookingId: "visit", fee: { version: 4, state: "unpaid", unpaidAt: iso(NOW), receivedAt: null }
    } });
    const second = await post("receive", { ...receive, feeVersion: 4 });
    expect(second.status).toBe(200);
    expect(await post("undo-receipt", { ...undo(first.receiptId), feeVersion: 5 })).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    expect(await post("undo-receipt", { ...undo(second.json.receiptId), feeVersion: 5 })).toMatchObject({ status: 200, json: { fee: { unpaidAt: iso(NOW) } } });
    expect(count(current, "audit_logs WHERE action='reservation.cancellation_fee_update'")).toBe(4);
    expect(row(current, "visit").version).toBe(2);
  });

  it.each([
    "json_remove(metadata_json,'$.unpaidAt')",
    "json_set(metadata_json,'$.unpaidAt','2027-02-30T00:00:00.000Z')",
    "json_set(metadata_json,'$.unpaid',json('true'))",
    "json_set(metadata_json,'$.receiptId','other')"
  ])("does not offer or undo a damaged receipt (%s)", async (data) => {
    await mark(absent);
    const { receiptId } = (await post("receive", receive)).json;
    current.db.sqlite.prepare(`UPDATE audit_logs SET metadata_json = ${data} WHERE id = ?`).run(String(receiptId));
    vi.setSystemTime(NOW + 5000);
    const before = records(current);
    expect((await current.phone.send("GET", "/bookings/visit")).json.fee).toMatchObject({ state: "cleared", receivedAt: null });
    expect(await post("undo-receipt", undo(receiptId))).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    expect(records(current)).toBe(before);
  });

  it("rejects a receipt from a different booking or after expiry", async () => {
    current.shop.book({ id: "second", start: iso(start), minutes: 60, locks: false });
    await mark(absent);
    await post("attendance", absent, "second");
    const { receiptId } = (await post("receive", receive)).json;
    expect((await post("receive", receive, "second")).status).toBe(200);
    expect(await post("undo-receipt", undo(receiptId), "second")).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    vi.setSystemTime(NOW + 86_400_000);
    expect(await post("undo-receipt", undo(receiptId))).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
  });

  it("keeps the receipt visible after a customer merge but refuses to undo it", async () => {
    const { phone, db } = current, key = randomUUID();
    await mark(absent);
    const { receiptId, fee } = (await post("receive", { ...receive, key })).json;
    expect(fee).toMatchObject({ state: "received", receivedAt: iso(NOW), version: 3 });
    db.sqlite.prepare("UPDATE customers SET phone_hash='same' WHERE id=?").run(booking.customerId);
    db.sqlite.exec("INSERT INTO customers (id, display_name, phone_hash) VALUES ('target', 'target', 'same')");
    expect(await executeAdminCustomerMerge({ db: phone.bindings.DB, admin, sourceId: booking.customerId, targetId: "target" })).toMatchObject({ ok: true });
    expect((await phone.send("GET", "/bookings/visit")).json).toMatchObject({ booking: { version: 3 }, fee });
    expect(await ask(current, "receive", key)).toMatchObject({ done: true, receiptId, fee });
    expect(await post("undo-receipt", { ...undo(receiptId), version: 3 })).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
  });

  it("detects web fee updates without a booking revision and keeps legacy clears distinct", async () => {
    const { phone } = current;
    await mark(absent);
    const web = async (unpaid: boolean) => {
      const token = accessToken("", { common_name: undefined, email: PERSON, sub: "operator-sub" });
      const result = await phone.app.request("/api/admin/reservations/visit/cancellation-fee", {
        method: "PUT", headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": token }, body: JSON.stringify({ unpaid })
      }, phone.bindings);
      expect(result.status).toBe(200);
    };
    await web(false);
    expect(await post("receive", receive)).toMatchObject({ status: 409, json: { error: "changed", fee: { state: "cleared" } } });
    expect(await mark(restore)).toMatchObject({ status: 409, json: { error: "changed", fee: { state: "cleared", version: 3, receivedAt: null } } });
    await web(true);
    beforeWrite(() => web(false));
    expect(await mark({ ...restore, feeVersion: 4 })).toMatchObject({ status: 409, json: { error: "changed", fee: { version: 5 } } });
    await web(true);
    const receipt = await post("receive", { ...receive, feeVersion: 6 });
    await web(false);
    expect((await phone.send("GET", "/bookings/visit")).json).toMatchObject({ fee: { state: "cleared", receivedAt: null } });
    expect(await post("undo-receipt", { ...undo(receipt.json.receiptId), feeVersion: 8 })).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    expect(row(current, "visit")).toMatchObject({ status: "no_show", version: 2 });
  });

  it.each([true, false])("serializes receipt and correction in either order (receipt first: %s)", async (first) => {
    await mark(absent);
    const take = () => post("receive", receive), correct = () => mark(restore);
    beforeWrite(async () => { expect((await (first ? take() : correct())).status).toBe(200); });
    expect(await (first ? correct() : take())).toMatchObject({ status: 409, json: { error: "changed" } });
    expect(count(current, "customer_visits")).toBe(first ? 0 : 1);
    expect(count(current, "audit_logs")).toBe(2);
    expect(count(current, "idempotency_keys")).toBe(2);
  });

  it("lets only one device settle attendance", async () => {
    const other = anotherOperator(current.db);
    const results = await Promise.all([mark(complete), current.phone.send("POST", "/bookings/visit/attendance", { ...absent, key: randomUUID() }, other)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const came = results[0].status === 200;
    expect(count(current, "customer_visits")).toBe(came ? 1 : 0);
    expect(current.db.sqlite.prepare("SELECT action FROM audit_logs").all()).toEqual([{ action: came ? "admin_reservation_complete" : "admin_reservation_no_show" }]);
    expect(current.db.sqlite.prepare("SELECT cancellation_fee_unpaid_at FROM reservations WHERE id='visit'").get())
      .toEqual({ cancellation_fee_unpaid_at: came ? null : iso(NOW) });
  });

  it.each([
    ["fee history", auditFee],
    ["booking version", "UPDATE reservations SET version=3 WHERE id='visit'"],
    ["status", "UPDATE reservations SET status='completed' WHERE id='visit'"],
    ["balance", "UPDATE reservations SET cancellation_fee_unpaid_at=start_at WHERE id='visit'"],
    ["audit action", "UPDATE audit_logs SET action='admin_reservation_no_show' WHERE action='reservation.cancellation_fee_update'"],
    ["failed claim", "UPDATE idempotency_keys SET status='failed'"],
    ["other scope", "UPDATE idempotency_keys SET scope='public_submit'"],
    ["operation", "UPDATE audit_logs SET metadata_json=json_set(metadata_json,'$.operation','undo_receipt')"],
    ["malformed audit", "UPDATE audit_logs SET metadata_json='{' WHERE action='reservation.cancellation_fee_update'"],
    ["original unpaid time", "UPDATE audit_logs SET metadata_json=json_remove(metadata_json,'$.unpaidAt')"],
    ["applied fee version", "UPDATE audit_logs SET metadata_json=json_set(metadata_json,'$.feeVersion',2)"],
    ["applied booking version", "UPDATE audit_logs SET metadata_json=json_set(metadata_json,'$.version',1)"]
  ])("rechecks the receipt before undo against a changed %s", async (what, sql) => {
    await mark(absent);
    const { receiptId } = (await post("receive", receive)).json;
    const unchanged = race(sql);
    expect(await post("undo-receipt", undo(receiptId))).toMatchObject({ status: 409, json: { error: "receipt_changed" } });
    unchanged();
    if (what === "operation" || what === "applied fee version") {
      expect((await current.phone.send("GET", "/bookings/visit")).json).toMatchObject({ fee: { state: "cleared", receivedAt: null } });
    }
  });

  it("does not save a note over a no-show correction committed just before the update", async () => {
    const { visitId } = (await mark(complete)).json;
    beforeWrite(() => mark({ ...complete, version: 2, action: "correct-no-show" }));
    expect(await post("visit-note", note(visitId))).toMatchObject({ status: 409, json: { error: "changed", attendance: "no_show", visit: null } });
    expect(current.db.sqlite.prepare("SELECT status, treatment_notes FROM customer_visits").get()).toEqual({ status: "voided", treatment_notes: null });
  });

  it("returns the automatic completion that won just before the write", async () => {
    beforeWrite(async () => {
      expect(await autoCompleteReservations({ db: current.db as unknown as D1Database, graceMs: AUTO_COMPLETE_GRACE_MS, now: () => NOW + 3 * 86_400_000 }))
        .toMatchObject({ ok: true, completedCount: 1 });
    });
    expect(await mark(absent)).toMatchObject({ status: 409, json: { error: "changed", attendance: "completed", fee: { state: "none" } } });
    expect(count(current, "customer_visits")).toBe(1);
    expect(count(current, "idempotency_keys")).toBe(0);
  });

  it.each([
    ["version", "UPDATE reservations SET version=2 WHERE id='visit'"],
    ["state", "UPDATE reservations SET status='rejected' WHERE id='visit'"],
    ["arrival", "UPDATE reservations SET checked_in_at=NULL WHERE id='visit'"],
    ["start", "UPDATE reservations SET start_at='2027-01-07T02:05:00.000Z' WHERE id='visit'"],
    ["end", "UPDATE reservations SET end_at='2027-01-07T03:15:00.000Z' WHERE id='visit'"],
    ["customer", otherCustomer], ["store", otherStore], ["fee history", auditFee],
    ["unpaid time", "UPDATE reservations SET cancellation_fee_unpaid_at=start_at WHERE id='visit'"]
  ])("checks attendance at commit against a changed %s", async (_what, sql) => {
    const unchanged = race(sql);
    const result = await mark(complete);
    expect([400, 409]).toContain(result.status);
    unchanged();
  });

  it.each([
    ["note", "UPDATE customer_visits SET treatment_notes='winner'"],
    ["void", "UPDATE customer_visits SET status='voided', voided_at=visited_at, voided_by='test', void_reason='test'"],
    ["archive", "UPDATE customers SET archived_at='2027-01-01'"],
    ["merge", "UPDATE customers SET merged_into_id=(SELECT c.id FROM customers c WHERE c.id!=customers.id LIMIT 1) WHERE id=(SELECT customer_id FROM customer_visits)"],
    ["booking version", "UPDATE reservations SET version=3 WHERE id='visit'"],
    ["correction", "UPDATE reservations SET status='no_show' WHERE id='visit'"],
    ["start", "UPDATE reservations SET start_at='2027-01-07T03:01:00.000Z' WHERE id='visit'"],
    ["new visit ID", "UPDATE customer_visits SET id='other'"],
    ["manual visit", "UPDATE customer_visits SET reservation_id=NULL, visit_source='manual_import'"],
    ["different reservation match", "UPDATE reservations SET version=2, status='completed', start_at='2027-01-07T01:00:00.000Z' WHERE id='set'; UPDATE reservations SET status='no_show' WHERE id='visit'"],
    ["different booking", "UPDATE reservations SET version=2, status='completed', start_at='2027-01-07T01:00:00.000Z' WHERE id='set'; UPDATE customer_visits SET reservation_id='set'"],
    ["booking customer", otherCustomer], ["booking store", otherStore],
    ["both customers", otherCustomer + "; UPDATE customer_visits SET customer_id=(SELECT customer_id FROM reservations WHERE id='visit')"],
    ["both stores", otherStore + "; UPDATE customer_visits SET store_id=(SELECT store_id FROM reservations WHERE id='visit')"]
  ])("checks note at commit against a changed %s", async (what, sql) => {
    const { visitId } = (await mark(complete)).json;
    const unchanged = race(sql);
    const result = await post("visit-note", note(visitId));
    if (what === "start") expect(result).toMatchObject({ status: 400, json: { error: "closed" } });
    else expect([404, 409]).toContain(result.status);
    if (what === "note") expect(result.json).toMatchObject({ error: "changed", visit: { note: "winner" } });
    if (what.startsWith("both")) expect(result.json).toMatchObject({ error: "changed", visit: { id: visitId, note: null } });
    unchanged();
  });

  it.each([
    ["version", "UPDATE reservations SET version=3 WHERE id='visit'"],
    ["status", "UPDATE reservations SET status='completed' WHERE id='visit'"],
    ["date", "UPDATE reservations SET cancellation_fee_unpaid_at=start_at WHERE id='visit'"],
    ["web receipt", auditFee]
  ])("checks the fee at commit against a changed %s", async (_what, sql) => {
    await mark(absent);
    const unchanged = race(sql);
    expect((await post("receive", receive)).status).toBe(409);
    unchanged();
  });

  it.each([
    ["device", "UPDATE app_devices SET stopped_at=paired_at", "stopped"],
    ["active", "UPDATE admin_users SET active=0", "stopped"],
    ["role", "UPDATE admin_users SET role='owner'", "stopped"],
    ["assignment", "UPDATE admin_users SET staff_member_id=(SELECT id FROM staff_members LIMIT 1) WHERE id='operator'", "forbidden"]
  ])("checks the writer's %s inside the batch", async (_what, sql, error) => {
    const unchanged = race(sql);
    expect(await mark(complete)).toMatchObject({ status: error === "stopped" ? 401 : 403, json: { error } });
    unchanged();
  });

  it.each([
    ["booking", "UPDATE OF status ON reservations", "IGNORE"],
    ["history", "INSERT ON slot_lock_history", "ABORT, 'test'"],
    ["visit", "INSERT ON customer_visits", "IGNORE"],
    ["audit", "INSERT ON audit_logs WHEN NEW.actor_type='staff'", "IGNORE"],
    ["success", "UPDATE ON idempotency_keys", "IGNORE"]
  ])("rolls back the entire attendance write on a missed %s", async (_what, trigger, cause) => {
    const before = records(current);
    current.db.sqlite.exec(`CREATE TRIGGER missed BEFORE ${trigger} BEGIN SELECT RAISE(${cause}); END`);
    expect(await mark(complete)).toMatchObject({ status: 500, json: { error: "failed" } });
    expect(records(current)).toBe(before);
  });

  it("rolls back the note, correction, receipt and undo when the audit fails", async () => {
    const { visitId } = (await mark(complete)).json;
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failAudit = async (path: string, fields: Record<string, unknown>) => {
      const before = records(current);
      current.db.sqlite.exec("CREATE TRIGGER missed BEFORE INSERT ON audit_logs WHEN NEW.actor_type='staff' BEGIN SELECT RAISE(ABORT, 'private-note'); END");
      expect((await post(path, fields)).status).toBe(500);
      expect(capture).toHaveBeenCalledExactlyOnceWith(new Error("Visit write failed"), { component: "app-api", op: "request_failed", helper: path.replace("-", "_") });
      expect(log).toHaveBeenCalledExactlyOnceWith(new Error("reservation_handled_failure"));
      capture.mockClear();
      log.mockClear();
      expect(records(current)).toBe(before);
      current.db.sqlite.exec("DROP TRIGGER missed");
    };
    await failAudit("visit-note", note(visitId));
    const correction = { ...complete, version: 2, action: "correct-no-show" };
    await failAudit("attendance", correction);
    expect((await mark(correction)).status).toBe(200);
    await failAudit("receive", { ...receive, version: 3 });
    const receipt = await post("receive", { ...receive, version: 3 });
    await failAudit("undo-receipt", { ...undo(receipt.json.receiptId), version: 3 });
  });

  it.each(["INSERT ON audit_logs", "UPDATE ON idempotency_keys"])("reports a failed undo when it misses %s", async (trigger) => {
    await mark(absent);
    const { receiptId } = (await post("receive", receive)).json;
    const before = records(current);
    current.db.sqlite.exec(`CREATE TRIGGER missed BEFORE ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
    expect(await post("undo-receipt", undo(receiptId))).toMatchObject({ status: 500, json: { error: "failed" } });
    expect(records(current)).toBe(before);
  });

  it("rate limits only the writes", async () => {
    const hash = await hashRateLimitKey("admin_mutation", "operator");
    const insert = current.db.sqlite.prepare("INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at) VALUES (?, 'admin_mutation', ?, ?)");
    for (let i = 0; i < 300; i++) insert.run(String(i), hash, iso(NOW));
    for (const [path, fields] of [["attendance", complete], ["visit-note", note("v")], ["receive", receive], ["undo-receipt", undo(randomUUID())]] as const) {
      expect(await post(path, fields)).toMatchObject({ status: 429, json: { error: "wait" } });
    }
    expect((await send(current, "/fees/search", {})).status).toBe(200);
  });

  it("reports only live numbers for this operator, target and operation, even when visits are off", async () => {
    const { db, phone } = current, key = randomUUID(), other = anotherOperator(db);
    const at = NOW + 678;
    db.sqlite.exec("UPDATE reservations SET status='confirmed', pending_expires_at=NULL WHERE id='ask'");
    vi.setSystemTime(at);
    const result = await mark({ key, ...absent });
    expect(result.status).toBe(200);
    const retry = { key, ...complete };
    expect((await mark(retry)).json).toEqual(result.json);
    expect(await post("attendance", retry, "set")).toMatchObject({ status: 409, json: { error: "done" } });
    expect(await phone.send("POST", "/bookings/visit/attendance", retry, other)).toMatchObject({ status: 409, json: { error: "done" } });
    expect((await phone.send("GET", `/sent/attendance/${key}`, undefined, other)).json).toEqual({ ok: true, done: false });
    expect(await ask(current, "receive", key)).toEqual({ ok: true, done: false });
    const before = records(current);
    phone.bindings.ENVIRONMENT = "production";
    expect(await mark(retry)).toMatchObject({ status: 404, json: { error: "off" } });
    vi.setSystemTime(at + 86_399_999);
    expect(await ask(current, "attendance", key)).toEqual({ done: true, ...result.json });
    expect(records(current)).toEqual(before);
    vi.setSystemTime(at + 86_400_000);
    expect(await ask(current, "attendance", key)).toEqual({ done: false, ok: true });
    phone.bindings.ENVIRONMENT = "staging";
    expect(await mark({ ...restore, key })).toMatchObject({ status: 200, json: { attendance: "completed" } });
  });

  it("does not mistake a failed, running or mismatched number for a completed visit", async () => {
    const { db } = current, key = randomUUID();
    await mark({ ...complete, key });
    for (const set of ["target_type='customer'", "target_id=NULL", "target_id='set'", "status='started'", "status='failed'"]) {
      db.sqlite.exec(`UPDATE idempotency_keys SET ${set}`);
      expect(await ask(current, "attendance", key)).toEqual({ ok: true, done: false });
      expect((await mark({ ...complete, key })).json.error).toBe(set.includes("started") ? "running" : "done");
      db.sqlite.exec("UPDATE idempotency_keys SET target_type='reservation',target_id='visit',status='succeeded'");
    }
  });

  it("confirms visit writes when the unrelated calendar lookup is unavailable", async () => {
    const { db } = current, attendance = randomUUID(), save = randomUUID(), take = randomUUID(), back = randomUUID();
    const { visitId } = (await mark({ ...complete, key: attendance })).json;
    await post("visit-note", { ...note(visitId), key: save });
    await mark({ ...complete, version: 2, action: "correct-no-show" });
    const { receiptId } = (await post("receive", { ...receive, version: 3, key: take })).json;
    await post("undo-receipt", { ...undo(receiptId), version: 3, key: back });
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("JOIN external_blocks b")) throw new Error("calendar unavailable");
      return prepare(sql);
    });
    expect(await ask(current, "attendance", attendance)).toMatchObject({ done: true, appliedVersion: 2, attendance: "no_show" });
    expect(await ask(current, "visit_note", save)).toMatchObject({ done: true, visitId: null, noteVersion: null });
    expect(await ask(current, "receive", take)).toMatchObject({ done: true, receiptId, fee: { state: "unpaid" } });
    expect(await ask(current, "undo_receipt", back)).toMatchObject({ done: true, fee: { state: "unpaid" } });
  });

  it("requires a recorded version to confirm attendance", async () => {
    const key = randomUUID();
    expect((await mark({ ...complete, key })).status).toBe(200);
    for (const data of ["{}", '{"appliedVersion":"private"}', '{"appliedVersion":true}', "{"]) {
      current.db.sqlite.prepare("UPDATE audit_logs SET metadata_json = ? WHERE action='admin_reservation_complete'").run(data);
      expect(await ask(current, "attendance", key)).toEqual({ ok: false, error: "failed" });
    }
  });

  it("requires the note audit to confirm a save", async () => {
    const { visitId } = (await mark(complete)).json, key = randomUUID();
    expect((await post("visit-note", { ...note(visitId), key })).status).toBe(200);
    current.db.sqlite.exec("UPDATE audit_logs SET action='other' WHERE action='customer.visit_notes_update'");
    expect(await ask(current, "visit_note", key)).toEqual({ ok: false, error: "failed" });
  });

  it("still confirms successful numbers after the booking is permanently deleted", async () => {
    const attendance = { ...absent, key: randomUUID() }, take = { ...receive, key: randomUUID() };
    await mark(attendance);
    const { receiptId } = (await post("receive", take)).json;
    const back = { ...undo(receiptId), key: randomUUID() };
    expect((await post("undo-receipt", back)).status).toBe(200);
    current.db.sqlite.exec("UPDATE reservations SET status='cancelled_by_admin' WHERE id!='visit'");
    expect(await executeAdminCustomerDelete({ db: current.phone.bindings.DB, admin, customerId: booking.customerId })).toMatchObject({ ok: true });
    const before = records(current);
    for (const [path, body, result] of [
      ["attendance", attendance, { booking: null, attendance: null, visitId: null, appliedVersion: 2, tell: "none" }],
      ["receive", take, { receiptId }], ["undo-receipt", back, {}]
    ] as const) {
      const reply = { ok: true, bookingId: "visit", fee: null, ...result };
      expect(await ask(current, path.replace("-", "_"), body.key)).toEqual({ ...reply, done: true });
      expect((await post(path, body)).json).toEqual(reply);
    }
    expect((await mark(absent)).status).toBe(404);
    expect(records(current)).toBe(before);
  });

  it("answers simultaneous sends, retries and sent for all four writes without recording the note text", async () => {
    const once = async (path: string, fields: Record<string, unknown>) => {
      const key = randomUUID(), operation = path.replace("-", "_"), body = { ...fields, key };
      const [a, b] = await Promise.all([post(path, body), post(path, body)]);
      expect(a.status).toBe(200);
      expect(b.json).toEqual(a.json);
      const before = records(current);
      expect((await post(path, body)).json).toEqual(a.json);
      expect(await ask(current, operation, key)).toEqual({ ...a.json, done: true });
      expect(records(current)).toBe(before);
      expect(JSON.stringify(a.json)).not.toContain("private-note");
      return a.json;
    };
    const { visitId } = await once("attendance", complete);
    await once("visit-note", note(visitId));
    await once("attendance", { ...complete, version: 2, action: "correct-no-show" });
    const { receiptId } = await once("receive", { ...receive, version: 3 });
    await once("undo-receipt", { ...undo(receiptId), version: 3 });
    expect(count(current, "audit_logs")).toBe(5);
    expect(count(current, "idempotency_keys")).toBe(5);
  });

  it("recovers a lost batch answer before classifying a refusal", async () => {
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    const { db } = current, batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      const result = await batch(statements);
      if (statements.some((statement) => String(Reflect.get(statement, "sql")).includes("INSERT INTO idempotency_keys"))) throw new Error("lost");
      return result;
    });
    const key = randomUUID(), result = await mark({ ...absent, key });
    expect(result.status).toBe(200);
    expect(await ask(current, "attendance", key)).toEqual({ done: true, ...result.json });
    expect(count(current, "audit_logs")).toBe(1);
    expect(capture).not.toHaveBeenCalled();
  });
});
