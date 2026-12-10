// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CalendarEvent, eventLines, rootFontScale, useRootFontScale } from "./event";

const base = { title: "山田 花子", start: "10:00", range: "10:00–11:00", detail: "カット" } as const;
const booking = { ...base, marker: null };
const pending = { ...base, marker: "承認待ち", tone: "pending" } as const;
const texts = (args: Parameters<typeof eventLines>[0]) => eventLines(args).lines.map((line) => line.text);

describe("eventLines", () => {
  it("shows the name, time range and menu when the block is tall and wide", () => {
    expect(texts({ ...booking, heightPx: 60, widthPx: 140 })).toEqual(["山田 花子", "10:00–11:00", "カット"]);
  });

  it("puts a short booking on one row with its start time first", () => {
    const result = eventLines({ ...booking, heightPx: 24, widthPx: 140 });
    expect(result.inline).toBe(true);
    expect(result.lines.map((line) => line.text)).toEqual(["10:00", "山田 花子"]);
  });

  it("drops the time before the name on a narrow block", () => {
    expect(texts({ ...booking, heightPx: 24, widthPx: 60 })).toEqual(["山田 花子"]);
    expect(texts({ ...booking, heightPx: 60, widthPx: 60 })).toEqual(["山田 花子", "10:00"]);
  });

  it("keeps a one-row block's time only where time and name both fit", () => {
    // At 74px "10:00 山田 花子" cut both to a character in a browser.
    expect(texts({ ...booking, heightPx: 24, widthPx: 74 })).toEqual(["山田 花子"]);
    expect(texts({ ...pending, heightPx: 24, widthPx: 74 })).toEqual(["承認待ち"]);
    expect(texts({ ...booking, heightPx: 24, widthPx: 100 })).toEqual(["10:00", "山田 花子"]);
  });

  it("lets the name of a narrow tall block wrap instead of cutting it", () => {
    const name = (widthPx: number) =>
      eventLines({ ...booking, heightPx: 60, widthPx }).lines.find((line) => line.part === "title");
    expect(name(40)?.wrap).toBe(true);
    expect(name(140)?.wrap).toBe(false);
  });

  it("never drops the marker, which the fill alone does not convey", () => {
    expect(texts({ ...pending, heightPx: 24, widthPx: 60 })).toEqual(["承認待ち"]);
    expect(texts({ ...pending, heightPx: 24, widthPx: 140 })).toEqual(["承認待ち", "山田 花子"]);
    expect(texts({ ...pending, heightPx: 40, widthPx: 140 })).toEqual(["承認待ち・山田 花子", "10:00–11:00"]);
    expect(texts({ ...pending, heightPx: 60, widthPx: 140 })).toEqual(["承認待ち", "山田 花子", "10:00–11:00"]);
    expect(texts({ ...pending, heightPx: 70, widthPx: 140 })).toEqual(["承認待ち", "山田 花子", "10:00–11:00", "カット"]);
    expect(texts({ ...pending, heightPx: 60, widthPx: 60 })).toEqual(["承認待ち", "山田 花子"]);
  });

  it("names the source of a short external event, not just its color", () => {
    const external = { ...base, title: "歯科", marker: "Google", detail: "" };
    expect(texts({ ...external, heightPx: 24, widthPx: 140 })).toEqual(["Google", "歯科"]);
    expect(texts({ ...external, heightPx: 40, widthPx: 140 })).toEqual(["Google・歯科", "10:00–11:00"]);
  });

  it("shows the menu line only where it fits below the other lines", () => {
    // Three 16px lines and the 4px padding: 52px.
    expect(texts({ ...booking, heightPx: 51, widthPx: 140 })).toEqual(["山田 花子", "10:00–11:00"]);
    expect(texts({ ...booking, heightPx: 52, widthPx: 140 })).toEqual(["山田 花子", "10:00–11:00", "カット"]);
    // With a marker on its own line and the 承認待ち border (2px), four lines need 70px.
    expect(texts({ ...pending, heightPx: 69, widthPx: 140 })).toHaveLength(3);
    expect(texts({ ...pending, heightPx: 70, widthPx: 140 })).toHaveLength(4);
  });

  it("gives every line a distinct part, so the parts can be keys", () => {
    for (const heightPx of [20, 40, 60]) {
      for (const marker of [null, "承認待ち", "Google"]) {
        const parts = eventLines({ ...base, marker, heightPx, widthPx: 140 }).lines.map((line) => line.part);
        expect(new Set(parts).size).toBe(parts.length);
      }
    }
  });
});

