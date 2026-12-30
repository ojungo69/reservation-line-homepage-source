import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAvailableSlots } from "../src/admin/operations";
import { resolveTotalTreatmentDuration } from "../src/reservations/slot-times";
import { createAppFixture } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const groups = vi.hoisted(() => new Set(["read", "answer", "change", "push"]));
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (...[, group]: Parameters<typeof real.isAppApiEnabled>) => groups.has(group) };
});

type Span = { start: string; end: string };
type Desk = {
  registers: boolean; edits: boolean; profiles: boolean; closures: boolean; visits: boolean; finds: boolean; closureList: Record<string, unknown>[];
  now: string; from: string; to: string; stores: { id: string; name: string }[];
  menus: { id: string; storeId: string; name: string; minutes: number; within?: string[] }[];
  rules: { cleaning: number; step: number };
  hours: { storeId: string; date: string; open: Span[]; free: Span[]; closure: string | null }[];
  bookings: Record<string, unknown>[]; blocks: Record<string, unknown>[]; requests: Record<string, unknown>[];
  memos: Record<string, unknown>[];
};

const MINUTE = 60_000;
// 2027-01-07 is a Thursday; noon in Japan.
const NOW = Date.parse("2027-01-07T03:00:00.000Z");
let db: SqliteD1Database;
let phone: ReturnType<typeof createAppFixture>;
let shop: ReturnType<typeof createShop>;

const desk = async () => {
  const { status, json } = await phone.send("GET", "/desk");
  expect(status).toBe(200);
  return json as unknown as Desk;
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  db = createMigratedSqliteD1();
  shop = createShop(db);
  phone = createAppFixture(db);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.sqlite.close();
});

