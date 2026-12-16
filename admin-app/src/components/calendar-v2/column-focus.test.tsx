import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CalendarColumn } from "./columns";
import { CalendarColumnView, type CalendarItem } from "./column";

const column: CalendarColumn = { key: "s1:2026-12-01", dateKey: "2026-12-01", date: new Date("2026-12-01T00:00:00+09:00"), storeId: "s1", storeName: "A店" };

function Column({ slots, items = [], google = true, widthPx = null }: Readonly<{
  slots: readonly number[]; items?: readonly CalendarItem[]; google?: boolean; widthPx?: number | null;
}>) {
  return (
    <CalendarColumnView
      column={column}
      dayLabel="12月1日"
      items={items}
      layers={{ pending: true, google }}
      closed={[]}
      closures={[]}
      entryMinute={540}
      slots={slots}
      tint={false}
      nowMinute={null}
      showNowDot={false}
      widthPx={widthPx}
      selectedId={null}
      detailId={null}
      onSlot={() => undefined}
      onReservation={() => undefined}
      onBlock={() => undefined}
    />
  );
}

const slot = (container: HTMLElement, minute: number) => container.querySelector<HTMLElement>(`[data-slot-minutes="${minute}"]`);

const block = {
  id: "auto", source: "minimo", storeId: "s1", storeName: "A店", resourceId: "r1", resourceName: "席",
  startAt: "2026-12-01T10:00:00+09:00", endAt: "2026-12-01T11:00:00+09:00", titleSnapshot: "minimo予約",
  status: "active", googleEventId: "event", createdBy: null, updatedAt: "2026-12-01T09:00:00+09:00",
};

it.each([
  { name: "山田 花子", menu: "カット / カラー" },
  { name: "山田 花子", menu: " " },
  { name: " ", menu: "カット / カラー" },
  { name: "", menu: "" },
])("shows only the available Minimo fields in the cell, tooltip and reading label (%o)", (minimoLabel) => {
  const items: CalendarItem[] = [{ kind: "block", block: { ...block, minimoLabel }, span: { start: 600, end: 660 } }];
  const { container } = render(<Column slots={[]} items={items} widthPx={256} />);
  const event = container.querySelector<HTMLElement>("[data-event-tone=external]")!;
  expect(event.tagName).toBe("DIV");
  const visible = event.querySelector("[aria-hidden=true]")!.textContent;
  expect(visible).toContain("ミニモ予約");
  expect(visible).toContain("10:00–11:00");
  const fields = [minimoLabel.name, minimoLabel.menu].filter((s) => s.trim());
  for (const value of fields) expect(visible).toContain(value);
  expect(event.title).toBe(["ミニモ予約", "12月1日（火）", "10:00から11:00", ...fields].join("、"));
  expect(event.querySelector(".sr-only")?.textContent).toBe(event.title);
  expect(event.textContent).not.toMatch(/minimo予約|undefined|ブロック/);
});

it.each([
  ["minimo", "cancelled"], ["admin_block", "active"], ["google_calendar", "active"],
])("does not expose a Minimo label on %s / %s", (source, status) => {
  const other = { ...block, source, status, minimoLabel: { name: "対象外の氏名", menu: "対象外のメニュー" } };
  const { container } = render(<Column slots={[]} items={[{ kind: "block", block: other, span: { start: 600, end: 660 } }]} />);
  expect(container.innerHTML).not.toContain("対象外");
});

it.each([45, 60])("uses all available rows on a narrow %i minute Minimo booking", minutes => {
  const labeled = { ...block, minimoLabel: { name: "田中 葵", menu: "指名カット" } };
  const items: CalendarItem[] = [{ kind: "block", block: labeled, span: { start: 600, end: 600 + minutes } }];
  const { container } = render(<Column slots={[]} items={items} widthPx={46} />);
  const event = container.querySelector<HTMLElement>("[data-event-tone=external]")!;
  const fields = [...event.querySelector("[aria-hidden=true]")!.children];
  expect(fields.map((field) => field.textContent)).toEqual(["ミニモ", "田中 葵", "指名カット"]);
  expect(event.classList.contains("grid-cols-2")).toBe(minutes === 45);
  expect(event.classList.contains("leading-[0.875rem]")).toBe(minutes === 60);
  expect(fields[0].classList.contains("col-span-2")).toBe(minutes === 45);
  for (const field of fields.slice(1)) expect(field.classList.contains("text-clip")).toBe(minutes === 45);
  expect(event.title).toBe("ミニモ予約、12月1日（火）、10:00から11:00、田中 葵、指名カット");
});

