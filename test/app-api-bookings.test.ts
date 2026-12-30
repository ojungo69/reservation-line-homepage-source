import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppFixture } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const off = vi.hoisted(() => new Set<string>());
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (...[env, group]: Parameters<typeof real.isAppApiEnabled>) => !off.has(group) && real.isAppApiEnabled(env, group) };
});

// 2027-01-07 is a Thursday; noon in Japan.
const NOW = Date.parse("2027-01-07T03:00:00.000Z");
let db: SqliteD1Database;
let phone: ReturnType<typeof createAppFixture>;
let shop: ReturnType<typeof createShop>;

const get = async (path: string) => (await phone.send("GET", path)).json as Record<string, never>;
const search = async (text: unknown) => (await phone.send("POST", "/customers/search", { text })).json as unknown as { customers: { id: string }[] };

beforeEach(() => {
  off.clear();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  db = createMigratedSqliteD1();
  shop = createShop(db);
  phone = createAppFixture(db, { LINE_CHANNEL_ID: "channel" });
  shop.line("hana-line", "hana");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.sqlite.close();
});

describe("GET /bookings/:id", () => {
  it("carries everything one decision needs", async () => {
    shop.book({ id: "last", start: jst("2026-12-20", "10:00"), minutes: 60, status: "completed", menus: ["menu-60", "menu-15"] });
    shop.book({ id: "next", start: jst("2027-01-20", "15:00"), minutes: 15 });
    shop.book({ id: "ask", status: "pending_approval", start: jst("2027-01-22", "10:00"), minutes: 60, expires: "2027-01-08T00:00:00.000Z", line: "hana-line" });
    db.sqlite.exec("INSERT INTO customer_visits (id, customer_id, store_id, visited_at, visit_source, recorded_by) VALUES ('v1', 'hana', 'kyoto', '2026-12-20', 'phone_admin_completed', 'test')");
    expect(await get("/bookings/ask")).toEqual({
      ok: true,
      booking: expect.objectContaining({ id: "ask", status: "pending", version: 1 }),
      customer: {
        id: "hana", name: "Hana", kana: null, phoneTail: "1234", visits: 1,
        last: { start: jst("2026-12-20", "10:00"), storeId: "kyoto", menuIds: ["menu-60", "menu-15"], menuText: "menu-60 then、menu-15 then" },
        next: { start: jst("2027-01-20", "15:00"), storeId: "kyoto" }
      },
      phone: "09000001234", notes: { allergy: "an allergy", memo: "a memo" }, can: { approve: "line", reject: "line" }, clashes: []
    });
  });

  it("names what came in from outside over the treatment, but not over the cleaning after it", async () => {
    const at = (time: string) => jst("2027-01-22", time), ids = async () => ((await get("/bookings/ask")).clashes as { start: string; end: string; label: string }[]).map(({ start, end, label }) => [start, end, label]);
    shop.book({ id: "ask", status: "pending_approval", start: at("10:00"), minutes: 60, line: "hana-line" });
    shop.block("google_calendar", at("11:00"), at("11:30"));
    shop.block("google_calendar", at("09:30"), at("10:00"));
    expect(await ids()).toEqual([]);
    shop.block("minimo", at("10:55"), at("11:30"), "someone's name");
    shop.block("google_calendar", at("09:00"), at("10:05"), " 買い出し ");
    expect(await ids()).toEqual([[at("09:00"), at("10:05"), "買い出し"], [at("10:55"), at("11:30"), "ミニモの予約"]]);
  });

  it.each([
    ["a request from someone who is no longer a friend", { status: "pending_approval", line: "gone-line" }, { reject: "none" }],
    ["a request without LINE", { status: "pending_approval" }, { reject: "none" }],
    ["a request whose visit should have begun", { status: "pending_approval", line: "hana-line", start: jst("2027-01-07", "11:30") }, { reject: "line" }],
    ["a booking to come", { line: "hana-line" }, { move: "line", revise: "line", cancel: "line" }],
    ["a booking to come whose customer blocked the account", { line: "gone-line" }, { move: "none", revise: "none", cancel: "none" }],
    ["a booking that has begun", { start: jst("2027-01-07", "11:30") }, {}],
    ["a customer who has arrived", { checkedIn: "2027-01-07T02:00:00.000Z" }, {}],
    ["a visit that is over", { status: "completed" }, {}]
  ])("offers what can be done with %s", async (_name, values, can) => {
    shop.line("gone-line", "mao", "blocked");
    shop.book({ id: "it", start: jst("2027-01-08", "10:00"), minutes: 60, ...values });
    expect((await get("/bookings/it")).can).toEqual(can);
  });

  it.each([
    ["answer", {}, { move: "line", revise: "line", cancel: "line" }], ["change", { approve: "line", reject: "line" }, {}],
    ["edit", { approve: "line", reject: "line" }, { move: "line", cancel: "line" }]
  ])("offers nothing of the group %s while it is switched off", async (group, ask, next) => {
    off.add(group);
    shop.book({ id: "ask", status: "pending_approval", start: jst("2027-01-22", "10:00"), minutes: 60, line: "hana-line" });
    shop.book({ id: "next", start: jst("2027-01-20", "15:00"), minutes: 15, line: "hana-line" });
    expect([(await get("/bookings/ask")).can, (await get("/bookings/next")).can]).toEqual([ask, next]);
  });

  it.each([[179, "line"], [180, "unlikely"], [199, "unlikely"], [200, "none"]])("with %i of 200 LINE messages used, promises: %s", async (used, tell) => {
    shop.quota(used);
    shop.book({ id: "it", start: jst("2027-01-08", "10:00"), minutes: 60, line: "hana-line" });
    expect((await get("/bookings/it")).can).toEqual({ move: tell, revise: tell, cancel: tell });
  });

  it("does not count on a plan without a limit, and counts what was sent since the snapshot", async () => {
    shop.book({ id: "it", start: jst("2027-01-08", "10:00"), minutes: 60, line: "hana-line" });
    shop.quota(900, null);
    expect((await get("/bookings/it")).can).toEqual({ move: "line", revise: "line", cancel: "line" });
    shop.quota(199);
    db.sqlite.exec(`
      INSERT INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id, status, available_at) VALUES ('j', 'j', 'reservation_confirmed', 'customer', 'hana', 'succeeded', '2027-01-07T02:57:00.000Z');
      INSERT INTO notification_logs (id, notification_job_id, template_key, recipient_type, recipient_id, attempt, status, sent_count, created_at)
        VALUES ('n', 'j', 'reservation_confirmed', 'customer', 'hana', 1, 'succeeded', 1, '2027-01-07T02:58:00.000Z');
    `);
    expect((await get("/bookings/it")).can).toEqual({ move: "none", revise: "none", cancel: "none" });
  });

  it("lets go of a request whose deadline has passed", async () => {
    shop.book({ id: "late", status: "pending_approval", start: jst("2027-01-22", "10:00"), minutes: 60, expires: "2027-01-07T02:00:00.000Z", line: "hana-line" });
    const { booking, can } = await get("/bookings/late");
    expect([booking, can]).toEqual([expect.objectContaining({ status: "expired" }), {}]);
    expect(await phone.send("GET", "/bookings/none")).toMatchObject({ status: 404, json: { error: "gone" } });
  });
});