describe("GET /desk", () => {
  it.each(["register", "edit", "profile", "closure", "visit", "find"] as const)("reports %s independently, without adding an alert", async (group) => {
    const flag = `${group}s` as const;
    const before = await desk();
    expect(before[flag]).toBe(false);
    groups.add(group);
    try {
      expect(await desk()).toEqual({ ...before, [flag]: true });
    } finally {
      groups.delete(group);
    }
  });

  it("separates the treatment from the cleaning gap and never carries contact details", async () => {
    const id = shop.book({ start: jst("2027-01-08", "10:00"), minutes: 60, menus: ["menu-60", "menu-15"], locks: false });
    const answer = await desk();
    expect(answer).toMatchObject({ now: "2027-01-07T03:00:00.000Z", from: "2026-12-24", to: "2027-03-24", rules: { cleaning: 5, step: 15 } });
    expect(answer.bookings).toEqual([{
      id, version: 1, status: "confirmed", storeId: "kyoto", start: jst("2027-01-08", "10:00"), end: jst("2027-01-08", "11:00"), release: jst("2027-01-08", "11:05"),
      customer: { id: "hana", name: "Hana" }, menus: [{ id: "menu-60", name: "menu-60 then" }, { id: "menu-15", name: "menu-15 then" }], requestedAt: null, answerBy: null
    }]);
    expect(JSON.stringify(answer)).not.toMatch(/0900|a memo|an allergy/);
  });

  it("keeps every request whatever its date, the most urgent first, and leaves out what is over", async () => {
    shop.book({ id: "far", status: "pending_approval", start: jst("2027-06-01", "10:00"), minutes: 60, expires: "2027-01-08T00:00:00.000Z" });
    shop.book({ id: "near", status: "pending_approval", start: jst("2027-01-09", "10:00"), minutes: 60, expires: "2027-01-07T05:00:00.000Z", customer: "mao" });
    for (const status of ["rejected", "cancelled_by_customer", "cancelled_by_admin", "expired"]) shop.book({ id: status, status, start: jst("2027-01-09", "15:00"), minutes: 15, locks: false });
    shop.book({ id: "came", start: jst("2027-01-07", "10:00"), minutes: 15, checkedIn: "2027-01-07T01:00:00.000Z" });
    shop.book({ id: "done", status: "completed", start: jst("2027-01-06", "10:00"), minutes: 15 });
    shop.book({ id: "missed", status: "no_show", start: jst("2027-01-05", "10:00"), minutes: 15 });
    shop.book({ id: "old", start: jst("2026-12-23", "10:00"), minutes: 15 });
    // Asked for this afternoon: the answer is needed before the visit, not 24 hours after the request.
    shop.book({ id: "today", status: "pending_approval", start: jst("2027-01-07", "13:30"), minutes: 15, expires: "2027-01-08T02:00:00.000Z", customer: "mao" });
    const { bookings, requests } = await desk();
    expect(requests.map(({ id, status, requestedAt, answerBy }) => ({ id, status, requestedAt, answerBy }))).toEqual([
      { id: "today", status: "pending", requestedAt: "2027-01-06T01:02:03.000Z", answerBy: jst("2027-01-07", "13:30") },
      { id: "near", status: "pending", requestedAt: "2027-01-06T01:02:03.000Z", answerBy: "2027-01-07T05:00:00.000Z" },
      { id: "far", status: "pending", requestedAt: "2027-01-06T01:02:03.000Z", answerBy: "2027-01-08T00:00:00.000Z" }
    ]);
    expect(bookings.map(({ id, status }) => [id, status])).toEqual([["missed", "no_show"], ["done", "visited"], ["came", "visited"], ["today", "pending"], ["near", "pending"]]);
  });

  it("tells closed days from days with a reason, and takes closures out of the open hours", async () => {
    shop.close(jst("2027-01-08", "00:00"), jst("2027-01-09", "00:00"), "研修 090-0000-1234");
    shop.close(jst("2027-01-09", "14:00"), jst("2027-01-09", "16:00"), null);
    shop.close(jst("2027-03-25", "00:00"), jst("2027-03-26", "00:00"), null);
    shop.close(jst("2026-12-22", "00:00"), jst("2026-12-24", "00:00"), null);
    const { hours, closureList } = await desk();
    expect(closureList).toEqual([
      { id: "c0", storeId: "kyoto", start: jst("2027-01-08", "00:00"), end: jst("2027-01-09", "00:00"), label: "研修 [電話番号]" },
      { id: "c1", storeId: "kyoto", start: jst("2027-01-09", "14:00"), end: jst("2027-01-09", "16:00"), label: null }
    ]);
    const day = (date: string) => hours.find((row) => row.date === date);
    expect(day("2027-01-13")).toBeUndefined();
    expect(day("2027-01-08")).toMatchObject({ open: [], free: [], closure: "研修 [電話番号]" });
    expect(day("2027-01-09")).toMatchObject({
      open: [{ start: jst("2027-01-09", "10:00"), end: jst("2027-01-09", "13:00") }, { start: jst("2027-01-09", "16:00"), end: jst("2027-01-09", "19:00") }], closure: "休業"
    });
    expect(day("2027-01-06")).toBeUndefined();
    expect(day("2027-01-05")).toMatchObject({ free: [] });
  });

  it("names outside blocks by where they came from", async () => {
    shop.block("minimo", jst("2027-01-08", "10:00"), jst("2027-01-08", "11:00"));
    shop.block("google_calendar", jst("2027-01-08", "15:00"), jst("2027-01-08", "16:00"), "Dentist 090-0000-1234");
    shop.block("admin_block", jst("2027-01-08", "17:00"), jst("2027-01-08", "18:00"), " ");
    expect((await desk()).blocks.map(({ source, label }) => [source, label])).toEqual([["minimo", "ミニモの予約"], ["google", "Dentist [電話番号]"], ["desk", "予約を受けない時間"]]);
  });

  it.each([
    ["カラー講習（ミーティング）", "カラー講習（ミーティング）"], ["2027/01/08 10:00-11:00 会議", "2027/01/08 10:00-11:00 会議"], ["花 090-0000-1234 来店 2名", "花 [電話番号] 来店 2名"]
  ])("shows the title %j as %j", async (title, label) => {
    shop.block("google_calendar", jst("2027-01-08", "15:00"), jst("2027-01-08", "16:00"), title);
    expect((await desk()).blocks.map((block) => block.label)).toEqual([label]);
  });

  it("lists the events the Google import left out, and offers the same times as without them", async () => {
    shop.book({ start: jst("2027-01-08", "10:00"), minutes: 60 });
    const { memos, ...before } = await desk();
    expect(memos).toEqual([]);
    // As recordGoogleEventConflict leaves them (test/calendar-memos.test.ts): the ledger names the conflict row, which has the title.
    const start = jst("2027-01-08", "10:55"), end = jst("2027-01-08", "12:00");
    db.sqlite.prepare(`INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, source_type, status, google_safe_snapshot_json)
      SELECT 'left-out', id, google_calendar_id, 'left-out', 'unknown', 'conflict', ? FROM stores WHERE id = 'kyoto'`).run(JSON.stringify({ overlap_conflict_id: "memo-1" }));
    db.sqlite.prepare(`INSERT INTO google_calendar_conflicts (id, store_id, calendar_id, google_event_id, conflict_type, google_safe_snapshot_json, resolution_status)
      SELECT 'memo-1', id, google_calendar_id, 'left-out', 'external_block_slot_conflict', ?, 'ignored' FROM stores WHERE id = 'kyoto'`)
      .run(JSON.stringify({ summary: "時間の相談 090-0000-1234", start_at: start, end_at: end }));
    const url = expect.stringMatching(/^https:\/\/www\.google\.com\/calendar\/event\?eid=[\w-]+$/);
    expect(await desk()).toEqual({ ...before, memos: [{ id: "memo-1", storeId: "kyoto", start, end, label: "時間の相談 [電話番号]", url }] });
  });

  it("offers nothing where it is not clear which chair would be taken", async () => {
    db.sqlite.exec("INSERT INTO store_resources (id, store_id, name, resource_type) VALUES ('second', 'kyoto', 'Second', 'staff_calendar')");
    const { hours } = await desk();
    expect(hours.length).toBeGreaterThan(0);
    expect(hours.every(({ free }) => free.length === 0)).toBe(true);
  });

  it("says when the month's LINE messages are used up", async () => {
    const alerts = async () => (await phone.send("GET", "/desk")).json.alerts;
    shop.quota(199);
    expect(await alerts()).toEqual([]);
    shop.quota(200);
    expect(await alerts()).toEqual([{ kind: "line", text: expect.stringContaining("使い切りました") }]);
  });

  it.each([["answer", "返事と入力"], ["change", "日時の変更とキャンセル"], ["push", "申込みの通知"]])("says so while the group %s is switched off", async (group, words) => {
    groups.delete(group);
    const { json } = await phone.send("GET", "/desk");
    groups.add(group);
    expect(json.alerts).toEqual([{ kind: group, text: expect.stringContaining(words) }]);
  });

  it("keeps the desk and all closed hours available past 1,000 closures", async () => {
    for (let i = 0; i < 1000; i++) shop.close(jst("2027-01-08", "00:00"), jst("2027-01-09", "00:00"), null);
    shop.close(jst("2027-01-09", "00:00"), jst("2027-01-10", "00:00"), "研修");
    const id = shop.book({ start: jst("2027-01-10", "10:00"), minutes: 60, status: "pending_approval" });
    const plan = await desk();
    expect(plan).toMatchObject({ closures: false, bookings: [{ id }], requests: [{ id }] });
    expect(plan.closureList).toHaveLength(1001);
    expect(plan.hours.find((day) => day.storeId === "kyoto" && day.date === "2027-01-09"))
      .toMatchObject({ open: [], free: [], closure: "研修" });
  });

  it("fails rather than leaving a booking out", async () => {
    for (let index = 0; index < 1001; index++) shop.book({ start: new Date(NOW - 60 * MINUTE + index * MINUTE).toISOString(), minutes: 10, locks: false });
    expect(await phone.send("GET", "/desk")).toMatchObject({ status: 500, json: { error: "incomplete" } });
  });

  it("puts the menus in use first and knows which one takes no time of its own", async () => {
    shop.book({ start: jst("2027-01-08", "10:00"), minutes: 15, menus: ["menu-15"] });
    const { menus } = await desk();
    expect(menus[0]).toMatchObject({ id: "menu-15", minutes: 15 });
    const minutesOf = (ids: string[]) => ids.reduce((sum, id) => {
      const menu = menus.find((row) => row.id === id)!;
      return sum + (menu.within?.some((other) => ids.includes(other)) ? 0 : menu.minutes);
    }, 0);
    const ids = menus.map(({ id }) => id);
    for (let mask = 1; mask < 1 << ids.length; mask++) {
      const chosen = ids.filter((_, bit) => mask & 1 << bit);
      const total = resolveTotalTreatmentDuration(chosen.map((id) => ({ id, duration_minutes: menus.find((row) => row.id === id)!.minutes })));
      expect(total).toEqual({ ok: true, durationMinutes: minutesOf(chosen) + 5 });
    }
  });

  it("agrees with the slots the booking screen offers, on random days", async () => {
    let state = 20270107;
    const dice = (bound: number) => (state = (state * 48271) % 2147483647) % bound;
    const days = Array.from({ length: 20 }, (_, index) => new Date(NOW + index * 24 * 60 * MINUTE).toISOString().slice(0, 10));
    for (const day of days) {
      for (let minute = 600 + dice(6) * 5; minute < 1140; minute += 20 + dice(20) * 5) {
        const at = new Date(Date.parse(jst(day, "00:00")) + minute * MINUTE).toISOString(), length = 10 + dice(6) * 5;
        const until = new Date(Date.parse(at) + length * MINUTE).toISOString();
        const kind = dice(5);
        if (kind === 0) shop.block("google_calendar", at, until, "x");
        else if (kind === 1 && dice(3) === 0) shop.close(at, until, null);
        else if (kind > 1 && length + 5 <= 20) shop.book({ start: at, minutes: length, customer: "mao" });
      }
    }
    const { hours, rules } = await desk();
    let offered = 0;
    for (const day of days) {
      const { free = [] } = hours.find((row) => row.storeId === "kyoto" && row.date === day) ?? {};
      for (const minutes of [15, 55, 60]) {
        const length = (minutes + rules.cleaning) * MINUTE, step = rules.step * MINUTE;
        const mine = free.flatMap(({ start, end }) => {
          const first = Math.ceil(Date.parse(start) / step) * step, count = Math.floor((Date.parse(end) - length - first) / step) + 1;
          return Array.from({ length: Math.max(0, count) }, (_, index) => new Date(first + index * step).toISOString());
        }).filter((start) => Date.parse(start) > NOW);
        const theirs = await getAvailableSlots({ db: db as unknown as D1Database, storeId: "kyoto", date: day, durationMinutes: minutes });
        expect([day, minutes, mine]).toEqual([day, minutes, theirs.ok ? theirs.slots.filter((slot) => slot.available).map((slot) => slot.startAt) : null]);
        offered += mine.length;
      }
    }
    expect(offered).toBeGreaterThan(100);
  });
});
