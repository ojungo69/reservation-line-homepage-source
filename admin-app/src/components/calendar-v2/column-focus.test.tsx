import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CalendarColumn } from "./columns";
import { CalendarColumnView } from "./column";

const column: CalendarColumn = { key: "s1:2026-12-01", dateKey: "2026-12-01", date: new Date("2026-12-01T00:00:00+09:00"), storeId: "s1", storeName: "A店" };

function Column({ slots }: Readonly<{ slots: readonly number[] }>) {
  return (
    <CalendarColumnView
      column={column}
      dayLabel="12月1日"
      items={[]}
      hidden={[]}
      closed={[]}
      closures={[]}
      entryMinute={540}
      slots={slots}
      tint={false}
      nowMinute={null}
      showNowDot={false}
      widthPx={null}
      selectedId={null}
      detailId={null}
      onSlot={() => undefined}
      onReservation={() => undefined}
    />
  );
}

const slot = (container: HTMLElement, minute: number) => container.querySelector<HTMLElement>(`[data-slot-minutes="${minute}"]`);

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
