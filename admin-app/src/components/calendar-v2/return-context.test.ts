import { describe, expect, it } from "vitest";
import { calendarReturnScope, calendarReturnState, hasCalendarReturnState, readCalendarReturnContext } from "./return-context";

const LOGIN = JSON.stringify(["owner@example.invalid", "owner", null, null]);
const scope = calendarReturnScope(LOGIN);
const context = {
  scope, storeId: "s1", date: "2026-11-18T03:00:00.000Z", view: "week", dayFromWeek: true, layers: { pending: false, google: true },
  reservationId: "res_A-1", scrollTop: 700, scrollLeft: 120,
} as const;

describe("カルテから予定表へ戻るための記録", () => {
  it("同じログインの記録だけを読み、ログインのメールアドレスを持たない", () => {
    const state = calendarReturnState(context);
    expect(readCalendarReturnContext(state, scope)).toEqual(context);
    expect(readCalendarReturnContext(state, calendarReturnScope(JSON.stringify(["other@example.invalid", "owner", null, null])))).toBeNull();
    expect(readCalendarReturnContext(state, calendarReturnScope(JSON.stringify(["owner@example.invalid", "staff", null, null])))).toBeNull();
    expect(JSON.stringify(state)).not.toContain("example.invalid");
  });

  it("選んでいた店舗は照合に使わず、記録の値として返す（別の店舗でも、全店舗の null でも読める）", () => {
    expect(readCalendarReturnContext(calendarReturnState({ ...context, storeId: "s2" }), scope)?.storeId).toBe("s2");
    expect(readCalendarReturnContext(calendarReturnState({ ...context, storeId: null }), scope)?.storeId).toBeNull();
  });

  it("月表示も読める。日を開いた状態（月から開いた日）も同じ", () => {
    const month = { ...context, view: "month" } as const;
    expect(readCalendarReturnContext(calendarReturnState(month), scope)).toEqual(month);
    expect(readCalendarReturnContext(calendarReturnState({ ...month, dayFromWeek: false }), scope)?.view).toBe("month");
  });

  it("読んだ記録には、記録の形にない値を持ち込まない", () => {
    const extra = { ...context, customerName: "鈴木", layers: { ...context.layers, phone: "09000000000" } };
    expect(readCalendarReturnContext({ calendarV2Context: extra }, scope)).toEqual(context);
  });

  it.each([undefined, null, "calendar", 1, {}, { rebook: { displayName: "鈴木" } }, { calendarV2Context: null }, { calendarV2Context: "x" }])(
    "記録の形でない履歴の状態は読まない: %j",
    (raw) => {
      expect(readCalendarReturnContext(raw, scope)).toBeNull();
    },
  );

  it.each([
    { scope: undefined }, { storeId: undefined }, { storeId: 1 }, { storeId: "" }, { storeId: "../settings" }, { date: "not a date" }, { date: 1_763_434_800_000 }, { dayFromWeek: "true" },
    // In the Date range, but past what the calendar's date arithmetic can hold.
    { date: "+275760-09-13T00:00:00.000Z" }, { date: "-271821-04-20T00:00:00.000Z" },
    // Their JST day keys lose the four-digit year (999-06-15, 10000-01-01), which the API turns away.
    { date: "0999-06-15T03:00:00.000Z" }, { date: "9999-12-31T15:00:00.000Z" },
    // They parse, but as 03-02 and 01-02.
    { date: "2026-02-30T00:00:00.000Z" }, { date: "2026-01-01T24:00:00.000Z" },
    { view: "year" }, { view: undefined }, { layers: null }, { layers: { pending: 0, google: true } }, { layers: { pending: true } },
    { reservationId: "" }, { reservationId: "../settings" }, { reservationId: 'res"]' }, { reservationId: "a".repeat(129) },
    { scrollTop: -1 }, { scrollTop: Number.NaN }, { scrollLeft: Number.POSITIVE_INFINITY }, { scrollLeft: "120" }, { scrollLeft: undefined },
  ])("値の壊れた記録は読まない: %j", (invalid) => {
    expect(readCalendarReturnContext({ calendarV2Context: { ...context, ...invalid } }, scope)).toBeNull();
  });

  // The page drops such a state from its history entry even when it does not use it.
  it("記録を持つ履歴の状態は、ほかのログインや壊れた記録でも見分ける", () => {
    expect(hasCalendarReturnState(calendarReturnState({ ...context, scope: calendarReturnScope(JSON.stringify(["other@example.invalid", "owner", null, null])) }))).toBe(true);
    expect(hasCalendarReturnState({ calendarV2Context: "x" })).toBe(true);
    expect(hasCalendarReturnState({ rebook: { displayName: "鈴木" } })).toBe(false);
    expect(hasCalendarReturnState(null)).toBe(false);
  });
});

describe("カルテから戻るための記録の表示の詰まり", () => {
  it.each(["compact", "wide"] as const)("離れたときの表示（%s）を持ち、読むと返す", (density) => {
    expect(readCalendarReturnContext(calendarReturnState({ ...context, density }), scope)).toEqual({ ...context, density });
  });

  it.each([undefined, "huge", 1, null])("表示の記録が無い、または読めない（%j）ときは、記録を捨てず、表示なしで読む", (density) => {
    const read = readCalendarReturnContext({ calendarV2Context: { ...context, density } }, scope);
    expect(read).toEqual(context);
    expect(read && "density" in read).toBe(false);
  });
});