describe("text size", () => {
  afterEach(() => {
    document.documentElement.style.fontSize = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("is 1 at a 16px root and where the size cannot be read", () => {
    document.documentElement.style.fontSize = "16px";
    expect(rootFontScale()).toBe(1);
    vi.spyOn(window, "getComputedStyle").mockReturnValue({ fontSize: "" } as CSSStyleDeclaration);
    expect(rootFontScale()).toBe(1);
  });

  it("scales with a larger root, so a 24px root shows fewer lines in the same box", () => {
    document.documentElement.style.fontSize = "24px";
    const scale = rootFontScale();
    expect(scale).toBe(1.5);
    expect(texts({ ...booking, heightPx: 54, widthPx: 140 })).toHaveLength(3);
    expect(texts({ ...booking, heightPx: 54, widthPx: 140, scale })).toEqual(["山田 花子", "10:00–11:00"]);
    expect(eventLines({ ...booking, heightPx: 40, widthPx: 140, scale }).inline).toBe(true);
  });

  it("grows the rem padding with the text size, but not the 承認待ち border", () => {
    // At a 32px root: three 32px lines and 8px of padding, 104px; a 承認待ち block's four
    // lines also take its 2px border, which stays 2px: 138px.
    expect(texts({ ...booking, heightPx: 103, widthPx: 300, scale: 2 })).toHaveLength(2);
    expect(texts({ ...booking, heightPx: 104, widthPx: 300, scale: 2 })).toEqual(["山田 花子", "10:00–11:00", "カット"]);
    expect(texts({ ...pending, heightPx: 137, widthPx: 300, scale: 2 })).toHaveLength(3);
    expect(texts({ ...pending, heightPx: 138, widthPx: 300, scale: 2 })).toHaveLength(4);
  });

  it("is read again for every column, from one hidden probe, when the text size changes", () => {
    // No event reports a new browser text size, so a hidden 1rem box is watched for it.
    const callbacks: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe() {}
      disconnect() {}
    });
    document.documentElement.style.fontSize = "16px";
    const one = renderHook(() => useRootFontScale());
    const two = renderHook(() => useRootFontScale());
    expect(callbacks).toHaveLength(1);
    expect(document.querySelectorAll("[data-root-font-probe]")).toHaveLength(1);
    expect([one.result.current, two.result.current]).toEqual([1, 1]);
    document.documentElement.style.fontSize = "24px";
    act(() => callbacks[0]());
    expect([one.result.current, two.result.current]).toEqual([1.5, 1.5]);
    one.unmount();
    two.unmount();
    expect(document.querySelectorAll("[data-root-font-probe]")).toHaveLength(0);
  });
});

describe("short block line height", () => {
  afterEach(cleanup);
  const block = (inline: boolean, height: number, tone: "confirmed" | "pending" = "confirmed") => {
    const { container } = render(
      createElement(CalendarEvent, { tone, inline, lines: [{ part: "title", text: "x" }], label: "l", style: { top: 0, height } }),
    );
    return container.firstElementChild as HTMLElement;
  };
  const CAPPED = "leading-[min(1rem,var(--event-line,1rem))]";

  it("caps a one-row block's line at the box height so a large text size cannot spill it", () => {
    const el = block(true, 24);
    expect(el.style.getPropertyValue("--event-line")).toBe("24px");
    expect(el.className).toContain(CAPPED);
    expect(el.style.fontSize).toBe("min(0.75rem, calc(var(--event-line) * 0.75))");
  });

  it("caps a 15-minute block at its 18px height", () => {
    expect(block(true, 18).style.getPropertyValue("--event-line")).toBe("18px");
  });

  it("leaves out a pending block's 2px border from the line room", () => {
    expect(block(true, 24, "pending").style.getPropertyValue("--event-line")).toBe("22px");
  });

  it("keeps a multi-line block's leading-4 and sets no cap", () => {
    const el = block(false, 80);
    expect(el.style.getPropertyValue("--event-line")).toBe("");
    expect(el.className).toContain("leading-4");
    expect(el.className).not.toContain(CAPPED);
    expect(el.style.fontSize).toBe("");
  });
});

describe("resize grip size", () => {
  afterEach(cleanup);
  it("caps the grip and its bar at their 16px sizes, so a larger text size cannot push the bar into a short block's text", () => {
    const { container } = render(
      createElement(CalendarEvent, {
        tone: "confirmed",
        inline: true,
        lines: [{ part: "title", text: "x" }],
        label: "l",
        style: { top: 0, height: 24 },
        onSelect: vi.fn(),
        onPointerDown: vi.fn(),
      }),
    );
    const grip = container.querySelector("[data-calendar-resize-grip]") as HTMLElement;
    const bar = grip.firstElementChild as HTMLElement;
    // The rem sizes as before up to a 16px root (8px grip, 2px by 16px bar), never larger.
    expect(grip.className).toContain("h-[min(0.5rem,8px)]");
    expect(bar.className).toContain("h-[min(0.125rem,2px)]");
    expect(bar.className).toContain("w-[min(1rem,16px)]");
    // No spacing-scale size (h-2, h-0.5, w-4 are rem and grow with the text size).
    for (const el of [grip, bar]) expect(el.className).not.toMatch(/(?:^|\s)[hw]-\d+(?:\.\d+)?(?=\s|$)/);
  });
});
