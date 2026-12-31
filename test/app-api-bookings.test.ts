import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approveReservationDeleteAsCancel } from "../src/admin/conflict-resolutions";
import { executeAdminCustomerDelete } from "../src/admin/customer-delete";
import { executeAdminCustomerMerge } from "../src/admin/customer-merge";
import { runRetentionSweepPhase1 } from "../src/retention-sweep";
import { createAppFixture, PERSON } from "./helpers/app-device";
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
  it("still opens the booking with a malformed fee audit, even with visits off", async () => {
    shop.book({ id: "r", status: "no_show", start: jst("2027-01-06", "10:00"), minutes: 60 });
    db.sqlite.exec(`INSERT INTO audit_logs (id, actor_type, action, target_type, target_id, metadata_json)
      VALUES ('bad', 'staff', 'reservation.cancellation_fee_update', 'reservation', 'r', '{')`);
    off.add("visit");
    expect(await get("/bookings/r")).toMatchObject({ ok: true, booking: { id: "r" } });
    off.clear();
    expect(await get("/bookings/r")).toMatchObject({ fee: { state: "cleared", receivedAt: null } });
  });

  it("carries everything one decision needs", async () => {
    shop.book({ id: "last", start: jst("2026-12-20", "10:00"), minutes: 60, status: "completed", menus: ["menu-60", "menu-15"] });
    shop.book({ id: "next", start: jst("2027-01-20", "15:00"), minutes: 15 });
    shop.book({ id: "ask", status: "pending_approval", start: jst("2027-01-22", "10:00"), minutes: 60, expires: "2027-01-08T00:00:00.000Z", line: "hana-line" });
    db.sqlite.exec("INSERT INTO customer_visits (id, customer_id, store_id, visited_at, visit_source, recorded_by) VALUES ('v1', 'hana', 'kyoto', '2026-12-20', 'phone_admin_completed', 'test')");
    expect(await get("/bookings/ask")).toEqual({
      ok: true,
      attendance: "unrecorded", attendanceActions: [], canWriteNote: false, canReceive: false, visit: null,
      fee: { version: 1, state: "none", unpaidAt: null, receivedAt: null },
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
    ["a booking to come", { line: "hana-line" }, { move: "line", revise: "line", transfer: "none", cancel: "line" }],
    ["a booking to come whose customer blocked the account", { line: "gone-line" }, { move: "none", revise: "none", transfer: "none", cancel: "none" }],
    ["a booking that has begun", { start: jst("2027-01-07", "11:30") }, {}],
    ["a customer who has arrived", { checkedIn: "2027-01-07T02:00:00.000Z" }, {}],
    ["a visit that is over", { status: "completed" }, {}]
  ])("offers what can be done with %s", async (_name, values, can) => {
    shop.line("gone-line", "mao", "blocked");
    shop.book({ id: "it", start: jst("2027-01-08", "10:00"), minutes: 60, ...values });
    expect((await get("/bookings/it")).can).toEqual(can);
  });

  it.each([
    ["answer", {}, { move: "line", revise: "line", transfer: "none", cancel: "line" }], ["change", { approve: "line", reject: "line" }, {}],
    ["edit", { approve: "line", reject: "line" }, { move: "line", transfer: "none", cancel: "line" }],
    ["transfer", { approve: "line", reject: "line" }, { move: "line", revise: "line", cancel: "line" }]
  ])("offers nothing of the group %s while it is switched off", async (group, ask, next) => {
    off.add(group);
    shop.book({ id: "ask", status: "pending_approval", start: jst("2027-01-22", "10:00"), minutes: 60, line: "hana-line" });
    shop.book({ id: "next", start: jst("2027-01-20", "15:00"), minutes: 15, line: "hana-line" });
    expect([(await get("/bookings/ask")).can, (await get("/bookings/next")).can]).toEqual([ask, next]);
  });

  it.each([
    ["blocked", "UPDATE customers SET block_status = 'blocked' WHERE id = 'hana'"],
    ["blocked under another name", `UPDATE customers SET phone_hash = 'same' WHERE id = 'hana';
      INSERT INTO customers (id, display_name, phone_hash, block_status) VALUES ('twin', '佐藤 双', 'same', 'blocked')`],
    ["archived", "UPDATE customers SET archived_at = '2027-01-01T00:00:00.000Z' WHERE id = 'hana'"]
  ])("does not offer a change that would be refused for a customer who is %s", async (_, change) => {
    shop.book({ id: "it", start: jst("2027-01-08", "10:00"), minutes: 60, line: "hana-line" });
    db.sqlite.exec(change);
    expect((await get("/bookings/it")).can).toEqual({ move: "line", cancel: "line" });
  });

  it.each([[179, "line"], [180, "unlikely"], [199, "unlikely"], [200, "none"]])("with %i of 200 LINE messages used, promises: %s", async (used, tell) => {
    shop.quota(used);
    shop.book({ id: "it", start: jst("2027-01-08", "10:00"), minutes: 60, line: "hana-line" });
    expect((await get("/bookings/it")).can).toEqual({ move: tell, revise: tell, transfer: "none", cancel: tell });
  });

  it("does not count on a plan without a limit, and counts what was sent since the snapshot", async () => {
    shop.book({ id: "it", start: jst("2027-01-08", "10:00"), minutes: 60, line: "hana-line" });
    shop.quota(900, null);
    expect((await get("/bookings/it")).can).toEqual({ move: "line", revise: "line", transfer: "none", cancel: "line" });
    shop.quota(199);
    db.sqlite.exec(`
      INSERT INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id, status, available_at) VALUES ('j', 'j', 'reservation_confirmed', 'customer', 'hana', 'succeeded', '2027-01-07T02:57:00.000Z');
      INSERT INTO notification_logs (id, notification_job_id, template_key, recipient_type, recipient_id, attempt, status, sent_count, created_at)
        VALUES ('n', 'j', 'reservation_confirmed', 'customer', 'hana', 1, 'succeeded', 1, '2027-01-07T02:58:00.000Z');
    `);
    expect((await get("/bookings/it")).can).toEqual({ move: "none", revise: "none", transfer: "none", cancel: "none" });
  });

  it("requires answer for the series switch and both routes", async () => {
    off.add("answer");
    expect((await get("/desk")).series).toBe(false);
    for (const path of ["/series", "/series/preview"]) {
      expect(await phone.send("POST", path, {})).toMatchObject({ status: 404, json: { error: "off" } });
    }
  });

  it("closes transfer when change is off too", async () => {
    off.add("change");
    expect((await get("/desk")).transfers).toBe(false);
    for (const path of ["transfer", "transfer-preview"]) {
      expect(await phone.send("POST", "/bookings/it/" + path, {})).toMatchObject({ status: 404, json: { error: "off" } });
    }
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

describe("visit details", () => {
  it("separates check-in from completion and offers only the actions whose time has come", async () => {
    const start = NOW - 60 * 60_000;
    shop.book({ id: "visit", start: new Date(start).toISOString(), minutes: 60, checkedIn: new Date(start).toISOString() });
    for (const [at, actions] of [[start - 1, []], [start, ["no-show"]], [NOW - 1, ["no-show"]], [NOW, ["complete", "no-show"]]] as const) {
      vi.setSystemTime(at);
      expect(await get("/bookings/visit")).toMatchObject({
        booking: { status: "visited" }, attendance: "checked_in", attendanceActions: actions, visit: null, canWriteNote: false
      });
    }
    expect(await get("/desk")).toMatchObject({ bookings: [{ attendance: "checked_in", hasVisitNote: false }] });
    db.sqlite.exec("UPDATE reservations SET status = 'no_show' WHERE id = 'visit'");
    expect(await get("/bookings/visit")).toMatchObject({
      attendance: "no_show", attendanceActions: ["restore-completed"], fee: { state: "cleared" }, canReceive: false
    });
    vi.setSystemTime(NOW - 1);
    expect((await get("/bookings/visit")).attendanceActions).toEqual([]);
    vi.setSystemTime(start - 1);
    db.sqlite.exec("UPDATE reservations SET status = 'completed' WHERE id = 'visit'");
    expect((await get("/bookings/visit")).attendanceActions).toEqual([]);
    db.sqlite.exec("UPDATE reservations SET status='confirmed', cancellation_fee_unpaid_at=start_at WHERE id='visit'");
    expect((await get("/bookings/visit")).canReceive).toBe(false);
  });

  it("keeps notes with their own booking when another booking shares the customer and store", async () => {
    for (const id of ["one", "two"]) {
      shop.book({ id, status: "completed", start: jst("2027-01-06", "10:00"), minutes: 60, locks: false });
    }
    db.sqlite.exec(`INSERT INTO customer_visits (id, customer_id, reservation_id, store_id, visited_at, visit_source, recorded_by, treatment_notes)
      SELECT id, customer_id, id, store_id, start_at, 'reservation_completed', 'test', 'private-note' FROM reservations WHERE id='one'`);
    expect(await get("/bookings/two")).toMatchObject({ visit: null, canWriteNote: false, booking: { hasVisitNote: false } });
  });

  it("shows only the matching valid visit in detail, and only its presence in summaries", async () => {
    const id = shop.book({ status: "completed", start: jst("2027-01-06", "10:00"), minutes: 60 });
    const { customer_id: customer } = db.sqlite.prepare("SELECT customer_id FROM reservations WHERE id = ?").get(id)!;
    db.sqlite.prepare(`INSERT INTO customer_visits (id, customer_id, reservation_id, store_id, visited_at, visit_source, recorded_by, treatment_notes)
      SELECT 'v', customer_id, id, store_id, start_at, 'reservation_completed', 'test', 'private-note' FROM reservations WHERE id = ?`).run(id);
    const detail = () => get(`/bookings/${id}`), history = () => get(`/customers/${customer}`);
    expect(await detail()).toMatchObject({
      attendance: "completed", attendanceActions: ["correct-no-show"], visit: { id: "v", note: "private-note", noteVersion: 1 }, canWriteNote: true
    });
    const desk = await get("/desk"), person = await history();
    expect(desk).toMatchObject({ bookings: [{ attendance: "completed", hasVisitNote: true }] });
    expect(person).toMatchObject({ past: [{ attendance: "completed", visitId: "v", hasVisitNote: true }] });
    expect(JSON.stringify([desk, person])).not.toMatch(/private-note|unpaidAt|receivedAt/);
    off.add("visit");
    expect(await detail()).not.toHaveProperty("visit");
    expect(await detail()).not.toHaveProperty("booking.hasVisitNote");
    expect(await detail()).not.toHaveProperty("attendanceActions");
    expect(JSON.stringify([await get("/desk"), await history()])).not.toMatch(/hasVisitNote|visitId|attendance/);
    off.clear();
    db.sqlite.exec("INSERT INTO customers (id, display_name) VALUES ('second', 'second')");
    for (const sql of [
      "UPDATE customer_visits SET status='voided', voided_by='test', voided_at=visited_at, void_reason='test'",
      "UPDATE customer_visits SET customer_id='second'",
      "UPDATE customer_visits SET store_id=(SELECT id FROM stores WHERE id != customer_visits.store_id LIMIT 1)",
      "UPDATE reservations SET status='no_show'",
      "UPDATE customers SET archived_at='2027-01-01'"
    ]) {
      db.sqlite.exec(sql);
      expect(await detail(), sql).toMatchObject({ visit: null, canWriteNote: false });
      db.sqlite.exec(`UPDATE reservations SET status='completed';
        UPDATE customer_visits SET status='valid', voided_by=NULL, voided_at=NULL, void_reason=NULL,
          customer_id=(SELECT customer_id FROM reservations), store_id=(SELECT store_id FROM reservations)`);
    }
  });
});

describe("POST /fees/search", () => {
  const fees = (body: unknown) => phone.send("POST", "/fees/search", body);
  it("pages all dates by unpaid time and ID even when the cursor row is received", async () => {
    const start = jst("2026-11-01", "10:00"), unpaidAt = new Date(NOW).toISOString();
    for (let i = 201; i >= 0; i--) {
      shop.book({ id: String(i).padStart(3, "0"), start, minutes: 60, status: i ? "no_show" : "confirmed",
        menus: i === 201 ? ["menu-15", "menu-60"] : [], locks: false });
    }
    db.sqlite.prepare("UPDATE reservations SET cancellation_fee_unpaid_at = ? WHERE id != '200'").run(unpaidAt);
    db.sqlite.exec("UPDATE reservations SET cancellation_fee_unpaid_at = start_at WHERE id = '201'");
    expect(await get("/desk")).toMatchObject({ requests: [], bookings: [], alerts: [{ kind: "push" }] });
    const first = await fees({});
    expect(first.status).toBe(200);
    const items = first.json.items as { bookingId: string }[];
    expect(items).toHaveLength(200);
    expect(items[0]).toMatchObject({
      bookingId: "201", version: 1, storeId: expect.any(String), start, end: jst("2026-11-01", "11:00"),
      customer: { id: expect.any(String), name: expect.any(String) }, menus: [{ id: "menu-15", name: "menu-15 then" }, { id: "menu-60" }],
      fee: { state: "unpaid", version: 1, unpaidAt: start, receivedAt: null }, canReceive: true
    });
    expect(items[1]).toMatchObject({ bookingId: "000", canReceive: false, menus: [{ id: "menu-60" }] });
    expect(first.json.next).toEqual({ unpaidAt, id: "198" });
    db.sqlite.exec("UPDATE reservations SET cancellation_fee_unpaid_at=NULL WHERE id='198'");
    expect((await fees({ after: first.json.next })).json).toMatchObject({ items: [{ bookingId: "199" }], next: null });
    expect((await fees({})).json.next).toBeNull();
  });

  it("distinguishes a bad cursor, an empty page and a failed read", async () => {
    const cursor = { unpaidAt: new Date(NOW).toISOString(), id: "x" };
    for (const body of [[], { key: "x" }, { after: null }, { after: [] }, { after: {} }, { after: { ...cursor, id: "" } },
      { after: { ...cursor, unpaidAt: "2027-02-30T01:00:00.000Z" } }, { after: { ...cursor, extra: 1 } }]) {
      expect(await fees(body)).toMatchObject({ status: 400, json: { error: "invalid" } });
    }
    expect((await fees({})).json).toEqual({ ok: true, items: [], next: null });
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("AS cancellationFeeUnpaidAt")) throw new Error("unavailable");
      return prepare(sql);
    });
    expect((await fees({})).json).toEqual({ ok: false, error: "failed" });
  });
});

describe("find", () => {
  const admin = { id: "operator", email: PERSON, role: "system_admin", staff_member_id: null, store_id: null } as const;
  const start = jst("2026-03-01", "00:00");
  const post = (body: unknown) => phone.send("POST", "/bookings/search", body);
  const ids = async (body: unknown) => {
    const result = await post(body);
    expect(result.status).toBe(200);
    return (result.json.items as { booking: { id: string } }[]).map(({ booking }) => booking.id);
  };
  const book = (id: string, status = "confirmed", customer = "first", at = start) =>
    shop.book({ id, start: at, minutes: 60, status, customer, locks: false });
  const history = (path: string, body: unknown = {}) => phone.send("POST", path + "/history", body);
  const at = "2027-01-01T00:00:00.000Z";
  const audit = (id: string, type: string, target: string, action: string, data: unknown = null, actor = "staff", time = at) =>
    db.sqlite.prepare(`INSERT INTO audit_logs (id, actor_type, actor_id, target_type, target_id, action, metadata_json, created_at)
      VALUES (?, ?, 'operator', ?, ?, ?, ?, ?)`).run(id, actor, type, target, action, JSON.stringify(data), time);

  beforeEach(() => {
    db.sqlite.exec(`INSERT INTO customers (id, display_name, display_name_kana, phone_normalized) VALUES
      ('first', 'Test　A', 'テスト ア', '00001234567'), ('second', 'Test B', NULL, NULL)`);
  });

  it("keeps literal filters together and finds an old cancellation by a retired second snapshot", async () => {
    shop.book({ id: "old", status: "cancelled_by_customer", start, minutes: 60, customer: "first", menus: ["menu-60", "menu-15"], locks: false });
    for (let i = 0; i < 12; i++) book(`later-${i}`, "completed", "first", jst("2026-05-01", "10:00"));
    book("legacy", "cancelled_by_admin", "second");
    db.sqlite.exec(`UPDATE reservation_services SET name_snapshot = 'Old %_ option' WHERE display_order = 1;
      UPDATE services SET name = 'renamed', active = 0 WHERE id = 'menu-15'`);
    const { booking } = await get("/bookings/old");
    const storeId = (booking as { storeId: string }).storeId;
    const filters = { text: "てすとあ", from: "2026-03-01", to: "2026-03-01", storeId, menu: "%_ Op", status: "cancelled" };
    const result = await post(filters);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(result.json).toEqual({ ok: true, items: [{ booking, phoneTail: "4567" }], next: null });
    expect(await ids({ menu: "renamed" })).toEqual([]);
    expect(await ids({ menu: "%_" })).toEqual(["old"]);
    expect(await ids({ menu: "Body", status: "cancelled" })).toEqual(["legacy"]);
    expect((await post({ menu: "Body", text: "test b" })).json).toMatchObject({ items: [{ phoneTail: null }] });
    for (const text of ["ｱ", "Ｔｅｓｔ A", "1-23"]) expect(await ids({ ...filters, text })).toEqual(["old"]);
    for (const wrong of [{ text: "test b" }, { text: "12" }, { storeId: "other" }, { menu: "no" }, { status: "visited" },
      { from: "2026-03-02", to: "2026-03-02" }]) expect(await ids({ ...filters, ...wrong })).toEqual([]);
    expect(db.sqlite.prepare("SELECT count(*) AS n FROM audit_logs").get()?.n).toBe(0);
  });

  it("ignores spaces on both sides of a menu search and keeps full-width symbols literal", async () => {
    shop.book({ id: "spaced", start, minutes: 60, customer: "first", menus: ["menu-60"] });
    db.sqlite.exec("UPDATE reservation_services SET name_snapshot = 'マッサージ｜サンプル 04　ＬＥＤ' WHERE reservation_id = 'spaced'");
    for (const menu of ["サンプル04", "｜サン　プル 04ＬＥＤ"]) expect(await ids({ menu })).toEqual(["spaced"]);
    expect(await ids({ menu: "|サンプル" })).toEqual([]);
  });

  it("accepts both ends of 92 Japanese days and no part of the next day", async () => {
    const end = jst("2026-06-01", "00:00");
    book("early", "completed", "first", new Date(Date.parse(start) - 1).toISOString());
    book("first");
    book("last", "completed", "first", new Date(Date.parse(end) - 1).toISOString());
    book("late", "completed", "first", end);
    expect(await ids({ from: "2026-03-01", to: "2026-05-31" })).toEqual(["last", "first"]);
    expect(await ids({ from: "2026-03-01", to: "2026-03-01" })).toEqual(["first"]);
  });

  it("matches all seven booking statuses, independently of the visit group", async () => {
    const statuses = {
      pending: ["pending_approval"], confirmed: ["confirmed"], visited: ["completed", "checked_in"],
      cancelled: ["cancelled_by_customer", "cancelled_by_admin"], rejected: ["rejected"], expired: ["expired"], no_show: ["no_show"]
    };
    for (const status of Object.values(statuses).flat()) {
      shop.book({ id: status, status: status === "checked_in" ? "confirmed" : status, start: jst("2027-02-01", "10:00"),
        minutes: 60, locks: false, checkedIn: status === "checked_in" ? start : undefined, expires: "2027-01-08T00:00:00.000Z" });
    }
    for (const [status, expected] of Object.entries(statuses)) expect(await ids({ status })).toEqual(expected);
    expect((await post({ status: "confirmed" })).json).toMatchObject({ items: [{ booking: { attendance: "unrecorded" } }] });
    off.add("visit");
    expect(JSON.stringify((await post({ status: "visited" })).json)).not.toMatch(/attendance|hasVisitNote/);
  });

  it("pages past 50 equal starts across more than 20 customers, without the cursor row", async () => {
    const all = Array.from({ length: 51 }, (_, i) => `id-${200 - i}`);
    for (const id of all) {
      db.sqlite.prepare("INSERT INTO customers (id, display_name) VALUES (?, 'match')").run(id);
      book(id, "confirmed", id);
    }
    book("z", "confirmed", all[0], jst("2026-02-28", "23:59"));
    db.sqlite.prepare("UPDATE customers SET archived_at = ? WHERE id = 'second'").run(at);
    db.sqlite.exec("UPDATE customers SET merged_into_id = 'second' WHERE id = 'first'");
    book("archived", "confirmed", "second");
    book("merged");
    expect(await ids({ status: "confirmed" })).toEqual(all.slice(0, 50));
    expect(await ids({ text: "test" })).toEqual([]);
    const first = await post({ text: "match" });
    expect(first.json.next).toEqual({ start, id: all[49] });
    db.sqlite.prepare("DELETE FROM reservations WHERE id = ?").run(all[49]);
    const more = { text: "match", after: first.json.next };
    expect(await ids(more)).toEqual([all[50], "z"]);
    expect((await post(more)).json.next).toBeNull();
    expect((await post({ text: "match", after: { start, id: all[0] } })).json.next).toBeNull();
  });

  it("refuses a list without a condition, unknown fields, wrong types and invalid ranges", async () => {
    for (const input of [
      {}, { text: "　 " }, { menu: " " }, { after: { start, id: "a" } }, { text: "a", extra: 0 },
      { text: 1 }, { text: null }, { text: "a".repeat(101) }, { menu: ["a"] }, { menu: "a".repeat(101) },
      { storeId: 1 }, { storeId: "" }, { storeId: "a".repeat(129) }, { status: ["confirmed"] }, { status: "checked_in" },
      { text: "test", status: "constructor" }, { text: "test", from: "2026-03-01" }, { text: "test", to: "2026-03-01" },
      { from: ["2026-03-01"], to: "2026-03-01" },
      { from: "2026-03-01", to: ["2026-03-01"] }, { from: "2026-02-29", to: "2026-03-01" },
      { from: "2026-03-01", to: "2026-04-31" }, { from: "2026-03-02", to: "2026-03-01" },
      { from: "2026-03-01", to: "2026-06-01" }
    ]) expect(await post(input), JSON.stringify(input)).toMatchObject({ status: 400, json: { ok: false, error: "invalid" } });
  });

  it("validates the exact cursor for each list and the history body", async () => {
    book("r");
    for (const path of ["/bookings/search", "/bookings/r/history", "/customers/first/history"]) {
      const search = path.endsWith("search"), key = search ? "start" : "at", valid = { [key]: start, id: "id" };
      for (const after of [null, 1, [], {}, { ...valid, extra: 1 }, { ...valid, id: 1 }, { ...valid, id: "" },
        { ...valid, id: "a".repeat(129) }, { ...valid, [key]: [start] }, { ...valid, [key]: "2026-02-29T00:00:00.000Z" },
        { ...valid, [key]: "2026-03-01T00:00:00Z" }, { [search ? "at" : "start"]: start, id: "id" }]) {
        expect(await phone.send("POST", path, search ? { text: "test", after } : { after }), JSON.stringify(after))
          .toMatchObject({ status: 400, json: { error: "invalid" } });
      }
    }
    for (const body of [[], { extra: 0 }]) expect((await history("/bookings/r", body)).status).toBe(400);
    expect((await history("/customers/" + "x".repeat(129))).status).toBe(400);
  });

  it("binds each success to its target type and owner, including manual and corrected visits", async () => {
    book("r", "completed");
    book("other", "completed");
    book("unrelated", "completed", "second");
    db.sqlite.exec(`INSERT INTO customer_visits (id, reservation_id, customer_id, store_id, visited_at, visit_source, recorded_by)
        SELECT 'v-' || id, id, customer_id, store_id, start_at, 'reservation_completed', 'test' FROM reservations;
      INSERT INTO customer_visits (id, customer_id, store_id, visited_at, visit_source, recorded_by)
        SELECT 'manual', customer_id, store_id, start_at, 'manual_import', 'test' FROM reservations WHERE id = 'r';
      UPDATE customer_visits SET status = 'voided', voided_by = 'test', voided_at = visited_at, void_reason = 'private' WHERE id = 'v-r'`);
    audit("1", "customer", "first", "customer.memo_update", { memo: "hidden" });
    audit("2", "customer_visit", "manual", "customer.visit_manual_add");
    for (const id of ["r", "other", "unrelated"]) {
      audit("3-" + id, "reservation", id, "admin_reservation_complete");
      audit("4-" + id, "customer_visit", "v-" + id, "customer.visit_notes_update", { customer_id: "first", note: "secret" });
    }
    audit("5", "customer", "second", "customer.profile_update");
    audit("6", "customer", "r", "customer.memo_update");
    audit("6a", "customer", "first", "admin_reservation_complete");
    audit("6b", "customer", "first", "private");
    audit("6c", "customer_visit", "v-r", "private");
    audit("7", "reservation", "r", "google_reservation_time_changed_blocked_checked_in");
    audit("8", "reservation", "r", "customer.memo_update");
    audit("8a", "reservation", "r", "customer.visit_notes_update");
    audit("9", "customer_visit", "v-r", "customer.visit_notes_failed");
    audit("10", "customer", "first", "customer.list_view");
    const base = { at, actor: "あなた" };
    // Moved since: every entry carries the booking's present start.
    const moved = "2026-11-01T05:00:00.000Z", bind = (bookingId: string) => ({ bookingId, bookingStart: bookingId === "other" ? moved : start });
    db.sqlite.exec(`UPDATE reservations SET start_at = '${moved}', end_at = '2026-11-01T06:00:00.000Z' WHERE id = 'other'`);
    const note = (bookingId: string) => ({ ...base, action: "customer.visit_notes_update", fields: ["note"], ...bind(bookingId) });
    const complete = (bookingId: string) => ({ ...base, action: "admin_reservation_complete", ...bind(bookingId) });
    const booking = await history("/bookings/r");
    expect(booking.headers.get("Cache-Control")).toBe("no-store");
    expect(booking.json).toEqual({ ok: true, items: [note("r"), complete("r")], next: null });
    expect((await history("/customers/first")).json).toEqual({ ok: true, items: [
      note("r"), note("other"), complete("r"), complete("other"),
      { ...base, action: "customer.visit_manual_add" }, { ...base, action: "customer.memo_update", fields: ["memo"] }
    ], next: null });
    for (const value of ["customer_id = 'second'", "store_id = (SELECT id FROM stores WHERE id != customer_visits.store_id LIMIT 1)"]) {
      db.sqlite.exec(`UPDATE customer_visits SET customer_id = 'first', ${value} WHERE id = 'v-r'`);
      expect((await history("/bookings/r")).json.items).toEqual([complete("r")]);
      for (const [customer, id] of [["first", "other"], ["second", "unrelated"]]) {
        const items = (await history("/customers/" + customer)).json.items as { action: string }[];
        expect(items.filter((item) => item.action === "customer.visit_notes_update")).toEqual([note(id)]);
      }
    }
  });

  it("shows a Google deletion approved as a cancellation only for the booking and its customer", async () => {
    book("r");
    book("other", "confirmed", "second");
    db.sqlite.exec(`INSERT INTO google_calendar_conflicts (id, store_id, calendar_id, google_event_id, reservation_id,
        conflict_type, google_safe_snapshot_json, resolution_status)
      SELECT 'g', store_id, 'calendar', 'event', id, 'reservation_event_deleted', '{}', 'open' FROM reservations WHERE id = 'r'`);
    expect(await approveReservationDeleteAsCancel({ db: phone.bindings.DB, admin, conflictId: "g",
      request: { idempotencyKey: crypto.randomUUID(), reason: "private" } })).toMatchObject({ ok: true });
    const action = "reservation_event_deleted_approved_as_cancel", type = "google_calendar_conflict";
    audit("wrong", type, "g", action, { reservationId: "other" });
    audit("broken", type, "g", action);
    db.sqlite.exec("UPDATE audit_logs SET metadata_json = '{' WHERE id = 'broken'");
    audit("unrelated", type, "g", "private", { reservationId: "r" });
    audit("wrong-type", "reservation", "r", action, { reservationId: "r" });
    const check = async () => {
      for (const path of ["/bookings/r", "/customers/first"]) {
        expect((await history(path)).json.items).toEqual([{ at: expect.any(String), actor: "あなた", action, bookingId: "r", bookingStart: start }]);
      }
      for (const path of ["/bookings/other", "/customers/second"]) expect((await history(path)).json.items).toEqual([]);
    };
    await check();
    db.sqlite.exec("UPDATE google_calendar_conflicts SET resolution_status = 'rejected'");
    expect((await history("/bookings/r")).json.items).toEqual([]);
    db.sqlite.exec("UPDATE google_calendar_conflicts SET resolution_status = 'approved_as_cancel', created_at = '2026-01-01'");
    await runRetentionSweepPhase1({ db: phone.bindings.DB, now: () => NOW });
    expect(db.sqlite.prepare("SELECT id FROM google_calendar_conflicts").all()).toEqual([]);
    audit("different", type, "missing", action, { reservationId: "r", conflictId: "g", storeId: "kyoto" });
    await check();
  });

  it("shows only the matching merge at the destination, without the source profile or audit metadata", async () => {
    book("r");
    db.sqlite.exec("UPDATE customers SET phone_hash = 'same' WHERE id IN ('first', 'second')");
    expect(await executeAdminCustomerMerge({ db: phone.bindings.DB, admin, sourceId: "second", targetId: "first" })).toMatchObject({ ok: true });
    const action = "customer.merge";
    audit("memo", "customer", "second", "customer.memo_update", { targetId: "first" });
    audit("wrong-type", "reservation", "r", action, { targetId: "first" });
    audit("wrong", "customer", "second", action, { sourceId: "second", targetId: "other" });
    audit("broken", "customer", "second", action);
    db.sqlite.exec("UPDATE audit_logs SET metadata_json = '{' WHERE id = 'broken'");
    const merged = [{ at: expect.any(String), actor: "あなた", action }];
    expect((await history("/customers/first")).json.items).toEqual(merged);
    expect((await history("/customers/second")).status).toBe(404);
    audit("self", "customer", "first", action, { sourceId: "first", targetId: "first" });
    db.sqlite.exec("UPDATE customers SET merged_into_id = 'other' WHERE id = 'second'");
    expect((await history("/customers/first")).json.items).toEqual([]);
    db.sqlite.exec("UPDATE customers SET merged_into_id = 'first' WHERE id = 'second'");
    expect(await executeAdminCustomerDelete({ db: phone.bindings.DB, admin, customerId: "second" })).toMatchObject({ ok: true });
    audit("different", "customer", "second", action, { sourceId: "other", targetId: "first" });
    expect((await history("/customers/first")).json.items).toEqual(merged);
    expect((await history("/customers/second")).status).toBe(404);
  });

  it("distinguishes fee flags, receipts and reversals without receipt or device IDs", async () => {
    book("r", "no_show");
    const action = "reservation.cancellation_fee_update", base = { at, actor: "あなた", action, bookingId: "r", bookingStart: start };
    const flags = [{ unpaid: true }, { unpaid: false }, { unpaid: false, operation: "receive" }, { unpaid: true, operation: "undo_receipt" }];
    const invalid = [{ unpaid: "false" }, { unpaid: false, operation: "private" }, { unpaid: true, operation: "receive" },
      { unpaid: false, operation: "undo_receipt" }];
    [...flags, ...invalid].forEach((data, i) => audit(String(i), "reservation", "r", action, { ...data, receiptId: "private", deviceId: "private" }));
    expect((await history("/bookings/r")).json.items).toEqual([...flags.map((after) => ({ ...base, after })), ...invalid.map(() => base)].reverse());
  });

  it("uses only a valid recorded store for a manual registration", async () => {
    const action = "customer.create_manual", base = { at, actor: "あなた", action };
    audit("1", "customer", "first", action, { created_store_id: "shop", admin_role: "staff", has_phone: true });
    audit("2", "customer", "first", action, { created_store_id: "private@" });
    audit("3", "customer", "first", action, { created_store_id: null });
    expect((await history("/customers/first")).json.items).toEqual([base, base, { ...base, after: { storeId: "shop" } }]);
  });

  it("uses only the successful manual deletion for a visit that is gone, never instead of a live owner", async () => {
    book("r", "completed", "second");
    db.sqlite.exec(`INSERT INTO customer_visits (id, customer_id, store_id, visited_at, visit_source, recorded_by)
      SELECT 'live', customer_id, store_id, start_at, 'manual_import', 'test' FROM reservations`);
    const data = { customer_id: "first", visited_at: "2026-01-02", store_id: "shop", notes_length: 2 };
    audit("1", "customer_visit", "deleted", "customer.visit_manual_add", data);
    audit("2", "customer_visit", "deleted", "customer.visit_manual_update", { visited_at: "2026-02-30", store_id: "private@" });
    audit("3", "customer_visit", "deleted", "customer.visit_manual_delete", data);
    audit("4", "customer_visit", "live", "customer.visit_manual_delete", data);
    audit("5", "customer_visit", "other", "customer.visit_manual_delete", { customer_id: "second" });
    audit("6", "customer_visit", "orphan", "customer.visit_notes_update", data);
    audit("7", "customer_visit", "broken", "customer.visit_manual_delete");
    db.sqlite.exec("UPDATE audit_logs SET metadata_json = '{' WHERE id = '7'");
    audit("8", "reservation", "orphan", "customer.visit_manual_delete", data);
    audit("9", "customer_visit", "deleted", "customer.visit_manual_update", { visited_at: ["2026-01-02"] });
    const base = { at, actor: "あなた" }, saved = { date: data.visited_at, storeId: "shop" };
    expect((await history("/customers/first")).json.items).toEqual([
      { ...base, action: "customer.visit_manual_update" },
      { ...base, action: "customer.visit_manual_delete", before: saved },
      { ...base, action: "customer.visit_manual_update" },
      { ...base, action: "customer.visit_manual_add", after: saved }
    ]);
    expect((await history("/bookings/r")).json.items).toEqual([]);
  });

  it("gives the registered name, or tells the reader's own changes from another operator's, never a shared login, service token, email, ID or original text", async () => {
    book("r");
    db.sqlite.exec(`INSERT INTO staff_members (id, store_id, display_name, role)
        SELECT 'member', store_id, '担当A', 'staff' FROM reservations;
      INSERT INTO staff_members (id, store_id, display_name, role)
        SELECT 'staff_login_shared', store_id, '共用', 'staff' FROM reservations;
      UPDATE admin_users SET staff_member_id = 'member' WHERE id = 'operator';
      INSERT INTO admin_users (id, email, access_subject, role, staff_member_id, is_service_token) VALUES
        ('shared', 'shared@example.invalid', 'shared', 'staff', 'staff_login_shared', 0),
        ('service', 'service@example.invalid', 'service', 'staff', 'member', 1),
        ('robot', 'robot@example.invalid', 'robot', 'system_admin', NULL, 1),
        ('second', 'second@example.invalid', 'second', 'system_admin', NULL, 0)`);
    for (const type of ["customer", "system", "google_calendar", "staff", "shared", "service", "missing", "robot", "second"]) {
      audit(type, "reservation", "r", "admin_reservation_reject", {
        reason: "secret", deviceId: "private", email: "private", fields: ["private"], before: { memo: "private" }
      }, ["customer", "system", "google_calendar"].includes(type) ? type : "staff");
    }
    db.sqlite.exec("UPDATE audit_logs SET actor_id = id WHERE id IN ('shared','service','missing','robot','second')");
    const items = (await history("/bookings/r")).json.items;
    expect(items).toEqual(["自動処理", "担当A", "担当者不明", "担当者不明", "ほかの運用者", "担当者不明", "担当者不明", "Google", "お客様"]
      .map((actor) => ({ actor, at, bookingId: "r", bookingStart: start, action: "admin_reservation_reject" })));
    db.sqlite.exec("UPDATE admin_users SET staff_member_id = 'member' WHERE id = 'second'");
    for (const name of ["private@example.invalid", "  "]) {
      db.sqlite.prepare("UPDATE staff_members SET display_name = ? WHERE id = 'member'").run(name);
      const { json } = await history("/bookings/r");
      expect(JSON.stringify(json)).not.toContain("@");
      for (const actor of ["あなた", "ほかの運用者"]) expect(json.items).toContainEqual(expect.objectContaining({ actor }));
    }
    db.sqlite.exec("UPDATE admin_users SET staff_member_id = NULL WHERE id = 'operator'");
    expect((await history("/bookings/r")).json.items).toContainEqual(expect.objectContaining({ actor: "あなた" }));
  });

  it("returns only recorded safe changes, with treatment minutes for both menu formats and reschedules", async () => {
    book("r");
    const next = new Date(NOW).toISOString(), actor = "あなた", bookingId = "r";
    const change = (id: string, action: string, data: unknown) => audit(id, "reservation", bookingId, action, data);
    change("1", "public_reservation_created", { storeId: "shop", serviceIds: ["a"], status: "pending_approval", resourceId: "private" });
    change("2", "admin_reservation_approved", { previousStatus: "pending_approval", nextStatus: "confirmed", phone: "private" });
    change("3", "admin_reservation_rescheduled", { previousStartAt: start, nextStartAt: next, previousDurationMinutes: 65, nextDurationMinutes: 35 });
    change("4", "admin_reservation_edited", { previousServices: ["a"], nextServices: ["b", "a"], previousMinutes: 30, nextMinutes: 45,
      previousStartAt: start, nextStartAt: start, previousVersion: 1, deviceId: "private", previousStoreId: "a", nextStoreId: "b" });
    change("5", "admin_reservation_menu_changed", { previousServices: [{ serviceId: "a", name: "private" }], nextServices: [{ serviceId: "b" }],
      previousDurationMinutes: 50, nextDurationMinutes: 65, previousEndAt: start, nextEndAt: next });
    change("6", "google_reservation_time_changed", { old_start_at: start, new_start_at: next, old_end_at: at, new_end_at: next });
    audit("7", "customer", "first", "customer.profile_update", { display_name_updated: true, display_name_kana_updated: true,
      phone_updated: true, allergy_notes_updated: true, other_updated: true, gender_updated: false, memo: "private", phone: "private" });
    change("8", "admin_reservation_transferred", { previousStoreId: "a", nextStoreId: "b", previousMinutes: 25, nextMinutes: 40, deviceId: "private" });
    const common = { at, actor, bookingId, bookingStart: start };
    expect((await history("/customers/first")).json.items).toEqual([
      { ...common, action: "admin_reservation_transferred", before: { storeId: "a", minutes: 25 }, after: { storeId: "b", minutes: 40 } },
      { at, actor, action: "customer.profile_update", fields: ["name", "kana", "phone", "allergy"] },
      { ...common, action: "google_reservation_time_changed", before: { start, release: at }, after: { start: next, release: next } },
      { ...common, action: "admin_reservation_menu_changed", before: { menuIds: ["a"], minutes: 45, release: start }, after: { menuIds: ["b"], minutes: 60, release: next } },
      { ...common, action: "admin_reservation_edited", before: { menuIds: ["a"], minutes: 30 }, after: { menuIds: ["b", "a"], minutes: 45 } },
      { ...common, action: "admin_reservation_rescheduled", before: { start, minutes: 60 }, after: { start: next, minutes: 30 } },
      { ...common, action: "admin_reservation_approved", before: { status: "pending_approval" }, after: { status: "confirmed" } },
      { ...common, action: "public_reservation_created", after: { storeId: "shop", menuIds: ["a"], status: "pending_approval" } }
    ]);
  });

  it("reads a saved change once, even after a retry, without the memo or the operation number", async () => {
    const body = { key: crypto.randomUUID(), was: { memo: null }, set: { memo: "private" } };
    for (let i = 0; i < 2; i++) expect((await phone.send("POST", "/customers/first/edit", body)).status).toBe(200);
    expect((await history("/customers/first")).json).toEqual({ ok: true, next: null, items: [
      { at: new Date(NOW).toISOString(), actor: "あなた", action: "customer.memo_update", fields: ["memo"] }
    ] });
  });

  it("does not send database errors containing private text to the response or the error log", async () => {
    const prepare = db.prepare.bind(db);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("AS phone_tail") || sql.includes("WITH targets")) throw new Error("private");
      return prepare(sql);
    });
    try {
      for (const result of [await post({ text: "private" }), await history("/customers/first")]) {
        expect(result.status).toBe(500);
        expect(result.json).toEqual({ ok: false, error: "failed" });
      }
      expect(log).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("does not fill gaps in old or damaged audits or copy unrecognized values", async () => {
    book("r");
    const entries = [
      ["admin_reservation_edited", { previousMinutes: "text", nextMinutes: 45, previousStartAt: "text", nextStartAt: start,
        previousServices: ["a"], nextServices: [{ serviceId: "x@example.invalid" }] }],
      ["admin_reservation_rescheduled", { previousDurationMinutes: 45, nextDurationMinutes: 5, previousEndAt: at }],
      ["admin_reservation_reject", { previousStatus: "pending_approval", nextStatus: "private" }],
      ["admin_reservation_created", { status: "private", storeId: "x@example.invalid", serviceIds: [] }],
      ["admin_reservation_edited", { previousMinutes: 45, nextMinutes: 3.5, previousStartAt: at, nextStartAt: "text",
        previousServices: ["x@example.invalid"], nextServices: ["b"] }],
      ["admin_reservation_rescheduled", { previousDurationMinutes: 0, nextDurationMinutes: 65, nextEndAt: at }],
      ["admin_reservation_approved", { previousStatus: "private", nextStatus: "confirmed" }],
      ["admin_reservation_cancel", null],
      ["admin_reservation_approved", null],
      ["admin_reservation_transferred", { previousStoreId: "bad value", nextStoreId: "b" }],
      ["admin_reservation_transferred", { previousStoreId: "a", nextStoreId: "bad value" }]
    ] as const;
    entries.forEach(([action, data], i) => audit(String(i).padStart(2, "0"), "reservation", "r", action, data));
    db.sqlite.exec("UPDATE audit_logs SET metadata_json = '{' WHERE id = '08'");
    audit("bad", "reservation", "r", "admin_reservation_cancel", {}, "staff", "bad");
    expect((await history("/bookings/r")).json.items).toEqual(entries.map(([action]) =>
      ({ action, bookingId: "r", bookingStart: start, at, actor: "あなた" })).reverse());
  });

  it("shows only the recorded customer state and field names", async () => {
    audit("1", "customer", "first", "admin_customer_blocked", { previousStatus: "active", blockStatus: "blocked", reason: "private" });
    audit("2", "customer", "first", "admin_customer_archived", { previousArchived: false, archived: true, reason: "private" });
    audit("3", "customer", "first", "admin_customer_unblocked", { previousStatus: "private", blockStatus: "active" });
    audit("4", "customer", "first", "admin_customer_unarchived", { previousArchived: false, archived: "private" });
    audit("5", "customer", "first", "customer.referrer_update", { referrer_name: "private" });
    audit("6", "customer", "first", "customer.profile_update", { phone_updated: "private" });
    audit("7", "customer", "first", "admin_customer_blocked", { previousStatus: "active", blockStatus: "private" });
    audit("8", "customer", "first", "admin_customer_archived", { previousArchived: "private", archived: true });
    const base = { at, actor: "あなた" };
    expect((await history("/customers/first")).json.items).toEqual([
      { ...base, action: "admin_customer_archived" }, { ...base, action: "admin_customer_blocked" },
      { ...base, action: "customer.profile_update" }, { ...base, action: "customer.referrer_update", fields: ["referrer"] },
      { ...base, action: "admin_customer_unarchived" }, { ...base, action: "admin_customer_unblocked" },
      { ...base, action: "admin_customer_archived", before: { archived: false }, after: { archived: true } },
      { ...base, action: "admin_customer_blocked", before: { status: "active" }, after: { status: "blocked" } }
    ]);
  });

  it("paginates mixed SQLite and UTC times by instant then ID, without duplicates or gaps", async () => {
    book("r");
    const newer = "2027-01-01T00:00:00.001Z", older = "2026-12-31T23:59:59.999Z";
    for (let i = 100; i <= 150; i++) {
      audit(String(i), "reservation", "r", "admin_reservation_complete", {}, i === 100 ? "system" : "staff", i % 2 ? at : "2027-01-01 00:00:00");
    }
    audit("a", "reservation", "r", "admin_reservation_complete", {}, "staff", newer);
    audit("z", "reservation", "r", "admin_reservation_complete", {}, "staff", older);
    for (const path of ["/bookings/r", "/customers/first"]) {
      const { items, next } = (await history(path)).json;
      expect(items).toHaveLength(50);
      expect((items as { at: string }[])[0].at).toBe(newer);
      expect(next).toEqual({ at, id: "102" });
      const rest = (await history(path, { after: next })).json;
      expect(rest.next).toBeNull();
      expect(rest.items).toMatchObject([{ at, actor: "あなた" }, { at, actor: "自動処理" }, { at: older }]);
      expect((await history(path, { after: { at, id: "149" } })).json.next).toBeNull();
    }
  });

  it("separates empty histories from gone records and closes find independently", async () => {
    book("r");
    for (const path of ["/bookings/r", "/customers/first"]) {
      expect((await history(path)).json).toEqual({ ok: true, items: [], next: null });
    }
    db.sqlite.exec("UPDATE customers SET archived_at = '2026-01-01' WHERE id = 'first'; UPDATE customers SET merged_into_id = 'first' WHERE id = 'second'");
    for (const path of ["/bookings/missing", "/customers/missing", "/customers/first", "/customers/second"]) {
      expect(await history(path)).toMatchObject({ status: 404, json: { error: "gone" } });
    }
    off.add("find");
    for (const path of ["/bookings/search", "/bookings/r/history", "/customers/first/history"]) {
      expect(await phone.send("POST", path, {})).toMatchObject({ status: 404, json: { error: "off" } });
    }
    expect((await get("/desk")).finds).toBe(false);
    expect((await get("/bookings/r")).booking).toMatchObject({ id: "r" });
    expect((await search("")).customers.length).toBeGreaterThan(0);
  });
});