describe("customers", () => {
  it("looks up the LINE account of a customer by the customer", async () => {
    const prepare = vi.spyOn(db, "prepare");
    await search("");
    const sql = prepare.mock.calls.map(([text]) => text).find((text) => text.includes("li.official_friend_status")) ?? "";
    const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((step) => String(step.detail));
    expect(plan.filter((detail) => detail.startsWith("SEARCH li "))).toEqual([expect.stringContaining("idx_line_identities_customer")]);
  });

  beforeEach(() => {
    db.sqlite.exec(`
      UPDATE customers SET display_name = '佐藤　花', display_name_kana = 'サトウ ハナ' WHERE id = 'hana';
      UPDATE customers SET display_name = 'Mao Ito', display_name_kana = 'イトウ　マオ', phone_normalized = '0751112222' WHERE id = 'mao';
      INSERT INTO customers (id, display_name, display_name_kana) VALUES ('rin', '鈴木 凛', 'すずき リン'), ('emi', 'エミリ', NULL);
      INSERT INTO customers (id, display_name, archived_at) VALUES ('hidden', '佐藤 隠', '2027-01-01T00:00:00.000Z');
      INSERT INTO customers (id, display_name, merged_into_id) VALUES ('merged', '佐藤 旧', 'hana');
    `);
  });

  it.each([
    ["佐藤", ["hana"]], ["佐藤花", ["hana"]], ["藤 花", ["hana"]], ["さとう", ["hana"]], ["ｻﾄｳ", ["hana"]], ["ハナ", ["hana"]], ["mao", ["mao"]], ["ＭＡＯ ito", ["mao"]],
    ["1234", ["hana"]], ["090-0000", ["hana"]], ["+81 90 0000 1234", ["hana"]], ["0751112222", ["mao"]], ["12", []], ["100%", []], ["_", []],
    ["すずき", ["rin"]], ["スズキ", ["rin"]], ["すずきリン", ["rin"]], ["えみり", ["emi"]], ["エミリ", ["emi"]], ["090.0000.1234", ["hana"]]
  ])("finds %s", async (text, ids) => {
    expect((await search(text)).customers.map(({ id }) => id)).toEqual(ids);
  });

  it("lists whoever came last when nothing is typed, and refuses what is not text", async () => {
    shop.book({ start: jst("2027-01-05", "10:00"), minutes: 60, customer: "mao", status: "completed" });
    shop.book({ start: jst("2027-01-04", "10:00"), minutes: 60, status: "completed" });
    expect((await search(" ")).customers.map(({ id }) => id).slice(0, 2)).toEqual(["mao", "hana"]);
    for (const text of [undefined, 1, "x".repeat(101)]) expect((await phone.send("POST", "/customers/search", { text })).status).toBe(400);
  });

  it("shows one customer with what is ahead and what is past", async () => {
    shop.book({ id: "ahead", start: jst("2027-01-20", "15:00"), minutes: 15 });
    shop.book({ id: "asked", status: "pending_approval", start: jst("2027-01-09", "15:00"), minutes: 15, expires: "2027-01-08T00:00:00.000Z" });
    shop.book({ id: "past", start: jst("2027-01-04", "10:00"), minutes: 60, status: "no_show", menus: ["menu-60"] });
    shop.book({ id: "refused", start: jst("2027-01-25", "10:00"), minutes: 60, status: "rejected", locks: false });
    expect(await get("/customers/hana")).toMatchObject({
      customer: { id: "hana", last: null, next: { start: jst("2027-01-09", "15:00") } }, phone: "09000001234", notes: { memo: "a memo" }, tell: "line",
      next: [{ id: "asked" }, { id: "ahead" }], past: [{ id: "past", status: "no_show", menus: [{ id: "menu-60", name: "menu-60 then" }] }]
    });
    expect((await get("/customers/mao")).tell).toBe("none");
    shop.line("second", "hana");
    expect((await get("/customers/hana")).tell).toBe("none");
    expect((await phone.send("GET", "/customers/merged")).status).toBe(404);
  });
});
