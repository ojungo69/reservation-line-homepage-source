import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { CalendarMemo, ExternalBlock, Reservation } from "@/types/api";
import { ALL_LAYERS, columnState, DayList, isRangeBookable, type CalendarSettings, type Layers } from "./body";
import { CalendarColumnView } from "./column";
import type { CalendarColumn } from "./columns";
import type { DayData } from "./use-calendar-days";

const DAY = "2026-12-01";
const at = (time: string) => `${DAY}T${time}:00+09:00`;
const column: CalendarColumn = { key: `s1:${DAY}`, dateKey: DAY, date: new Date(at("00:00")), storeId: "s1", storeName: "A店" };
const memo = (id: string, start: string, end: string, over: Partial<CalendarMemo> = {}): CalendarMemo =>
  ({ id, storeId: "s1", title: `題名 ${id}`, startAt: at(start), endAt: at(end), ...over });
const booking = (id: string, start: string, end: string) =>
  ({ id, storeId: "s1", storeName: "A店", resourceId: "r1", status: "confirmed", startAt: at(start), endAt: at(end), customerDisplayName: "試験 花子", serviceName: "カット" }) as Reservation;
const day = (over: Partial<DayData> = {}): DayData => ({
  dateKey: DAY, reservations: [], blocks: [], memos: [], loading: false, paused: false, failed: [], capped: false,
  reservationsStatus: "ready", reservationsRead: true, updatedAt: 1, refetch: () => undefined, ...over,
});
const settings = {
  resources: [{ id: "r1", storeId: "s1", active: true }], closures: [],
  businessHours: Array.from({ length: 7 }, (_, weekday) => ({ id: `h${weekday}`, storeId: "s1", weekday, opensAt: "09:00", closesAt: "20:00", active: true })),
} as unknown as CalendarSettings;
const stateOf = (data: DayData) => columnState(column, new Map([[DAY, data]]), settings, true);

function show(data: DayData, { layers = ALL_LAYERS, onMemo = vi.fn() }: { layers?: Layers; onMemo?: (memo: CalendarMemo, opener: HTMLElement) => void } = {}) {
  const state = stateOf(data);
  return render(
    <CalendarColumnView
      column={column} dayLabel="12月1日（火）" items={state.items} layers={layers} closed={[]} closures={[]} entryMinute={540}
      slots={state.slots} tint={false} nowMinute={null} showNowDot={false} widthPx={320} selectedId={null} detailId={null}
      onSlot={() => undefined} onReservation={() => undefined} onMemo={onMemo}
    />,
  ).container;
}

it("draws a memo as one, in words, and hands it over when pressed", () => {
  const onMemo = vi.fn();
  const one = memo("m1", "12:55", "15:00", { title: "時間の相談" });
  show(day({ memos: [one] }), { onMemo });
  const button = screen.getByRole("button", { name: "メモ、時間の相談、12月1日（火）、12:55から15:00、枠は押さえていません" });
  expect(button.dataset.eventTone).toBe("memo");
  expect(button.textContent).toContain("メモ");
  expect(button.textContent).toContain("時間の相談");
  fireEvent.click(button);
  expect(onMemo).toHaveBeenCalledExactlyOnceWith(one, button);
  expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
});

