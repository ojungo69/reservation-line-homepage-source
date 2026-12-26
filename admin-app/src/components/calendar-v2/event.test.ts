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

  it("shares one line between the name and the menu on a short booking", () => {
    const result = eventLines({ ...booking, heightPx: 24, widthPx: 140 });
    expect(result.inline).toBe(true);
    expect(result.lines.map((line) => line.text)).toEqual(["山田 花子", "カット"]);
    expect(texts({ ...booking, heightPx: 18, widthPx: 230 })).toEqual(["10:00", "山田 花子", "カット"]);
  });

  it("gives a memo's title a second line before its time", () => {
    const memo = { marker: "メモ", title: "18時の方は17時50分に来店", start: "12:55", range: "12:55–14:30", detail: "", tone: "memo" } as const;
    const lines = (heightPx: number, widthPx: number) => eventLines({ ...memo, heightPx, widthPx }).lines.map(({ part, wrap }) => (wrap ? `${part}+` : part));
    // The border takes 2px, so 54px of text is three rows only from 56px.
    expect(lines(69, 140)).toEqual(["marker", "title+"]);
    expect(lines(70, 140)).toEqual(["marker", "title+", "time"]);
    expect(lines(70, 60)).toEqual(["marker", "title+"]);
    expect(eventLines({ ...memo, heightPx: 48, widthPx: 140 }).lines.map((line) => line.text)).toEqual(["メモ・18時の方は17時50分に来店", "12:55–14:30"]);
    expect(eventLines({ ...memo, heightPx: 18, widthPx: 140 }).lines.map((line) => line.text)).toEqual(["メモ", "18時の方は17時50分に来店"]);
    // One that fits leaves the third row to the time.
    expect(eventLines({ ...memo, title: "休憩", heightPx: 69, widthPx: 140 }).lines.map((line) => line.text)).toEqual(["メモ", "休憩", "12:55–14:30"]);
    // Ten characters need 120px between the padding and the border.
    const wraps = (widthPx: number) => eventLines({ ...memo, title: "十文字の題名のメモだ", heightPx: 69, widthPx }).lines[1]?.wrap;
    expect([wraps(133), wraps(134)]).toEqual([true, false]);
    // Half a column of the week.
    expect(eventLines({ ...memo, heightPx: 18, widthPx: 74 }).lines.map((line) => line.text)).toEqual(["メモ", "18時の方は17時50分に来店"]);
  });

  it("keeps both labels at the default one-hour height, including narrow columns", () => {
    for (const widthPx of [60, 95, 140, 260]) {
      expect(texts({ ...booking, heightPx: 48, widthPx })).toEqual(["山田 花子", "カット"]);
    }
    expect(texts({ ...booking, heightPx: 24, widthPx: 60 })).toEqual(["山田 花子", "カット"]);
    expect(texts({ ...booking, heightPx: 60, widthPx: 60 })).toEqual(["山田 花子", "カット"]);
  });

  it("puts a clock beside the name only when there is room for it", () => {
    const first = (widthPx: number, scale = 1) =>
      eventLines({ ...booking, heightPx: 48 * scale, widthPx, scale }).lines[0];
    expect(first(99).trailingTime).toBeUndefined();
    expect(first(100).trailingTime).toBe("10:00");
    expect(first(164).trailingTime).toBe("10:00–11:00");
    expect(first(164, 2).trailingTime).toBeUndefined();
  });

  it("shows a source without an empty title, even at the smallest height", () => {
    const minimo = { ...base, marker: "ミニモ予約", title: "", detail: "" };
    expect(texts({ ...minimo, heightPx: 18, widthPx: 165 })).toEqual(["ミニモ予約"]);
    expect(texts({ ...minimo, heightPx: 48, widthPx: 54 })).toEqual(["ミニモ予約"]);
    expect(texts({ ...minimo, heightPx: 90, widthPx: 110 })).toEqual(["ミニモ予約", "10:00–11:00"]);
  });

  it("keeps Minimo and both available fields on small cards", () => {
    const minimo = { ...base, marker: "ミニモ予約", tone: "external" } as const;
    expect(texts({ ...minimo, heightPx: 24, widthPx: 95 })).toEqual(["ミニモ", "山田 花子", "カット"]);
    expect(texts({ ...minimo, heightPx: 24, widthPx: 260 })).toEqual(["ミニモ予約", "10:00", "山田 花子", "カット"]);
    expect(texts({ ...minimo, heightPx: 48, widthPx: 56 })).toEqual(["ミニモ", "山田 花子", "カット"]);
    expect(texts({ ...minimo, heightPx: 48, widthPx: 95 })).toEqual(["ミニモ", "山田 花子", "カット"]);
    expect(eventLines({ ...minimo, heightPx: 48, widthPx: 110 }).lines[0].trailingTime).toBe("10:00");
    expect(eventLines({ ...minimo, heightPx: 48, widthPx: 42 }).lines[0].trailingTime).toBeUndefined();
    expect(texts({ ...minimo, heightPx: 24, widthPx: 60, detail: "" })).toEqual(["ミニモ", "山田 花子"]);
    expect(texts({ ...minimo, heightPx: 24, widthPx: 42 })).toEqual(["ミニモ"]);
    expect(texts({ ...minimo, heightPx: 80, widthPx: 160 })).toEqual(["ミニモ予約", "山田 花子", "10:00–11:00", "カット"]);
  });

  it("keeps a booking without a menu readable without an empty line", () => {
    expect(texts({ ...booking, detail: "", heightPx: 24, widthPx: 74 })).toEqual(["山田 花子"]);
    expect(texts({ ...pending, heightPx: 24, widthPx: 74 })).toEqual(["待ち", "山田 花子", "カット"]);
    expect(texts({ ...booking, detail: "", heightPx: 24, widthPx: 100 })).toEqual(["10:00", "山田 花子"]);
  });

  it("clips the marked heading only if the ellipsis would replace the entire name", () => {
    const first = (widthPx: number) => eventLines({ ...pending, heightPx: 48, widthPx }).lines[0];
    expect(first(56).clip).toBe(true);
    expect(first(68).clip).toBe(false);
  });

  it("lets the name of a narrow tall block wrap instead of cutting it", () => {
    const name = (widthPx: number) =>
      eventLines({ ...booking, heightPx: 60, widthPx }).lines.find((line) => line.part === "title");
    expect(name(40)?.wrap).toBe(true);
    expect(name(140)?.wrap).toBe(false);
  });

  it("never drops the marker, which the fill alone does not convey", () => {
    expect(texts({ ...pending, heightPx: 24, widthPx: 60 })).toEqual(["待ち", "山田 花子", "カット"]);
    expect(texts({ ...pending, heightPx: 24, widthPx: 140 })).toEqual(["承認待ち", "山田 花子", "カット"]);
    expect(texts({ ...pending, heightPx: 40, widthPx: 140 })).toEqual(["承認待ち・山田 花子", "カット"]);
    expect(texts({ ...pending, heightPx: 60, widthPx: 140 })).toEqual(["承認待ち", "山田 花子", "カット"]);
    expect(texts({ ...pending, heightPx: 70, widthPx: 140 })).toEqual(["承認待ち", "山田 花子", "10:00–11:00", "カット"]);
    expect(texts({ ...pending, heightPx: 60, widthPx: 60 })).toEqual(["承認待ち", "山田 花子", "カット"]);
  });

  it("reserves room for the customer and menu on short or narrow pending bookings", () => {
    expect(texts({ ...pending, heightPx: 24, widthPx: 95 })).toEqual(["待ち", "山田 花子", "カット"]);
    expect(texts({ ...pending, heightPx: 48, widthPx: 56 })).toEqual(["待ち 山田 花子", "カット"]);
    expect(texts({ ...pending, heightPx: 24, widthPx: 42 })).toEqual(["待ち"]);
    expect(texts({ ...pending, heightPx: 48, widthPx: 95 })).toEqual(["待ち 山田 花子", "カット"]);
  });

  it("names the source of a short external event, not just its color", () => {
    const external = { ...base, title: "歯科", marker: "Google", detail: "" };
    expect(texts({ ...external, heightPx: 24, widthPx: 140 })).toEqual(["Google", "歯科"]);
    expect(texts({ ...external, heightPx: 40, widthPx: 140 })).toEqual(["Google・歯科", "10:00–11:00"]);
    expect(texts({ ...external, heightPx: 40, widthPx: 56 })).toEqual(["Google", "歯科"]);
  });

  it("gives the time its own row once there is room for the name and menu", () => {
    // Three 16px lines and the 4px padding: 52px.
    expect(texts({ ...booking, heightPx: 51, widthPx: 140 })).toEqual(["山田 花子", "カット"]);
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
    expect(texts({ ...booking, heightPx: 54, widthPx: 140, scale })).toEqual(["山田 花子", "カット"]);
    expect(eventLines({ ...booking, heightPx: 40, widthPx: 140, scale }).inline).toBe(true);
  });

  it("grows the rem padding with the text size, but not the 承認待ち border", () => {
    // At a 32px root: three 32px lines and 8px of padding, 104px; a 承認待ち block's four
    // lines also take its 2px border, which stays 2px: 138px.
    expect(texts({ ...booking, heightPx: 103, widthPx: 300, scale: 2 })).toHaveLength(2);
    expect(texts({ ...booking, heightPx: 104, widthPx: 300, scale: 2 })).toEqual(["山田 花子", "10:00–11:00", "カット"]);
    expect(texts({ ...pending, heightPx: 137, widthPx: 300, scale: 2 })).toHaveLength(3);
    expect(texts({ ...pending, heightPx: 138, widthPx: 300, scale: 2 })).toHaveLength(4);
    expect(eventLines({ ...pending, heightPx: 37, widthPx: 140 }).inline).toBe(true);
    expect(eventLines({ ...pending, heightPx: 38, widthPx: 140 }).inline).toBe(false);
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

  it("keeps a short booking's labels together above the cleaning rule", () => {
    const { getByRole } = render(createElement(CalendarEvent, {
      tone: "confirmed", ...eventLines({ ...booking, heightPx: 18, widthPx: 640 }),
      label: "短時間", style: { height: 18 }, cleaning: { top: 8, height: 4 }, onSelect: vi.fn(),
    }));
    const card = getByRole("button", { name: "短時間" });
    for (const text of [...card.children].filter(e => e.textContent)) {
      expect(text.classList.contains("bg-inherit")).toBe(true);
      expect(text.classList.contains("max-w-fit")).toBe(true);
    }
    expect(card.querySelector("[data-cleaning]")?.getAttribute("style")).toContain("top: 8px");
  });

  it("shares the row between long names and menus without losing the accessible text", () => {
    const fields = { ...booking, title: "予約者名".repeat(10), detail: "メニュー".repeat(10) };
    const label = `${fields.title}、${fields.detail}`;
    const { getByRole } = render(createElement(CalendarEvent, {
      tone: "confirmed", ...eventLines({ ...fields, heightPx: 22, widthPx: 56 }),
      label, style: { height: 22 }, onSelect: vi.fn(),
    }));
    const card = getByRole("button", { name: label });
    expect(card.classList.contains("px-0.5")).toBe(true);
    expect(card.classList.contains("gap-1")).toBe(true);
    expect([...card.children].map((child) => child.textContent)).toEqual([fields.title, fields.detail]);
    for (const child of card.children) expect(child.className).toMatch(/\bflex-1\b/);
  });

  it.each([
    [booking, 42, true], [booking, 56, false], [pending, 60, true], [pending, 95, false],
  ] as const)("keeps the first glyph when there is no room for it and an ellipsis (%o, %ipx)", (data, widthPx, clip) => {
    const label = "山田 花子、カット";
    const { getByRole } = render(createElement(CalendarEvent, {
      tone: data.marker ? "pending" : "confirmed", ...eventLines({ ...data, heightPx: 18, widthPx }),
      label, style: { height: 18 }, onSelect: vi.fn(),
    }));
    const card = getByRole("button", { name: label });
    expect(card.title).toBe(label);
    const pair = [...card.children].slice(-2);
    expect(pair.map((span) => span.textContent)).toEqual(["山田 花子", "カット"]);
    for (const child of pair) expect(child.classList.contains("text-clip")).toBe(clip);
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