it("shows overlapping Minimo and Google events side by side and keeps Minimo when Google is hidden", () => {
  const span = { start: 600, end: 660 };
  const items: CalendarItem[] = [
    { kind: "block", block, span },
    { kind: "block", block: { ...block, id: "manual", source: "google_calendar", titleSnapshot: "ミニモ" }, span },
  ];
  const { container, rerender } = render(<Column slots={[]} items={items} widthPx={120} />);
  const cells = () => [...container.querySelectorAll<HTMLElement>("[data-event-tone=external]")];
  const [automatic, manual] = cells();
  expect(automatic.style.left).not.toBe(manual.style.left);
  expect(automatic.style.width).toContain("50%");
  expect(manual.style.width).toContain("50%");
  expect(automatic.querySelector("[aria-hidden=true]")?.textContent).toBe("ミニモ予約");
  expect(automatic.title).toBe(automatic.querySelector(".sr-only")?.textContent);
  expect(manual.title).toContain("Googleカレンダー");
  const visible = manual.querySelector("[aria-hidden=true]")!;
  expect([...visible.children].map((line) => line.textContent)).toEqual(["Google", "ミニモ"]);
  rerender(<Column slots={[]} items={items} widthPx={120} google={false} />);
  expect(cells()).toHaveLength(1);
  const [event] = cells();
  expect(event.tagName).toBe("DIV");
  expect(event.querySelector("[aria-hidden=true]")?.textContent).toBe("ミニモ予約10:00–11:00");
  expect(event.querySelector(".sr-only")?.textContent).toMatch(/^ミニモ予約、.*10:00から11:00$/);
  expect(event.textContent).not.toMatch(/ブロック|Google|minimo予約/);
  const third: CalendarItem = { kind: "block", block: { ...block, id: "third", source: "admin_block", titleSnapshot: "会議" }, span };
  rerender(<Column slots={[]} items={[...items, third]} widthPx={134} />);
  expect(cells()).toHaveLength(3);
  const [minimo, google] = cells();
  expect(minimo.classList.contains("px-px")).toBe(true);
  expect(minimo.querySelector("[aria-hidden=true]")?.textContent).toBe("ミニモ予約");
  expect(google.querySelector("[aria-hidden=true]")?.firstElementChild?.textContent).toBe("Google");
});

it("keeps the displayed name and the ordered menu together on a short booking", () => {
  const reservation = {
    id: "short", storeId: "s1", storeName: "A店", customerId: "c", customerDisplayName: "森 梢",
    source: "admin", status: "confirmed", resourceId: "r1", resourceName: "席", serviceId: "svc",
    serviceName: "ヘア｜カット / メンズ｜カラー", lineFriendStatus: null, cancellationFeeUnpaidAt: null,
    startAt: "2026-12-01T10:00:00+09:00", endAt: "2026-12-01T10:20:00+09:00",
  };
  const items: CalendarItem[] = [{ kind: "reservation", reservation, span: { start: 600, end: 620 } }];
  const { container } = render(<Column slots={[]} items={items} widthPx={105} />);
  const event = container.querySelector<HTMLButtonElement>("button[data-calendar-booking=short]")!;
  expect(event.textContent).toBe("森 梢カット / メンズ｜カラー");
  expect(event.title).toBe(event.getAttribute("aria-label"));
  expect(event.getAttribute("aria-label")).toContain("森 梢、12月1日、10:00から10:15（枠の解放 10:20）、カット / メンズ｜カラー");
});

describe("empty slot focus when the slot goes away", () => {
  it("moves focus to the nearest remaining slot in the same column", () => {
    const { container, rerender } = render(<Column slots={[540, 570, 600, 660]} />);
    slot(container, 600)?.focus();
    expect(document.activeElement).toBe(slot(container, 600));
    rerender(<Column slots={[540, 570, 660]} />);
    expect(document.activeElement).toBe(slot(container, 570));
  });

  it("falls back to the period heading when no slot is left", () => {
    const { container, rerender } = render(
      <>
        <h1 tabIndex={-1} data-calendar-period-heading="">
          12月1日
        </h1>
        <Column slots={[540]} />
      </>,
    );
    slot(container, 540)?.focus();
    rerender(
      <>
        <h1 tabIndex={-1} data-calendar-period-heading="">
          12月1日
        </h1>
        <Column slots={[]} />
      </>,
    );
    expect(document.activeElement).toBe(container.querySelector("h1"));
  });

  it("leaves focus alone when it was not on a slot", () => {
    const { container, rerender } = render(
      <>
        <button type="button">other</button>
        <Column slots={[540, 570]} />
      </>,
    );
    container.querySelector("button")?.focus();
    rerender(
      <>
        <button type="button">other</button>
        <Column slots={[570]} />
      </>,
    );
    expect(document.activeElement).toBe(container.querySelector("button"));
  });

  it("still recovers when the browser fires blur as the focused slot is removed", () => {
    const { container, rerender } = render(<Column slots={[540, 570, 600]} />);
    const focused = slot(container, 600);
    focused?.focus();
    // Chrome has fired blur on removal; React's onBlur runs before the layout effect.
    fireEvent.blur(focused as HTMLElement);
    rerender(<Column slots={[540, 570]} />);
    expect(document.activeElement).toBe(slot(container, 570));
  });

  it("keeps the mark when the same slot is focused again within the tick, so a later removal still recovers", async () => {
    const { container, rerender } = render(<Column slots={[540, 570, 600]} />);
    const focused = slot(container, 600) as HTMLElement;
    focused.focus();
    fireEvent.blur(focused);
    focused.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    rerender(<Column slots={[540, 570]} />);
    expect(document.activeElement).toBe(slot(container, 570));
  });
});
