import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeAdminCustomerDelete } from "../src/admin/customer-delete";
import { executeAdminCustomerMerge } from "../src/admin/customer-merge";
import { rejectReservationDeleteConflict } from "../src/admin/conflict-resolutions";
import { retryAdminSyncJob } from "../src/admin/sync-recovery";
import { hashRateLimitKey } from "../src/auth/reservation-gate";
import { processDueLineNotificationJobs } from "../src/line/notifications";
import * as sentry from "../src/sentry-helpers";

import { dispatchReservationReminders } from "../src/notifications/reminder-dispatcher";
import { AUTO_COMPLETE_GRACE_MS, autoCompleteReservations } from "../src/reservations/auto-complete";
import { accessToken, anotherOperator, createAppFixture, PERSON, watchDatabase } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const NOW = Date.parse("2027-01-07T03:00:00.000Z");
const AT = jst("2027-01-08", "10:00"), LATER = jst("2027-01-08", "15:00");

/** The groups a test has switched off, as an environment does that has not opened them yet. */
const closed = vi.hoisted(() => new Set<string>());
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (...[env, group]: Parameters<typeof real.isAppApiEnabled>) => !closed.has(group) && real.isAppApiEnabled(env, group) };
});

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
  "reservations", "reservation_services", "customer_visits", "slot_lock_history", "slot_locks", "customer_time_locks", "reservation_change_operations", "idempotency_keys", "audit_logs", "notification_jobs", "calendar_sync_jobs", "google_calendar_events"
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
  closed.clear();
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
    closed.add("edit");
    expect((await revise()).json.error).toBe("off");
    const create = (value: unknown) => send(current, "/bookings", { ...booking, key: createKey, quiet: value });
    expect(await create("true")).toMatchObject({ status: 400, json: { error: "invalid" } });
    const created = await create(true);
    expect(created).toMatchObject({ status: 200, json: { tell: "none" } });
    expect((await create(false)).json).toEqual(created.json);
    expect(await ask(current, "create", createKey)).toMatchObject({ done: true, tell: "none" });
    closed.clear();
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
    closed.add("edit");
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
    expect(await send(current, "/bookings/set/transfer", { key: randomUUID(), version: 1, start: original, storeId: "dest", seen: "0".repeat(64) })).toMatchObject({ status: 429, json: { error: "wait" } });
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

  it.each(["archived_at = '2027-01-01'", "block_status = 'blocked'"])("says that the customer is blocked when it happened before the edit was sent (%s)", async (change) => {
    current.db.sqlite.exec(`UPDATE customers SET ${change} WHERE id = (SELECT customer_id FROM reservations WHERE id = 'set')`);
    const before = records(current), result = await revise();
    expect([result.status, result.json.error]).toEqual([409, "blocked"]);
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
    closed.add("visit");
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
    closed.add("visit");
    expect(await mark(retry)).toMatchObject({ status: 404, json: { error: "off" } });
    vi.setSystemTime(at + 86_399_999);
    expect(await ask(current, "attendance", key)).toEqual({ done: true, ...result.json });
    expect(records(current)).toEqual(before);
    vi.setSystemTime(at + 86_400_000);
    expect(await ask(current, "attendance", key)).toEqual({ done: false, ok: true });
    closed.clear();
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

describe("transfer", () => {
  const admin = { id: "operator", email: PERSON, role: "system_admin", staff_member_id: null, store_id: null } as const;
  const path = "/bookings/set/transfer";
  const proposal = { version: 1, storeId: "dest", start: original };
  const preview = (fields = {}) => send(current, path + "-preview", { ...proposal, ...fields });
  const press = async (fields = {}) => {
    const result = await preview(fields);
    expect(result.status).toBe(200);
    return { ...proposal, ...fields, key: randomUUID(), seen: result.json.seen };
  };
  const exec = (sql: string) => current.db.sqlite.exec(sql);
  const beforeTransfer = (interrupt: () => void, after = false) => {
    const { db } = current, batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      const write = statements.some((statement) => String(Reflect.get(statement, "sql")).includes("'staff', ?, 'admin_reservation_transferred'"));
      if (write && !after) interrupt();
      const result = await batch(statements);
      if (write && after) interrupt();
      return result;
    });
  };
  const event = `
    UPDATE reservations SET google_event_id = 'old-event', google_event_etag = 'tag' WHERE id = 'set';
    INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, reservation_id, source_type, status)
      SELECT 'ledger', store_id, 'old-calendar', 'old-event', id, 'reservation', 'active' FROM reservations WHERE id = 'set'`;
  const otherMenu = "INSERT INTO services (id,store_id,name,duration_minutes) VALUES ('extra','dest','group｜one',5)";
  const legacyMenu = `DELETE FROM reservation_services WHERE reservation_id='set';
    UPDATE services SET name=(SELECT name FROM services WHERE id='menu-60') WHERE id='new'`;
  const memo = `
    INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, source_type, status, google_safe_snapshot_json)
      VALUES ('event','dest','new-calendar','memo','unknown','conflict','{"overlap_conflict_id":"m"}');
    INSERT INTO google_calendar_conflicts (id,store_id,calendar_id,google_event_id,conflict_type,google_safe_snapshot_json,resolution_status)
      VALUES ('m','dest','new-calendar','memo','external_block_slot_conflict',
        '{"start_at":"2027-01-09T01:34:00.000Z","end_at":"2027-01-09T03:00:00.000Z"}','ignored')`;
  const syncing = `INSERT INTO calendar_sync_jobs (id,dedupe_key,owner_type,owner_id,google_action,status)
    VALUES ('sync','old','reservation','set','upsert','processing')`;
  const deletion = `INSERT INTO google_calendar_conflicts
    (id,store_id,calendar_id,google_event_id,reservation_id,conflict_type,google_safe_snapshot_json,resolution_status)
    SELECT 'deleted',store_id,'old-calendar','old-event',id,'reservation_event_deleted','{}','open' FROM reservations WHERE id='set'`;

  beforeEach(() => {
    exec(`
      UPDATE stores SET google_calendar_id = 'old-calendar' WHERE id = (SELECT store_id FROM reservations WHERE id = 'set');
      INSERT INTO stores (id,name,google_calendar_id) VALUES ('dest','dest','new-calendar');
      INSERT INTO store_resources (id,store_id,name) VALUES ('chair','dest','chair');
      INSERT INTO store_business_hours (id,store_id,weekday,opens_at,closes_at,active) VALUES ('hours','dest',6,'09:00','17:00',1);
      UPDATE reservation_services SET name_snapshot = 'group｜one' WHERE reservation_id = 'set';
      UPDATE services SET price_label = 'old price' WHERE id = 'menu-60';
      INSERT INTO services (id,store_id,name,duration_minutes,price_amount) VALUES ('new','dest','group｜one',30,123);
      UPDATE customers SET phone_hash = 'hash' WHERE id = (SELECT customer_id FROM reservations WHERE id = 'set');
    `);
  });

  it("previews in menu order and moves the same booking and all three locks at the same time", async () => {
    const { db } = current, now = new Date(NOW).toISOString();
    exec(`${event};
      INSERT INTO reservation_services VALUES ('set','menu-15',1,'two',15,'${now}');
      INSERT INTO services (id,store_id,name,duration_minutes,price_amount,combo_price_amount,combo_with_prefix)
        VALUES ('another','dest','two',45,456,234,'group');
      INSERT INTO notification_jobs (id,dedupe_key,template_key,recipient_type,recipient_id,reservation_id,status) VALUES
        ('a','a','reservation_confirmed','customer','c','set','processing'),
        ('b','b','reservation_time_changed','customer','c','set','retryable'),
        ('c','c','reservation_confirmed','customer','c','set','queued'),
        ('d','reservation:set:template:reservation_reminder:revision:1','reservation_reminder','customer','c','set','queued');
      INSERT INTO store_settings (store_id,reservation_reminder_offset_minutes) VALUES ('dest',60)`);
    const before = records(current);
    const end = jst("2027-01-09", "11:15"), release = jst("2027-01-09", "11:20");
    const shown = await preview();
    expect(shown.json).toEqual({ ok: true, menuIds: ["new", "another"], currentMinutes: 60, minutes: 75, end, release,
      prices: [{ from: "old price", to: "123円" }, { from: null, to: "234円" }], seen: expect.stringMatching(/^[0-9a-f]{64}$/), tell: "none" });
    expect(records(current)).toBe(before);
    beforeTransfer(() => vi.setSystemTime(NOW + 60_000));
    const moved = await send(current, path, { ...proposal, seen: shown.json.seen, key: randomUUID() });
    expect(moved).toMatchObject({ status: 200, json: { ok: true, tell: "none", booking: {
      id: "set", status: "confirmed", version: 2, storeId: "dest", start: original, end, release,
      menus: [{ id: "new", name: "group｜one" }, { id: "another", name: "two" }]
    } } });
    expect(db.sqlite.prepare("SELECT * FROM reservations WHERE id='set'").get()).toMatchObject({
      resource_id: "chair", service_id: "new", duration_minutes: 80, google_event_id: null, google_event_etag: null, updated_at: now
    });
    for (const [table, n] of [
      ["slot_locks WHERE owner_id='set' AND store_id='dest' AND resource_id='chair'", 16],
      ["customer_time_locks WHERE owner_id='set' AND phone_hash='hash'", 16],
      ["reservation_services WHERE reservation_id='set'", 2], ["slot_lock_history WHERE action='released'", 13],
      ["slot_lock_history WHERE action='created'", 16], ["idempotency_keys WHERE status='succeeded'", 1],
      ["audit_logs WHERE action='admin_reservation_transferred' AND actor_type='staff' AND actor_id='operator' AND target_id='set'", 1]
    ]) expect(count(current, `${table} AND created_at='${now}'`), String(table)).toBe(n);
    for (const job of ["google_action='delete' AND dedupe_key GLOB 'transfer-delete:ledger:*'", "google_action='upsert' AND owner_id='set'"]) {
      expect(count(current, `calendar_sync_jobs WHERE ${job} AND created_at=datetime('${now}') AND updated_at='${now}'`), job).toBe(1);
    }
    const audit = db.sqlite.prepare("SELECT metadata_json FROM audit_logs").get()!;
    expect(JSON.parse(String(audit.metadata_json))).toMatchObject({ previousStoreId: booking.storeId, nextStoreId: "dest", version: 2,
      previousServices: ["menu-60", "menu-15"], nextServices: ["new", "another"], deviceId: "device-1", notify: false });
    expect(audit.metadata_json).not.toMatch(/group|price|hash|calendar|memo/);
    // A quiet move queues nothing, so the notices still waiting go out, with the new shop and time.
    expect(db.sqlite.prepare("SELECT status FROM notification_jobs ORDER BY id").all().map(({ status }) => status)).toEqual(["processing", "retryable", "queued", "queued"]);
    expect(messages(current)).toBe(4);
    await dispatchReservationReminders(db as unknown as D1Database, Date.parse(original) - 60_000);
    expect(count(current, "notification_jobs WHERE dedupe_key='reservation:set:template:reservation_reminder:revision:2'")).toBe(1);
  });

  it("keeps failed and dead customer notifications open after a transfer", async () => {
    exec(`INSERT INTO notification_jobs (id,dedupe_key,template_key,recipient_type,recipient_id,reservation_id,status,last_error) VALUES
      ('a','a','reservation_confirmed','customer','c','set','dead','line-http-401'),
      ('b','b','reservation_time_changed','customer','c','set','failed','line-http-500')`);
    expect((await send(current, path, await press())).status).toBe(200);
    expect(current.db.sqlite.prepare("SELECT status,last_error FROM notification_jobs ORDER BY id").all()).toEqual([
      { status: "dead", last_error: "line-http-401" }, { status: "failed", last_error: "line-http-500" }
    ]);
  });

  it("sends a notice still waiting with the new shop and time", async () => {
    exec(`INSERT INTO notification_jobs (id,dedupe_key,template_key,recipient_type,recipient_id,reservation_id,status,available_at)
      SELECT 'a','a','reservation_confirmed','customer',customer_id,id,'queued','2027-01-01T00:00:00.000Z' FROM reservations WHERE id='set';
      UPDATE stores SET name='New Shop' WHERE id='dest'`);
    expect((await send(current, path, await press({ start: jst("2027-01-09", "14:30") }))).status).toBe(200);
    const texts: string[] = [];
    await processDueLineNotificationJobs({
      db: current.phone.bindings.DB, env: { LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "token", ENVIRONMENT: "production" },
      fetcher: async (_url, init) => { texts.push(String(init?.body)); return Response.json({ sentMessages: [{ id: "sent" }] }); }
    });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("New Shop");
    expect(texts[0]).toContain("14:30");
  });

  it("logs a failed transfer preview", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(current.db, "batch").mockRejectedValueOnce(new Error("menu lookup failed"));
    expect(await preview()).toMatchObject({ status: 500, json: { error: "failed" } });
    expect(log).toHaveBeenCalledExactlyOnceWith("[app-api] transfer failed", { error: "menu lookup failed" });
  });

  it("uses the combo duration and hides incomplete combo prices", async () => {
    exec(`
      UPDATE reservations SET duration_minutes=25, end_at='2027-01-09T01:25:00.000Z' WHERE id='set';
      INSERT INTO reservation_services (reservation_id,service_id,display_order,name_snapshot,duration_minutes) VALUES ('set','menu-15',1,'two',10);
      UPDATE services SET id='next_hair_removal_full_60',price_label='1234' WHERE id='new';
      INSERT INTO services (id,store_id,name,duration_minutes,price_amount,combo_price_amount)
        VALUES ('next_facial_photo_30','dest','two',10,123,12)`);
    for (const prefix of [null, "group｜", " "]) {
      current.db.sqlite.prepare("UPDATE services SET combo_with_prefix=? WHERE name='two'").run(prefix);
      expect((await preview()).json).toMatchObject({ currentMinutes: 20, minutes: 30, prices: [{ to: "1,234円" }, { to: null }] });
    }
    exec("UPDATE services SET combo_price_amount=NULL,combo_with_prefix='group' WHERE name='two'");
    expect((await preview()).json.prices).toMatchObject([{ to: "1,234円" }, { to: null }]);
  });

  it.each([
    ["version", "UPDATE reservations SET version=2 WHERE id='set'", "changed"],
    ["destination", "DELETE FROM store_business_hours WHERE store_id='dest'; DELETE FROM services WHERE store_id='dest'; DELETE FROM stores WHERE id='dest'", "changed"],
    ["source menu", "DELETE FROM reservation_services WHERE service_id='menu-15'; DELETE FROM services WHERE id='menu-15'", "menu"],
    ["legacy name", "UPDATE services SET name='renamed' WHERE id='menu-60'", "changed", legacyMenu],
    ["legacy duration", "UPDATE services SET duration_minutes=45 WHERE id='menu-60'", "changed", legacyMenu]
  ])("checks %s between reading the selection and pricing it", async (_, sql, error, setup?: string) => {
    exec(setup ?? `INSERT INTO reservation_services (reservation_id,service_id,display_order,name_snapshot,duration_minutes) VALUES ('set','menu-15',1,'two',10);
      INSERT INTO services (id,store_id,name,duration_minutes) VALUES ('extra','dest','two',10)`);
    const { db } = current, batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation((statements) => {
      if (statements.some((s) => String(Reflect.get(s, "sql")).includes("combo_price_amount"))) exec(sql);
      return batch(statements);
    });
    expect((await preview()).json.error).toBe(error);
  });

  it("selects only the matching men's classification among identical menu names", async () => {
    exec(`${otherMenu}; UPDATE services SET mens_menu=1 WHERE id IN ('menu-60','extra')`);
    expect((await preview()).json.menuIds).toEqual(["extra"]);
  });

  it("rejects more menus than the booking limit even when they fit", async () => {
    for (let i = 1; i <= 12; i++) exec(`
      INSERT INTO services (id, store_id, name, duration_minutes) SELECT 'old${i}',store_id,'name${i}',5 FROM reservations WHERE id='set';
      INSERT INTO services (id, store_id, name, duration_minutes) VALUES ('next${i}','dest','name${i}',5);
      INSERT INTO reservation_services (reservation_id,service_id,display_order,name_snapshot,duration_minutes)
        VALUES ('set','old${i}',${i},'name${i}',5)`);
    expect((await preview()).json.error).toBe("menu");
  });

  it("uses the shorter destination duration for a legacy booking's primary when neither store has a calendar", async () => {
    exec(`UPDATE stores SET google_calendar_id=NULL; ${legacyMenu}`);
    const start = jst("2027-01-09", "14:00");
    const end = jst("2027-01-09", "14:30"), release = jst("2027-01-09", "14:35");
    const shown = await preview({ start });
    expect(shown.json).toMatchObject({ currentMinutes: 60, minutes: 30, end, release });
    const moved = await send(current, path, { ...proposal, start, seen: shown.json.seen, key: randomUUID() });
    expect(moved).toMatchObject({ status: 200, json: { booking: { end, release } } });
    expect(count(current, "reservations WHERE id='set' AND duration_minutes=35")).toBe(1);
    expect(count(current, "calendar_sync_jobs")).toBe(1);
    expect(count(current, "calendar_sync_jobs WHERE google_action='upsert'")).toBe(1);
    expect(messages(current)).toBe(0);
  });

  it("refuses a shared calendar in the preview and at commit", async () => {
    const body = await press();
    exec("UPDATE stores SET google_calendar_id='old-calendar' WHERE id='dest'");
    const before = records(current);
    expect(await preview()).toMatchObject({ status: 400, json: { error: "invalid" } });
    expect(await send(current, path, body)).toMatchObject({ status: 400, json: { error: "invalid" } });
    expect(records(current)).toBe(before);
  });

  it("waits for a deletion decision even after Google restores the event", async () => {
    const body = await press();
    exec(`${event}; ${deletion}; UPDATE reservations SET google_event_id=NULL WHERE id='set'; UPDATE google_calendar_events SET status='deleted'`);
    expect((await preview()).json.error).toBe("syncing");
    exec("UPDATE reservations SET google_event_id='restored' WHERE id='set'; UPDATE google_calendar_events SET status='active',google_event_id='restored'");
    const before = records(current);
    expect((await send(current, path, body)).json.error).toBe("syncing");
    expect(records(current)).toBe(before);
    expect(await rejectReservationDeleteConflict({
      db: current.phone.bindings.DB, admin, conflictId: "deleted", request: { idempotencyKey: randomUUID(), reason: null }, now: () => NOW
    })).toMatchObject({ ok: true });
    expect((await send(current, path, body)).status).toBe(200);
  });

  it("keeps an uncertain Google creation blocked through a manual retry", async () => {
    exec(`${syncing}; UPDATE calendar_sync_jobs SET status='queued'`);
    const body = await press();
    exec("UPDATE calendar_sync_jobs SET status='dead',attempts=5");
    expect(await retryAdminSyncJob({
      db: current.phone.bindings.DB, admin, request: { source: "calendar_sync_jobs", jobId: "sync", idempotencyKey: randomUUID() }, now: () => NOW
    })).toMatchObject({ ok: true });
    expect(count(current, "calendar_sync_jobs WHERE status='queued' AND attempts=0")).toBe(1);
    const before = records(current);
    expect((await preview()).json.error).toBe("syncing");
    expect((await send(current, path, body)).json.error).toBe("syncing");
    expect(records(current)).toBe(before);
    exec(`${event}; UPDATE calendar_sync_jobs SET status='succeeded'`);
    expect((await send(current, path, body)).status).toBe(200);
  });

  it("refuses an unsafe increment and a start at the request time during open hours", async () => {
    exec("UPDATE reservations SET version=9007199254740991 WHERE id='set'");
    expect((await preview({ version: Number.MAX_SAFE_INTEGER })).json.error).toBe("failed");
    exec("UPDATE reservations SET version=1 WHERE id='set'");
    vi.setSystemTime(jst("2027-01-09", "09:30"));
    expect((await preview({ start: jst("2027-01-09", "09:30") })).json.error).toBe("closed");
  });

  it("refuses invalid fields on both paths, a missing booking, the same store and a past or off-grid start", async () => {
    const body = await press();
    for (const fields of [{ version: 0 }, { version: 1.2 }, { version: "1" }, { version: Number.MAX_SAFE_INTEGER + 1 },
      { start: null }, { start: original.replace(".000", "") }, { start: jst("2027-01-09", "10:01") }, { storeId: false },
      { storeId: " " }, { storeId: "s".repeat(65) }, { storeId: booking.storeId }, { extra: true }]) {
      expect((await preview(fields)).json.error).toBe("invalid");
      expect((await send(current, path, { ...body, ...fields })).json.error).toBe("invalid");
    }
    for (const fields of [{ key: "x" }, { key: [body.key] }, { seen: [body.seen] }, { seen: "x" }, { seen: undefined }, { seen: "A".repeat(64) }]) {
      expect((await send(current, path, { ...body, ...fields })).json.error).toBe("invalid");
    }
    expect((await send(current, path + "-preview", body)).status).toBe(400);
    expect((await send(current, "/bookings/" + "i".repeat(129) + "/transfer-preview", proposal)).json.error).toBe("invalid");
    expect((await send(current, "/bookings/gone/transfer-preview", proposal)).json.error).toBe("gone");
    expect((await preview({ start: new Date(NOW).toISOString() })).json.error).toBe("closed");
    expect((await preview({ start: jst("2027-01-09", "16:30") })).json.error).toBe("closed");
    expect((await preview({ version: 2 })).json).toMatchObject({ error: "changed", booking: { version: 1 } });
    expect((await send(current, path, { ...body, seen: "0".repeat(64) })).json.error).toBe("changed");
    expect((await send(current, path, { ...body, start: jst("2027-01-09", "14:00") })).json.error).toBe("changed");
  });

  it.each([
    ["arrived", "UPDATE reservations SET checked_in_at=start_at WHERE id='set'", "done"],
    ["cancelled", "UPDATE reservations SET status='cancelled_by_admin' WHERE id='set'", "done"],
    ["started", "UPDATE reservations SET start_at='2027-01-07T03:00:00.000Z' WHERE id='set'", "done"],
    ["no chair", "UPDATE store_resources SET active=0 WHERE id='chair'", "invalid"],
    ["two chairs", "INSERT INTO store_resources (id,store_id,name) VALUES ('two','dest','two')", "invalid"],
    ["category", "UPDATE services SET name='other｜one' WHERE id='new'", "menu"],
    ["men's menu", "UPDATE services SET mens_menu=1 WHERE id='new'", "menu"],
    ["both classifications", "UPDATE services SET mens_menu=1 WHERE id IN ('menu-60','new')", "changed"],
    ["inactive", "UPDATE services SET active=0 WHERE id='new'", "menu"],
    ["ambiguous", otherMenu, "menu"],
    ["duplicate", "INSERT INTO reservation_services (reservation_id,service_id,display_order,name_snapshot,duration_minutes) VALUES ('set','menu-15',1,'group｜one',5)", "menu"],
    ["grid", "UPDATE services SET duration_minutes=17 WHERE id='new'", "menu"],
    ["length", "UPDATE services SET duration_minutes=240 WHERE id='new'", "menu"],
    ["old price", "UPDATE services SET price_label='changed' WHERE id='menu-60'", "changed"],
    ["new price", "UPDATE services SET price_amount=0 WHERE id='new'", "changed"],
    ["shorter standard", "UPDATE services SET duration_minutes=20 WHERE id='new'", "changed"],
    ["orphan ledger", event + "; UPDATE reservations SET google_event_id=NULL WHERE id='set'", "syncing"],
    ["missing ledger", "UPDATE reservations SET google_event_id='orphan' WHERE id='set'", "syncing"],
    ["old calendar", event + "; UPDATE google_calendar_events SET calendar_id='wrong'", "syncing"],
    ["old store", event + "; UPDATE google_calendar_events SET store_id='dest'", "syncing"],
    ["wrong event", event + "; UPDATE google_calendar_events SET google_event_id='wrong'", "syncing"],
    ["empty event", event + "; UPDATE google_calendar_events SET google_event_id=''; UPDATE reservations SET google_event_id='' WHERE id='set'", "syncing"],
    ["inactive ledger", event + "; UPDATE google_calendar_events SET status='cancelled'", "syncing"],
    ["unresolved ledger", event + "; UPDATE google_calendar_events SET status='conflict'; UPDATE reservations SET google_event_id=NULL", "syncing"],
    ["another owner", event + "; UPDATE reservations SET google_event_id='old-event' WHERE id='ask'", "syncing"],
    ["another block", event + `; INSERT INTO external_blocks (id,store_id,resource_id,source,status,start_at,end_at,google_event_id)
      SELECT 'other',store_id,resource_id,'admin_block','active',start_at,end_at,'old-event' FROM reservations WHERE id='ask'`, "syncing"],
    ["pending deletion", syncing + "; UPDATE calendar_sync_jobs SET status='dead',dedupe_key='transfer-delete:old'", "syncing"],
    ["processing", syncing, "syncing"],
    ["uncertain creation", syncing + "; UPDATE calendar_sync_jobs SET attempts=1,status='retryable'", "syncing"],
    ["memo", memo, "taken"],
    ["blocked", "UPDATE customers SET block_status='blocked'", "blocked"]
  ])("refuses %s before writing", async (_, sql, error) => {
    const body = await press();
    exec(sql);
    const before = records(current);
    if (error !== "changed") expect((await preview()).json.error).toBe(error);
    const result = await send(current, path, body);
    expect(result.json).toMatchObject({ ok: false, error });
    expect(records(current)).toBe(before);
  });

  it.each([
    ["device", "UPDATE app_devices SET stopped_at=paired_at", "stopped"],
    ["active", "UPDATE admin_users SET active=0 WHERE id='operator'", "stopped"],
    ["role", "UPDATE admin_users SET role='owner' WHERE id='operator'", "stopped"],
    ["assignment", "UPDATE admin_users SET staff_member_id='other-staff' WHERE id='operator'", "forbidden"],
    ["assigned store", "UPDATE staff_members SET store_id=(SELECT store_id FROM reservations WHERE id='set') WHERE id='staff'", "forbidden"],
    ["version", "UPDATE reservations SET version=2 WHERE id='set'", "changed"],
    ["arrival", "UPDATE reservations SET checked_in_at=start_at WHERE id='set'", "changed"],
    ["status", "UPDATE reservations SET status='cancelled_by_admin' WHERE id='set'", "changed"],
    ["length", "UPDATE reservations SET duration_minutes=80 WHERE id='set'", "changed"],
    ["old menu", "UPDATE reservation_services SET name_snapshot='other' WHERE reservation_id='set'", "changed"],
    ["missing menu", "DELETE FROM reservation_services WHERE reservation_id='set'", "changed"],
    ["primary", "UPDATE reservations SET service_id='menu-15' WHERE id='set'", "changed"],
    ["new menu", otherMenu, "changed"],
    ["men's menu", "UPDATE services SET mens_menu=1 WHERE id='new'", "changed"],
    ["price", "UPDATE services SET price_label='different' WHERE id='menu-60'", "changed"],
    ["calendar", "UPDATE stores SET google_calendar_id='other' WHERE id='dest'", "changed"],
    ["zone", "UPDATE stores SET timezone='UTC' WHERE id='dest'", "changed"],
    ["new chair", "INSERT INTO store_resources (id,store_id,name) VALUES ('two','dest','two')", "changed"],
    ["removed chair", "UPDATE store_resources SET active=0 WHERE store_id='dest'", "changed"],
    ["hours", "UPDATE store_business_hours SET closes_at='10:34' WHERE store_id='dest'", "closed"],
    ["closure", `INSERT INTO store_closures (id,store_id,starts_at,ends_at,source) VALUES ('off','dest','2027-01-09T01:34:00.000Z','2027-01-09T01:36:00.000Z','admin')`, "closed"],
    ["block", `INSERT INTO external_blocks (id,store_id,resource_id,source,status,start_at,end_at)
      VALUES ('x','dest','chair','admin_block','active','2027-01-09T01:34:00.000Z','2027-01-09T01:36:00.000Z')`, "taken"],
    ["memo", memo, "taken"],
    ["sibling", "INSERT INTO customers (id,display_name,phone_hash,block_status) VALUES ('second','other','hash','blocked')", "blocked"],
    ["account", "UPDATE reservations SET line_identity_id=NULL WHERE id='set'", "changed"],
    ["sync", syncing, "syncing"],
    ["open deletion", deletion, "syncing"],
    ["claimed approval", deletion + "; UPDATE google_calendar_conflicts SET resolution_status='approved_as_cancel'", "syncing"],
    ["claimed rejection", deletion + "; UPDATE google_calendar_conflicts SET resolution_status='rejected'", "syncing"],
    ["ledger", "UPDATE google_calendar_events SET google_event_id='other'", "syncing"]
  ])("rechecks %s at the transfer batch", async (_, sql, error) => {
    exec(`${event};
      INSERT INTO staff_members (id,store_id,display_name,role) VALUES ('staff','dest','a','staff'),('other-staff','dest','b','staff');
      UPDATE admin_users SET staff_member_id='staff' WHERE id='operator'`);
    const body = await press();
    let before = "";
    beforeTransfer(() => { exec(sql); before = records(current); });
    const response = await send(current, path, body);
    expect(response.json).toMatchObject({ ok: false, error });
    expect(records(current)).toBe(before);
    expect(await ask(current, "transfer", body.key)).toEqual(error === "stopped" ? { ok: false, error } : { ok: true, done: false });
  });

  it.each(["chair", "customer", "phone"])("loses the last slot to another booking by %s", async (kind) => {
    const fields = { start: jst("2027-01-09", "14:00") };
    const body = await press(fields), error = kind === "chair" ? "taken" : "double";
    let before = "";
    beforeTransfer(() => {
      exec("INSERT INTO customers (id,display_name) VALUES ('second','other')");
      current.shop.book({ id: "other", start: jst("2027-01-09", "14:30"), minutes: 5, locks: false,
        customer: kind === "customer" ? booking.customerId : "second" });
      if (kind === "chair") exec(`
        UPDATE reservations SET store_id='dest',resource_id='chair',service_id='new' WHERE id='other';
        INSERT INTO slot_locks (id,store_id,resource_id,slot_at,owner_type,owner_id,lock_status)
          SELECT 'l',store_id,resource_id,start_at,'reservation',id,'confirmed' FROM reservations WHERE id='other'`);
      else exec(`INSERT INTO customer_time_locks (id,customer_id,slot_at,owner_type,owner_id,lock_status,phone_hash)
        SELECT 't',customer_id,start_at,'reservation',id,'confirmed',${kind === "phone" ? "'hash'" : "NULL"} FROM reservations WHERE id='other'`);
      before = records(current);
    });
    expect((await send(current, path, body)).json.error).toBe(error);
    expect(records(current)).toBe(before);
    expect((await preview(fields)).json.error).toBe(error);
  });

  it.each([
    "UPDATE ON reservations", "INSERT ON reservation_services", "INSERT ON slot_locks", "INSERT ON customer_time_locks",
    "INSERT ON audit_logs", "INSERT ON idempotency_keys WHEN NEW.scope='admin_action'", "INSERT ON calendar_sync_jobs WHEN NEW.google_action='delete'",
    "INSERT ON calendar_sync_jobs WHEN NEW.google_action='upsert'", "UPDATE ON idempotency_keys"
  ])("rolls back a missed %s", async (operation) => {
    exec(event);
    const body = await press(), before = records(current);
    exec(`CREATE TEMP TRIGGER missed BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    expect((await send(current, path, body)).json.error).toBe("changed");
    expect(records(current)).toBe(before);
  });

  it.each(["DELETE ON reservation_services", "INSERT ON slot_lock_history", "INSERT ON calendar_sync_jobs WHEN NEW.google_action='upsert'"])(
    "keeps the old store, menus, locks, and event on failed %s", async (operation) => {
      exec(event);
      const body = await press(), before = records(current);
      exec(`CREATE TEMP TRIGGER failed BEFORE ${operation} BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
      expect((await send(current, path, body)).json.error).toBe("failed");
      expect(records(current)).toBe(before);
    }
  );

  it("replays only its own result even after the group closes and expires at exactly 24 hours", async () => {
    vi.setSystemTime(NOW + 500);
    exec("UPDATE reservations SET status='rejected' WHERE id='ask'");
    const { db, phone } = current, other = anotherOperator(db), body = await press();
    const [a, b] = await Promise.all([send(current, path, body), send(current, path, body)]);
    expect(a.status).toBe(200);
    expect(b.json).toEqual(a.json);
    expect(count(current, "audit_logs")).toBe(1);
    expect(count(current, "calendar_sync_jobs")).toBe(1);
    const before = records(current);
    expect((await send(current, path, { ...body, start: LATER, storeId: "missing", seen: "1".repeat(64) })).json).toEqual(a.json);
    for (const storeId of [" ", "a".repeat(65), 123]) {
      expect((await send(current, path, { ...body, storeId })).json.error).toBe("invalid");
    }
    expect((await send(current, "/bookings/ask/transfer", body)).json.error).toBe("done");
    expect((await phone.send("POST", path, body, other)).json.error).toBe("done");
    expect((await phone.send("GET", "/sent/transfer/" + body.key, undefined, other)).json.done).toBe(false);
    expect((await ask(current, "move", body.key)).done).toBe(false);
    closed.add("transfer");
    expect((await send(current, path, body)).json.error).toBe("off");
    expect((await preview()).json.error).toBe("off");
    vi.setSystemTime(NOW + 500 + 86_399_999);
    expect(await ask(current, "transfer", body.key)).toEqual({ ok: true, done: true, booking: (await phone.send("GET", "/bookings/set")).json.booking, tell: "none" });
    vi.setSystemTime(NOW + 500 + 86_400_000);
    expect(await ask(current, "transfer", body.key)).toEqual({ ok: true, done: false });
    expect(records(current)).toBe(before);
  });

  it("settles after losing the commit response and returns the current booking on inquiry", async () => {
    const google = vi.fn(), line = vi.fn();
    current.phone.bindings.GOOGLE_SYNC_QUEUE = { send: google } as unknown as Queue;
    current.phone.bindings.LINE_NOTIFICATION_QUEUE = { send: line } as unknown as Queue;
    const body = await press();
    beforeTransfer(() => { throw new Error("lost"); }, true);
    const response = await send(current, path, body);
    expect(response.status).toBe(200);
    exec("UPDATE reservations SET version=3 WHERE id='set'");
    expect(await ask(current, "transfer", body.key)).toMatchObject({ done: true, tell: "none", booking: { version: 3 } });
    expect(google).toHaveBeenCalledTimes(1);
    expect(line).not.toHaveBeenCalled();
    expect(count(current, "calendar_sync_jobs")).toBe(1);
  });

  it("never mistakes a pending or unrelated key for a transfer", async () => {
    const body = await press();
    expect((await send(current, path, body)).status).toBe(200);
    exec("UPDATE idempotency_keys SET status='started'");
    expect((await send(current, path, body)).json.error).toBe("running");
    exec("UPDATE idempotency_keys SET status='failed'");
    expect((await ask(current, "transfer", body.key)).done).toBe(false);
    expect((await send(current, path, body)).json.error).toBe("done");
    exec("UPDATE idempotency_keys SET status='succeeded', target_type='customer'");
    expect((await ask(current, "transfer", body.key)).done).toBe(false);
    expect((await send(current, path, body)).json.error).toBe("done");
  });

  it("reports gone if the successful transfer's booking was later erased", async () => {
    const body = await press();
    expect((await send(current, path, body)).status).toBe(200);
    exec("UPDATE reservations SET status='cancelled_by_admin'; UPDATE calendar_sync_jobs SET status='succeeded'");
    expect(await executeAdminCustomerDelete({ db: current.phone.bindings.DB, admin, customerId: booking.customerId })).toMatchObject({ ok: true });
    expect(await ask(current, "transfer", body.key)).toEqual({ ok: false, error: "gone" });
    expect((await send(current, path, body)).json.error).toBe("gone");
  });

  it("settles only one of two simultaneous presses", async () => {
    const body = await press();
    const results = await Promise.all([send(current, path, body), send(current, path, { ...body, key: randomUUID() })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(count(current, "idempotency_keys")).toBe(1);
    expect(count(current, "audit_logs")).toBe(1);
  });
});

describe("series", () => {
  const proposal = { customerId: booking.customerId, storeId: booking.storeId, menuIds: ["menu-15"], first: LATER, weeks: 2, count: 3 };
  const preview = (fields = {}) => send(current, "/series/preview", { ...proposal, ...fields });
  const press = async (fields = {}) => {
    const result = await preview(fields);
    expect(result).toMatchObject({ status: 200, json: { ok: true, seen: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    return { ...proposal, ...fields, key: randomUUID(), seen: result.json.seen };
  };
  const commit = (body: Record<string, unknown>) => send(current, "/series", body);
  const exec = (sql: string) => current.db.sqlite.exec(sql);
  const third = jst("2027-02-05", "15:00");
  const beforeWrite = (interrupt: () => void, after = false) => {
    const { db } = current, batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      const write = statements.some((s) => String(Reflect.get(s, "sql")).includes("'staff', ?, 'admin_reservation_series_created'"));
      if (write && !after) interrupt();
      const result = await batch(statements);
      if (write && after) interrupt();
      return result;
    });
  };

  it("checks only the requested days, beyond the desk, and keeps the original first as the anchor", async () => {
    const fields = { weeks: 4, count: 4, changes: [{ index: 1, start: jst("2027-01-08", "16:05") }] };
    const starts = [fields.changes[0].start, third, jst("2027-03-05", "15:00"), jst("2027-04-02", "15:00")];
    const before = records(current);
    expect((await preview(fields)).json).toMatchObject({ tell: "line", items: starts.map((start, i) => ({
      index: i + 1, start, end: new Date(Date.parse(start) + 900_000).toISOString(),
      release: new Date(Date.parse(start) + 1_200_000).toISOString(), alternatives: []
    })) });
    expect(records(current)).toBe(before);
    const body = await press(fields);
    const now = new Date(NOW).toISOString();
    beforeWrite(() => vi.setSystemTime(NOW + 60_000));
    const result = await commit(body);
    expect(result).toMatchObject({ status: 200, json: { ok: true, tell: "line", bookings: starts.map((start) => ({
      start, status: "confirmed", version: 1, customer: { id: booking.customerId }, menus: [{ id: "menu-15" }]
    })) } });
    const ids = (result.json.bookings as { id: string }[]).map((r) => r.id);
    const { db, phone } = current;
    const desk = (await phone.send("GET", "/desk")).json;
    expect(desk.to).toBe("2027-03-24");
    expect(JSON.stringify(desk.bookings)).not.toContain(ids[3]);
    for (const [table, n] of [
      ["reservations", 4], ["reservation_services", 4], ["slot_locks", 16], ["customer_time_locks", 16], ["slot_lock_history", 16],
      ["audit_logs", 5], ["idempotency_keys", 5]
    ]) expect(count(current, `${table} WHERE created_at='${now}'`), String(table)).toBe(n);
    expect(count(current, `calendar_sync_jobs WHERE created_at=datetime('${now}') AND updated_at='${now}'`)).toBe(4);
    expect(count(current, "idempotency_keys WHERE status='succeeded'")).toBe(5);
    const audit = db.sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE action='admin_reservation_series_created'").get()!;
    expect(JSON.parse(String(audit.metadata_json))).toEqual({ bookingIds: ids, storeId: booking.storeId, tell: "line", deviceId: "device-1" });
    expect(count(current, "audit_logs WHERE actor_id='operator' AND json_extract(metadata_json,'$.deviceId')='device-1'")).toBe(5);
    expect(db.sqlite.prepare("SELECT template_key, payload_json, available_at, updated_at FROM notification_jobs").all()).toEqual([{
      template_key: "reservation_series_confirmed", payload_json: JSON.stringify(ids.map((id) => ({ id, version: 1 }))), available_at: now, updated_at: now
    }]);
    const fetcher = vi.fn(async () => new Response("{}"));
    await processDueLineNotificationJobs({ db: db as unknown as D1Database, env: { LINE_CHANNEL_ID: "channel", LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "test" },
      fetcher, now: () => NOW });
    expect(fetcher).toHaveBeenCalledTimes(1);
    exec("UPDATE store_settings SET reservation_reminder_offset_minutes=60");
    for (const start of starts) await dispatchReservationReminders(db as unknown as D1Database, Date.parse(start) - 60_000);
    expect(count(current, "notification_jobs WHERE template_key='reservation_reminder'")).toBe(4);
  });

  it("logs a failed series preview", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = current.db.prepare.bind(current.db);
    vi.spyOn(current.db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM store_resources")) throw new Error("chair lookup failed");
      return prepare(sql);
    });
    expect(await preview()).toMatchObject({ status: 500, json: { error: "failed" } });
    expect(log).toHaveBeenCalledExactlyOnceWith("[app-api] series failed", { error: "chair lookup failed" });
  });

  it("replays only the original operator, customer and shop and returns current bookings in the original order", async () => {
    const { phone, db } = current, other = anotherOperator(db);
    const google = vi.fn(), line = vi.fn();
    phone.bindings.MINIMO_SYNC_MODE = "apply";
    phone.bindings.GOOGLE_SYNC_QUEUE = { send: google } as unknown as Queue;
    phone.bindings.LINE_NOTIFICATION_QUEUE = { send: line } as unknown as Queue;
    const body = await press(), { key } = body;
    expect(await ask(current, "series", key)).toEqual({ ok: true, done: false });
    beforeWrite(() => { throw new Error("answer lost"); }, true);
    const made = await commit(body);
    expect(made.status).toBe(200);
    const ids = (made.json.bookings as { id: string }[]).map((b) => b.id);
    expect(google.mock.calls.filter(([message]) => message.type === "google_sync_job_available")).toHaveLength(ids.length);
    expect(google.mock.calls.filter(([message]) => message.type === "minimo_close_v1").map(([message]) => message.reservationId)).toEqual(ids);
    expect(line).toHaveBeenCalledTimes(1);
    google.mockClear();
    line.mockClear();
    expect(await commit(body)).toMatchObject({ status: 200, json: made.json });
    db.sqlite.prepare("UPDATE reservations SET version=2, status='cancelled_by_admin' WHERE id=?").run(ids[1]);
    exec("UPDATE line_identities SET official_friend_status='blocked'");
    const previous = records(current);
    const prepare = vi.spyOn(db, "prepare");
    const bookings = [{ id: ids[0] }, { id: ids[1], status: "cancelled", version: 2 }, { id: ids[2] }];
    expect(await commit({ ...body, quiet: true, count: 2, first: AT })).toMatchObject({ status: 200, json: { tell: "line", bookings } });
    expect(prepare.mock.calls.some(([sql]) => sql.includes("FROM store_resources"))).toBe(false);
    expect(await ask(current, "series", key)).toMatchObject({ ok: true, done: true, bookings, tell: "line" });
    expect(google).not.toHaveBeenCalled();
    expect(line).not.toHaveBeenCalled();
    expect(await ask(current, "create", key)).toEqual({ ok: true, done: false });
    for (const changed of [{ customerId: "other" }, { storeId: "other" }]) {
      expect(await commit({ ...body, ...changed })).toMatchObject({ status: 409, json: { error: "done" } });
    }
    expect((await phone.send("POST", "/series", body, other)).json.error).toBe("done");
    expect((await phone.send("GET", `/sent/series/${key}`, undefined, other)).json).toEqual({ ok: true, done: false });
    closed.add("series");
    expect(await ask(current, "series", key)).toMatchObject({ done: true, bookings });
    expect((await commit(body)).json.error).toBe("off");
    expect((await preview()).json.error).toBe("off");
    expect(records(current)).toBe(previous);
    expect(messages(current)).toBe(1);
  });

  it("refuses the original POST after a customer merge but shows current bookings on inquiry", async () => {
    const { db, phone } = current, body = await press();
    const made = await commit(body);
    expect(made.status).toBe(200);
    const admin = { id: "operator", email: PERSON, role: "system_admin", staff_member_id: null, store_id: null } as const;
    db.sqlite.prepare("UPDATE customers SET phone_hash='same' WHERE id=?").run(body.customerId);
    exec("INSERT INTO customers (id, display_name, phone_hash) VALUES ('target', 'target', 'same')");
    expect(await executeAdminCustomerMerge({ db: phone.bindings.DB, admin, sourceId: body.customerId, targetId: "target" })).toMatchObject({ ok: true });
    const bookings = (made.json.bookings as { id: string }[]).map(({ id }) => ({ id, customer: { id: "target" } }));
    expect(await ask(current, "series", body.key)).toMatchObject({ done: true, bookings });
    expect(await commit(body)).toMatchObject({ status: 409, json: { error: "done" } });
  });

  it("rejects malformed fields, limits, duplicate indices and out-of-order changes", async () => {
    const change = { index: 2, start: jst("2027-01-22", "16:00") };
    for (const fields of [
      { key: randomUUID() }, { seen: "a".repeat(64) }, { extra: 1 }, { customerId: "" }, { storeId: 1 }, { quiet: null },
      { first: LATER.replace(".000", "") }, { first: jst("2027-01-08", "15:01") }, { first: null },
      { weeks: 0, count: 2, changes: [change] }, { weeks: 9 }, { weeks: 1.5 }, { weeks: "2" }, { count: 1 }, { count: 5 }, { count: 2.5 }, { count: "3" },
      { menuIds: [] }, { menuIds: ["menu-15", "menu-15"] }, { menuIds: ["menu-15", ""] }, { menuIds: [5] },
      { changes: {} }, { changes: [null] }, { changes: [change, change] }, { changes: [{ ...change, extra: 0 }] },
      ...[0, 4, 1.5, "2"].map((index) => ({ changes: [{ ...change, index }] })),
      ...[null, LATER, AT, third, jst("2027-02-06", "10:00"), jst("2027-01-22", "16:03"),
        jst("2027-01-08", "15:15"), jst("2027-02-05", "14:45")].map((start) => ({ changes: [{ index: 2, start }] }))
    ]) expect(await preview(fields), JSON.stringify(fields)).toMatchObject({ status: 400, json: { error: "invalid" } });
    const valid = await press();
    for (const fields of [{ storeId: "" }, { key: [valid.key] }, { seen: [valid.seen] }, { key: "A".repeat(8) + valid.key.slice(8) }, { key: 5 }, { key: undefined }, { seen: 9 }, { seen: "x".repeat(64) },
      { seen: undefined }, { extra: 0 }]) {
      expect(await commit({ ...valid, ...fields })).toMatchObject({ status: 400, json: { error: "invalid" } });
    }
    expect(count(current, "idempotency_keys")).toBe(0);
  });

  it("rejects too many menus even when they all fit", async () => {
    for (let i = 0; i < 13; i++) current.db.sqlite.prepare(
      "INSERT INTO services (id,store_id,name,duration_minutes) VALUES (?,?,'test',5)"
    ).run(String(i), booking.storeId);
    expect((await preview({ menuIds: Array.from({ length: 13 }, (_, i) => String(i)) })).json.error).toBe("invalid");
  });

  it("keeps the last JST day of week 26, the future boundary and the service order", async () => {
    const fields = { first: jst("2027-01-21", "15:00"), weeks: 8, count: 4 };
    const result = await preview({ ...fields, menuIds: ["menu-15", "menu-60"] });
    expect((result.json.items as unknown[])[3]).toEqual({ index: 4, start: jst("2027-07-08", "15:00"),
      end: jst("2027-07-08", "16:15"), release: jst("2027-07-08", "16:20"), alternatives: [] });
    expect((await preview({ ...fields, first: jst("2027-01-22", "10:00") })).json.error).toBe("invalid");
    expect((await preview({ changes: [{ index: 3, start: jst("2027-07-09", "00:00") }] })).json.error).toBe("invalid");
    expect((await preview({ first: jst("9999-12-31", "10:00") })).json.error).toBe("invalid");
    expect((await preview({ first: new Date(NOW).toISOString() })).json.error).toBe("closed");
    expect((await preview({ customerId: "missing" })).json.error).toBe("gone");
    expect((await preview({ storeId: "missing" })).json.error).toBe("invalid");
    expect((await preview({ menuIds: ["missing"] })).json.error).toBe("invalid");
    expect((await preview({ weeks: 1, count: 2 })).status).toBe(200);
  });

  it("suggests the closest same-day openings before yesterday and tomorrow, never overlapping adjacent bookings", async () => {
    const { shop } = current;
    shop.block("google_calendar", jst("2027-01-08", "15:15"), jst("2027-01-08", "15:20"));
    const prepare = vi.spyOn(current.db, "prepare");
    const { items } = (await preview()).json as { items: { alternatives: string[] }[] };
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("FROM store_business_hours"))).toHaveLength(3);
    expect(items[0]).toMatchObject({ reason: "taken", alternatives: ["14:55", "14:50", "14:45"].map((t) => jst("2027-01-08", t)) });
    expect(items[1].alternatives).toEqual([]);
    shop.close(jst("2027-01-08", "11:05"), jst("2027-01-09", "00:00"), null);
    shop.close(jst("2027-01-07", "00:00"), jst("2027-01-07", "18:40"), null);
    const closed = await preview();
    expect((closed.json.items as unknown[])[0]).toMatchObject({ reason: "closed", alternatives: [
      jst("2027-01-07", "18:40"), jst("2027-01-09", "15:00"), jst("2027-01-09", "14:55")
    ] });
    const adjacent = await preview({ changes: [{ index: 2, start: jst("2027-01-09", "14:55") }] });
    expect((adjacent.json.items as unknown[])[0]).toMatchObject({ alternatives: [
      jst("2027-01-07", "18:40"), jst("2027-01-09", "14:35"), jst("2027-01-09", "14:30")
    ] });
    expect((await preview({ first: jst("2027-01-08", "18:45") })).json.items).toMatchObject([
      { reason: "closed" }, { reason: "closed" }, { reason: "closed" }
    ]);
  });

  it("uses the shop's local hours for preview, alternatives and commit, with a JST cutoff", async () => {
    exec("UPDATE stores SET timezone='UTC'");
    const closed = await press({ count: 2 });
    const alternatives = ["10:00", "10:05", "10:10"].map((time) => `2027-01-08T${time}:00.000Z`);
    expect(await commit(closed)).toMatchObject({ status: 400, json: { error: "closed", items: [
      { reason: "closed", alternatives }, { reason: "closed" }
    ] } });
    expect((await preview({ changes: [{ index: 3, start: "2027-07-08T15:00:00.000Z" }] })).json.error).toBe("invalid");
    const body = await press({ first: "2027-01-12T18:40:00.000Z", count: 2, menuIds: ["menu-15", "menu-60"] });
    expect((await commit(body)).json.error).toBe("closed");
    const open = await press({ first: "2027-01-12T17:40:00.000Z", count: 2, menuIds: body.menuIds });
    expect(await commit(open)).toMatchObject({ status: 200, json: { bookings: [
      { start: open.first, release: "2027-01-12T19:00:00.000Z" }, { start: "2027-01-26T17:40:00.000Z" }
    ] } });
    expect((await preview({ first: open.first, count: 2 })).json.items).toMatchObject([{ reason: "taken" }, { reason: "taken" }]);
  });

  it("offers and books both occurrences of a repeated local time", async () => {
    exec("UPDATE stores SET timezone='Australia/Lord_Howe'; UPDATE store_business_hours SET opens_at='01:30', closes_at='01:55' WHERE id='a0'");
    const first = "2027-04-03T14:35:00.000Z", second = "2027-04-03T15:05:00.000Z";
    const fields = { first, count: 2, changes: [{ index: 2, start: second }] };
    expect((await preview(fields)).json.items).toMatchObject([{ alternatives: [] }, { alternatives: [] }]);
    expect(await commit(await press(fields))).toMatchObject({ status: 200, json: { bookings: [{ start: first }, { start: second }] } });
  });

  it("checks local start and release when the clock skips an hour", async () => {
    exec("UPDATE stores SET timezone='America/New_York'; UPDATE store_business_hours SET opens_at='01:30', closes_at='02:30' WHERE id='a0'");
    expect((await preview({ first: "2027-03-14T06:40:00.000Z", count: 2 })).json.items).toMatchObject([{ reason: "closed" }, {}]);
    exec("UPDATE store_business_hours SET opens_at='02:30', closes_at='03:30' WHERE id='a0'");
    const body = await press({ first: "2027-03-14T07:00:00.000Z", count: 2 });
    expect((await commit(body)).status).toBe(200);
  });

  it("checks blocks at a local opening that still falls on the previous JST day", async () => {
    exec("UPDATE stores SET timezone='Pacific/Auckland'; UPDATE store_business_hours SET opens_at='02:00' WHERE opens_at='10:00'");
    const first = "2027-01-11T13:00:00.000Z";
    current.shop.block("google_calendar", first, "2027-01-11T13:05:00.000Z");
    expect((await preview({ first })).json.items).toMatchObject([{ reason: "taken" }, {}, {}]);
  });

  it("offers only free times after the preceding release and within the horizon", async () => {
    const first = jst("2027-07-08", "10:00");
    current.shop.close(jst("2027-07-08", "10:20"), jst("2027-07-09", "00:00"), null);
    const fields = { first, count: 2, changes: [{ index: 2, start: jst("2027-07-08", "10:20") }] };
    expect((await preview(fields)).json.items).toMatchObject([{ alternatives: [] }, { reason: "closed", alternatives: [] }]);
  });

  it("returns a fresh third row if another device takes it at commit, with no partial series", async () => {
    const body = await press();
    let competing = "";
    beforeWrite(() => {
      current.shop.book({ id: "competing", start: third, minutes: 15 });
      competing = records(current);
    });
    expect(await commit(body)).toMatchObject({ status: 409, json: { error: "taken", items: [
      { start: LATER }, { index: 2 }, { index: 3, start: third, reason: "taken", alternatives: [
        jst("2027-02-05", "14:40"), jst("2027-02-05", "15:20"), jst("2027-02-05", "14:35")
      ] }
    ] } });
    expect(records(current)).toBe(competing);
  });

  it.each(["customer", "phone"])("checks the %s lock even in the last five minutes", async (kind) => {
    const { db } = current;
    db.sqlite.prepare("UPDATE customers SET phone_hash='same' WHERE id=?").run(booking.customerId);
    const body = await press();
    const owner = kind === "phone" ? "other" : booking.customerId;
    exec("INSERT INTO customers (id,display_name) VALUES ('other','fixture')");
    db.sqlite.prepare(`INSERT INTO customer_time_locks (id,customer_id,slot_at,owner_type,owner_id,lock_status,phone_hash)
      VALUES ('other',?,?,'reservation','set','confirmed',?)`).run(owner, jst("2027-02-05", "15:15"), kind === "phone" ? "same" : null);
    const before = records(current), attempted = vi.fn();
    beforeWrite(attempted);
    const fresh = (await preview()).json.items;
    expect(fresh).toMatchObject([{}, {}, { reason: "double" }]);
    expect(await commit(body)).toMatchObject({ status: 409, json: { error: "double", items: fresh } });
    expect(records(current)).toBe(before);
    expect(attempted).not.toHaveBeenCalled();
  });

  it.each([
    ["quiet", "none", 0], ["unlinked", "none", 0], ["ambiguous", "none", 0],
    ["blocked link", "none", 0], ["limit", "none", 0], ["soft", "unlikely", 1]
  ])("keeps the original forecast for %s", async (kind, tell, jobs) => {
    if (kind === "unlinked") exec("DELETE FROM line_identities");
    if (kind === "ambiguous") current.shop.line("extra", booking.customerId);
    if (kind === "blocked link") exec("UPDATE line_identities SET official_friend_status='blocked'");
    if (kind === "limit" || kind === "soft") current.shop.quota(kind === "limit" ? 200 : 180);
    const line = vi.fn();
    current.phone.bindings.LINE_NOTIFICATION_QUEUE = { send: line } as unknown as Queue;
    const body = await press({ quiet: kind === "quiet" });
    expect(await commit(body)).toMatchObject({ status: 200, json: { tell } });
    expect(messages(current)).toBe(jobs);
    expect(line).toHaveBeenCalledTimes(jobs);
    expect(await ask(current, "series", body.key)).toMatchObject({ done: true, tell });
  });

  it("rejects a stale selection, duration or delivery forecast before claiming a number", async () => {
    const body = await press({ menuIds: ["menu-60", "menu-15"] });
    for (const changed of [{ menuIds: ["menu-15", "menu-60"] }, { count: 2 }, { quiet: true }, { first: AT },
      { seen: "0".repeat(64) }, { changes: [{ index: 2, start: jst("2027-01-22", "15:05") }] }]) {
      expect((await commit({ ...body, ...changed })).json.error).toBe("changed");
    }
    current.shop.quota(180);
    expect((await commit(body)).json.error).toBe("changed");
    current.shop.quota(0);
    const adjacent = await press({ changes: [{ index: 2, start: jst("2027-01-08", "15:20") }] });
    exec("UPDATE services SET duration_minutes=20 WHERE id='menu-15'");
    expect((await commit(body)).json.error).toBe("changed");
    expect((await commit(adjacent)).json.error).toBe("changed");
    expect(count(current, "idempotency_keys")).toBe(0);
  });

  it.each([
    ["id", "UPDATE services SET id='other' WHERE id='menu-15'"],
    ["store", `DELETE FROM services WHERE id='menu-15';
      INSERT INTO services (id,store_id,name,duration_minutes)
        SELECT 'menu-15',id,'Head',15 FROM stores WHERE id<>(SELECT store_id FROM reservations LIMIT 1) LIMIT 1`]
  ])("rechecks menu %s before creating any child", async (_, sql) => {
    const body = await press({ menuIds: ["menu-60", "menu-15"] }), attempted = vi.fn(() => 1);
    current.db.sqlite.function("attempted", attempted);
    beforeWrite(() => exec(`${sql}; CREATE TEMP TRIGGER started BEFORE INSERT ON reservations BEGIN SELECT attempted(); END`));
    expect((await commit(body)).json.error).toBe("changed");
    expect(attempted).not.toHaveBeenCalled();
  });

  it.each([
    ["device", "UPDATE app_devices SET stopped_at='stopped'", "stopped"],
    ["active", "UPDATE admin_users SET active=0", "stopped"],
    ["role", "UPDATE admin_users SET role='owner'", "stopped"],
    ["assignment", "UPDATE admin_users SET staff_member_id=(SELECT id FROM staff_members LIMIT 1) WHERE id='operator'", "forbidden"],
    ["archive", "UPDATE customers SET archived_at='archived'", "gone"],
    ["merge", "UPDATE customers SET merged_into_id=(SELECT other.id FROM customers other WHERE other.id<>customers.id LIMIT 1) WHERE id=(SELECT customer_id FROM reservations LIMIT 1)", "gone"],
    ["block", "UPDATE customers SET block_status='blocked'", "blocked"],
    ["phone", "UPDATE customers SET phone_hash='new'", "changed"],
    ["resource", "INSERT INTO store_resources (id, store_id, name) SELECT 'other',store_id,'other' FROM reservations LIMIT 1", "changed"],
    ["menu name", "UPDATE services SET name='changed' WHERE id='menu-15'", "changed"],
    ["duration", "UPDATE services SET duration_minutes=25 WHERE id='menu-15'", "changed"],
    ["menu state", "UPDATE services SET active=0 WHERE id='menu-15'", "changed"],
    ["hours", "UPDATE store_business_hours SET closes_at='15:15' WHERE opens_at='14:00'", "closed"],
    ["timezone", "UPDATE stores SET timezone='UTC'", "changed"],
    ["link", "UPDATE line_identities SET line_user_id='other'", "changed"],
    ["friendship", "UPDATE line_identities SET official_friend_status='blocked'", "changed"],
    ["quota", "UPDATE line_quota_snapshots SET total_usage=200", "changed"],
    ["soft cap", "UPDATE line_quota_snapshots SET total_usage=180", "changed"]
  ])("rechecks %s in the batch", async (_, sql, error) => {
    current.shop.quota(0);
    const body = await press(), before = records(current);
    beforeWrite(() => exec(sql));
    expect((await commit(body)).json).toMatchObject({ ok: false, error });
    expect(records(current)).toBe(before);
  });

  it.each(["closure", "external"])("checks a late %s during cleanup even without a lock", async (kind) => {
    const body = await press(), before = records(current);
    const start = jst("2027-02-05", "15:15"), end = jst("2027-02-05", "15:16");
    beforeWrite(() => kind === "closure" ? current.shop.close(start, end, null) : current.shop.block("google_calendar", start, end));
    const error = kind === "closure" ? "closed" : "taken";
    expect((await commit(body)).json).toMatchObject({ error, items: [{}, {}, { reason: error }] });
    expect(records(current)).toBe(before);
  });

  it.each([
    "INSERT ON reservations", "INSERT ON reservation_services", "INSERT ON slot_locks", "INSERT ON customer_time_locks",
    "INSERT ON slot_lock_history", "INSERT ON calendar_sync_jobs", "INSERT ON notification_jobs",
    "INSERT ON audit_logs WHEN NEW.action='admin_reservation_created'",
    "INSERT ON audit_logs WHEN NEW.action='admin_reservation_series_created'",
    "INSERT ON idempotency_keys WHEN NEW.scope='admin_action'",
    "UPDATE ON idempotency_keys WHEN NEW.target_type='reservation'",
    "UPDATE ON idempotency_keys WHEN NEW.target_type='customer'"
  ])("rolls back on a missed %s", async (trigger) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = await press(), before = records(current);
    exec(`CREATE TEMP TRIGGER skip BEFORE ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
    expect(await commit(body)).toMatchObject({ status: 500, json: { error: "failed" } });
    expect(log).toHaveBeenCalledExactlyOnceWith("[app-api] series write failed", { error: expect.stringContaining("CHECK constraint failed") });
    expect(records(current)).toBe(before);
  });

  it("allows only one of two operators to take the same series", async () => {
    const body = await press(), other = anotherOperator(current.db);
    const results = await Promise.all([commit(body), current.phone.send("POST", "/series", { ...body, key: randomUUID() }, other)]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.find((result) => result.status === 409)?.json).toMatchObject({
      error: "taken", items: [{ reason: "taken" }, { reason: "taken" }, { reason: "taken" }]
    });
    expect(messages(current)).toBe(1);
    expect(count(current, "calendar_sync_jobs")).toBe(3);
  });

  it.each([true, false])("recovers a success just after the first lookup even with quiet=%s", async (quiet) => {
    const body = await press(), { db } = current, prepare = db.prepare.bind(db);
    let winner: Awaited<ReturnType<typeof commit>> | undefined;
    const lookup = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (!sql.includes("FROM idempotency_keys") || !sql.includes("scope = 'admin_action'")) return prepare(sql);
      lookup.mockRestore();
      return watchDatabase(db, async (_, when) => {
        if (when === "after") winner = await commit(body);
      }).prepare(sql);
    });
    const retry = await commit({ ...body, quiet });
    expect(winner?.status).toBe(200);
    expect(retry.json).toEqual(winner?.json);
    expect(messages(current)).toBe(1);
  });

  it("settles concurrent sends once", async () => {
    const body = await press();
    const google = vi.fn(), line = vi.fn();
    current.phone.bindings.GOOGLE_SYNC_QUEUE = { send: google } as unknown as Queue;
    current.phone.bindings.LINE_NOTIFICATION_QUEUE = { send: line } as unknown as Queue;
    const [one, two] = await Promise.all([commit(body), commit(body)]);
    expect(one.status).toBe(200);
    expect(two.json).toEqual(one.json);
    expect(google).toHaveBeenCalledTimes(body.count);
    expect(line).toHaveBeenCalledTimes(1);
    expect(messages(current)).toBe(1);
    expect(count(current, "calendar_sync_jobs")).toBe(3);
    expect(count(current, "audit_logs")).toBe(4);
  });

  it("expires the parent at exactly 24 hours, without reusing a child or extending the result", async () => {
    vi.setSystemTime(NOW + 731);
    const body = await press({ first: third }), { key } = body;
    expect((await commit(body)).status).toBe(200);
    vi.setSystemTime(NOW + 86_400_730);
    expect((await commit(body)).status).toBe(200);
    expect(await ask(current, "series", key)).toMatchObject({ done: true });
    vi.setSystemTime(NOW + 86_400_731);
    expect(await ask(current, "series", key)).toEqual({ ok: true, done: false });
    expect((await commit({ ...await press({ first: jst("2027-02-05", "16:00") }), key })).status).toBe(200);
    expect(messages(current)).toBe(2);
  });

  it("hides an unsettled or unreadable result and never re-executes it", async () => {
    const body = await press(), { key } = body;
    expect((await commit(body)).status).toBe(200);
    const parent = `WHERE idempotency_key='app:series:${key}'`;
    for (const change of ["status='started'", "status='failed'", "target_type='reservation'", "target_id='unknown'", "request_hash=NULL"]) {
      exec(`SAVEPOINT original; UPDATE idempotency_keys SET ${change} ${parent}`);
      expect(await ask(current, "series", key)).toEqual({ ok: true, done: false });
      expect((await commit(body)).json.error).toBe(change.includes("started") ? "running" : "done");
      exec("ROLLBACK TO original; RELEASE original");
    }
    exec("DELETE FROM audit_logs WHERE action='admin_reservation_series_created'");
    expect(await ask(current, "series", key)).toEqual({ ok: false, error: "failed" });
    expect((await commit(body)).status).toBe(500);
    expect(messages(current)).toBe(1);
  });

  it("limits only new commits and replays a saved number even at the limit", async () => {
    const body = await press();
    const events = "rate_limit_events WHERE action='admin_mutation'";
    expect(count(current, events)).toBe(0);
    const made = await commit(body);
    expect(made.status).toBe(200);
    expect(await commit(body)).toMatchObject({ status: 200, json: made.json });
    expect(count(current, events)).toBe(1);
    const hash = await hashRateLimitKey("admin_mutation", "operator");
    const insert = current.db.sqlite.prepare("INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at) VALUES (?, 'admin_mutation', ?, ?)");
    for (let i = 1; i < 300; i++) insert.run(String(i), hash, new Date(NOW).toISOString());
    expect(await commit(body)).toMatchObject({ status: 200, json: made.json });
    expect(await commit(await press())).toMatchObject({ status: 429, json: { error: "wait" } });
    expect(messages(current)).toBe(1);
  });

  it("rejects a blocked phone and rechecks it inside the batch", async () => {
    current.db.sqlite.prepare("UPDATE customers SET phone_hash='shared' WHERE id=?").run(booking.customerId);
    const body = await press();
    beforeWrite(() => exec("INSERT INTO customers (id,display_name,phone_hash,block_status) VALUES ('blocked','fixture','shared','blocked')"));
    expect(await commit(body)).toMatchObject({ status: 409, json: { error: "blocked" } });
    expect((await preview()).json.error).toBe("blocked");
    expect(count(current, "idempotency_keys")).toBe(0);
  });

  it("retains the request clock while building today's candidates", async () => {
    const { db } = current, prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM store_business_hours")) vi.setSystemTime(NOW + 86_400_000);
      return prepare(sql);
    });
    const result = await preview({ first: jst("2027-01-07", "15:00") });
    expect((result.json.items as unknown[])[0]).not.toHaveProperty("reason");
  });

  it("does not present a partial result if an original booking disappears", async () => {
    const body = await press();
    const made = await commit(body);
    const id = (made.json.bookings as { id: string }[])[2].id;
    for (const table of ["slot_locks", "customer_time_locks"]) current.db.sqlite.prepare(`DELETE FROM ${table} WHERE owner_id=?`).run(id);
    current.db.sqlite.prepare("DELETE FROM reservations WHERE id=?").run(id);
    expect(await ask(current, "series", body.key)).toEqual({ ok: false, error: "gone" });
  });

  it("does not start any child when the parent claim missed", async () => {
    const { sqlite } = current.db, attempted = vi.fn(() => 1);
    const body = await press();
    sqlite.function("attempted", attempted);
    exec(`CREATE TEMP TRIGGER missed BEFORE INSERT ON idempotency_keys WHEN NEW.idempotency_key='app:series:${body.key}' BEGIN SELECT RAISE(IGNORE); END;
      CREATE TEMP TRIGGER started BEFORE INSERT ON reservations BEGIN SELECT attempted(); END`);
    expect((await commit(body)).status).toBe(500);
    expect(attempted).not.toHaveBeenCalled();
  });

  it("requires the matching parent audit for a successful number", async () => {
    const body = await press();
    expect((await commit(body)).status).toBe(200);
    for (const changed of ["actor_id='other'", "target_type='reservation'", "target_id='other'", "action='other'"]) {
      exec(`SAVEPOINT original; UPDATE audit_logs SET ${changed} WHERE action='admin_reservation_series_created'`);
      expect(await ask(current, "series", body.key)).toEqual({ ok: false, error: "failed" });
      exec("ROLLBACK TO original; RELEASE original");
    }
  });

  it("counts a send after the quota snapshot even if it arrives at commit", async () => {
    current.shop.quota(199);
    const body = await press();
    beforeWrite(() => exec(`
      INSERT INTO notification_jobs (id,dedupe_key,template_key,recipient_type,recipient_id,status) VALUES ('j','j','test','customer','other','succeeded');
      INSERT INTO notification_logs (id,notification_job_id,template_key,recipient_type,recipient_id,attempt,status,sent_count,created_at)
        VALUES ('log','j','test','customer','other',1,'succeeded',1,'2027-01-07T02:59:00.000Z')`));
    expect(await commit(body)).toMatchObject({ status: 409, json: { error: "changed" } });
    expect(count(current, "calendar_sync_jobs")).toBe(0);
  });
});