const boxesOf = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>("[data-event-tone]")].map((box) => {
  const percent = (value: string) => Number(/calc\(([\d.]+)%/.exec(value)?.[1]);
  const left = percent(box.style.left);
  return { tone: box.dataset.eventTone, top: Number.parseFloat(box.style.top), height: Number.parseFloat(box.style.height), left, right: left + percent(box.style.width) };
});

// FR-002: a memo holds no time, so the left half stays with the bookings and the free slots.
it.each([
  ["alone", [], [["10:00", "12:00"]]],
  ["after a booking", [["12:00", "13:00"]], [["12:55", "15:00"]]],
  ["from before a booking until after it", [["12:00", "13:00"]], [["11:00", "14:00"]]],
  ["three at once", [], [["10:00", "12:00"], ["11:00", "13:00"], ["11:30", "12:30"]]],
  ["two at once after two bookings at once", [["12:00", "13:00"], ["12:30", "13:30"]], [["12:40", "15:00"], ["12:45", "16:00"]]],
  ["five minutes long", [], [["10:00", "10:05"]]],
] as const)("keeps memos to the right half (%s)", (_name, bookings, memos) => {
  const boxes = boxesOf(show(day({
    reservations: bookings.map(([start, end], index) => booking(`b${index}`, start, end)),
    memos: memos.map(([start, end], index) => memo(`m${index}`, start, end)),
  })));
  expect(boxes).toHaveLength(bookings.length + memos.length);
  for (const { tone, left, right } of boxes) expect(tone === "memo" ? left >= 50 && right <= 100.01 : right <= 50).toBe(true);
  boxes.forEach((box, index) => {
    for (const other of boxes.slice(index + 1)) {
      const together = box.top < other.top + other.height && other.top < box.top + box.height;
      if (together) expect(box.right <= other.left + 0.01 || other.right <= box.left + 0.01).toBe(true);
    }
  });
});

it("leaves a booking outside the run of a memo as wide as before, and tabs by time", () => {
  const boxes = boxesOf(show(day({ reservations: [booking("b1", "12:00", "13:00"), booking("b2", "16:00", "17:00")], memos: [memo("m1", "12:55", "15:00")] })));
  expect(boxes.map(({ tone, left, right }) => [tone, left, right])).toEqual([["confirmed", 0, 50], ["memo", 50, 100], ["confirmed", 0, 100]]);
  const long = boxesOf(show(day({ reservations: [booking("b1", "10:00", "11:00"), booking("b2", "18:00", "18:30")], memos: [memo("m1", "09:55", "18:10")] })));
  expect(long.map(({ tone }) => tone)).toEqual(["memo", "confirmed", "confirmed"]);
});

it("does not cover what a hidden booking says", () => {
  const pending = { ...booking("b1", "12:00", "13:00"), status: "pending_approval" };
  const container = show(day({ reservations: [pending], memos: [memo("m1", "12:00", "15:00")] }), { layers: { pending: false, google: true } });
  expect(container.querySelector("[data-hidden-item]")?.textContent).toBe("非表示の予定");
  expect(boxesOf(container).map(({ left }) => left)).toEqual([50]);
});

it("is left out with the Google layer, with no mark on the time and no word on the slots", () => {
  const google = { id: "g1", source: "google_calendar", storeId: "s1", resourceId: "r1", startAt: at("16:00"), endAt: at("17:00"), titleSnapshot: "会議", status: "active" } as ExternalBlock;
  const container = show(day({ memos: [memo("m1", "10:00", "11:00")], blocks: [google] }), { layers: { pending: true, google: false } });
  expect(container.querySelector("[data-event-tone]")).toBeNull();
  // The block holds its time, so it keeps both.
  expect(container.querySelectorAll("[data-hidden-item]")).toHaveLength(1);
  const slot = (minute: number) => container.querySelector(`[data-slot-minutes="${minute}"]`)?.getAttribute("aria-label");
  expect(slot(600)).toBe("12月1日（火） 10:00 A店に予約を追加");
  expect(slot(960)).toContain("非表示の予定があります");
});

it("changes neither the slots nor the times that can be selected", () => {
  const bookings = [booking("b1", "12:00", "13:00")];
  const without = stateOf(day({ reservations: bookings }));
  const state = stateOf(day({ reservations: bookings, memos: [memo("m1", "12:55", "15:00")] }));
  expect({ ...state, items: [] }).toEqual({ ...without, items: [] });
  expect(isRangeBookable(state, { start: 13 * 60, end: 15 * 60 })).toBe(true);
  expect(isRangeBookable(state, { start: 12 * 60, end: 13 * 60 })).toBe(false);
  // Another store's stays off this store's column.
  expect(stateOf(day({ memos: [memo("other", "10:00", "11:00", { storeId: "s2" })] })).items).toEqual([]);
});

it("lists the day's memos under the bookings, for the store and the layer that are shown", () => {
  const data = day({
    reservations: [booking("b1", "12:00", "13:00")],
    memos: [
      memo("late", "15:00", "16:00"), memo("early", "09:30", "10:00"), memo("other", "11:00", "12:00", { storeId: "s2" }),
      memo("night", "23:00", "23:30", { endAt: "2026-12-02T01:00:00+09:00" }), memo("gone", "11:00", "12:00", { startAt: "2026-12-05T11:00:00+09:00", endAt: "2026-12-05T12:00:00+09:00" }),
    ],
  });
  const list = (props: Partial<Parameters<typeof DayList>[0]> = {}) => (
    <DayList day={data} storeId="s1" stores={[{ id: "s1", name: "A店" }, { id: "s2", name: "B店" }]} layers={ALL_LAYERS} onDetails={() => undefined} {...props} />
  );
  const { rerender } = render(list());
  const rows = () => within(screen.getByRole("list", { name: "メモ" })).getAllByRole("listitem").map((row) => row.textContent);
  expect(screen.getByRole("heading", { name: "メモ（3件）" })).toBeTruthy();
  expect(rows().map((row) => /題名 ([a-z]+)/.exec(row ?? "")?.[1])).toEqual(["early", "late", "night"]);
  // The part in this day is seen, the real days and times are read out, as on the grid.
  expect(rows()[2]).toContain("23:00–24:00");
  expect(rows()[2]).toContain("12月1日（火）、23:00から12月2日（水）01:00");
  expect(screen.getByText(/枠は押さえていません。変えるときは、Google カレンダーで直してください。/)).toBeTruthy();
  const first = screen.getByText("試験 花子");
  expect(first.compareDocumentPosition(screen.getByRole("list", { name: "メモ" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  rerender(list({ storeId: null }));
  expect(rows()).toHaveLength(4);
  expect(rows()[1]).toContain("B店");
  rerender(list({ layers: { pending: true, google: false } }));
  expect(screen.queryByRole("list", { name: "メモ" })).toBeNull();
  // A memo is not a booking.
  rerender(list({ day: day({ memos: [memo("m1", "10:00", "11:00")] }) }));
  expect(screen.getByText("この日の予約はありません")).toBeTruthy();
});
