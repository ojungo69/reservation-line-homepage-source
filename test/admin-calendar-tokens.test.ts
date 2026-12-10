import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// Admin calendar V2 tokens (spec 008 T004, DESIGN.md §3-4, UX-22): the pairs
// DESIGN.md §3 assigns keep WCAG 2.x contrast in light and dark, including text
// on the glass that floats over the scrolling grid, whatever block is beneath.
// T005 adds what touches on the time grid: block edges over the grid's tints.
// T017 adds the time grid's own lines with increased contrast.

type Rgba = [number, number, number, number];
type Theme = "light" | "dark";

const css = readFileSync("public/glass-tokens.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
// Token values count only in the unconditional :root block that opens the file,
// where both stacks read them (not one wrapped in an at-rule).
const root = /^\s*:root\s*\{([^{}]*)\}/.exec(css)?.[1] ?? "";

const parse = (value: string): Rgba => {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return [n >> 16, (n >> 8) & 255, n & 255, 1];
  }
  const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value);
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])];
  throw new Error(`unsupported color: ${value}`);
};

// Light reads --mg-<name>; dark reads --mg-dark-<name>, which is what both
// stacks remap the active aliases to.
const color = (theme: Theme, name: string): Rgba => {
  const token = theme === "light" ? `--mg-${name}` : `--mg-dark-${name}`;
  const match = new RegExp(`(?:^|[{;])\\s*${token}\\s*:\\s*([^;{}]+?)\\s*;`, "m").exec(root);
  if (!match) throw new Error(`${token} is not declared in the :root block of public/glass-tokens.css`);
  return parse(match[1]);
};

const linear = (channel: number) => {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = ([r, g, b]: Rgba) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a: Rgba, b: Rgba) => {
  // Contrast is defined for opaque colors only; translucent ones go through over().
  if (a[3] !== 1 || b[3] !== 1) throw new Error(`contrast needs opaque colors: ${a.join()} / ${b.join()}`);
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};

// A translucent fill painted over an opaque backdrop (source-over in sRGB).
const over = ([r, g, b, a]: Rgba, [br, bg, bb]: Rgba): Rgba => [
  r * a + br * (1 - a),
  g * a + bg * (1 - a),
  b * a + bb * (1 - a),
  1
];

// The glass classes also run saturate() on the backdrop (Filter Effects 1
// matrix, clamped). Read each tier's amount from the stylesheet so a change to
// one tier is checked against that tier.
const saturation = (tier: string) =>
  Number(new RegExp(`\\.${tier}\\s*\\{[^}]*saturate\\(([\\d.]+)\\)`).exec(css)?.[1]);
const saturate = ([r, g, b]: Rgba, s: number): Rgba => {
  const clamp = (v: number) => Math.min(255, Math.max(0, v));
  return [
    clamp((0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b),
    clamp((0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b),
    clamp((0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b),
    1
  ];
};

const TEXT = 4.5; // WCAG 1.4.3
const UI = 3; // WCAG 1.4.11: outlines, focus rings, icons, the today circle

// DESIGN.md §3 roles. The grid line is a supporting divider and is not here;
// with increased contrast it is checked against the grid below (T017).
const OPAQUE_PAIRS: Array<[string, string, number]> = [
  ["cal-text", "cal-outer", TEXT],
  ["cal-text", "cal-surface", TEXT],
  ["cal-text", "cal-detail", TEXT],
  ["cal-text-secondary", "cal-outer", TEXT],
  ["cal-text-secondary", "cal-surface", TEXT],
  ["cal-text-secondary", "cal-detail", TEXT],
  ["cal-primary", "cal-outer", TEXT],
  ["cal-primary", "cal-surface", TEXT],
  ["cal-primary", "cal-detail", TEXT],
  ["cal-on-primary", "cal-primary", TEXT],
  ["cal-on-selected", "cal-selected", TEXT],
  ["cal-on-confirmed", "cal-confirmed", TEXT],
  ["cal-on-pending", "cal-pending", TEXT],
  ["cal-on-external", "cal-external", TEXT],
  ["cal-alert", "cal-outer", TEXT],
  ["cal-alert", "cal-surface", TEXT],
  ["cal-alert", "cal-detail", TEXT],
  ["cal-outline", "cal-outer", UI],
  ["cal-outline", "cal-surface", UI],
  ["cal-outline", "cal-detail", UI],
  // T017 CommandItem selected outline (--color-ring = ink) on popover/accent fills
  ["ink", "paper-elevated", UI],
  ["ink", "fill-subtle", UI]
];

// Everything that can scroll beneath the floating glass.
const BACKDROPS = [
  "cal-surface",
  "cal-outer",
  "cal-confirmed",
  "cal-pending",
  "cal-external",
  "cal-primary",
  "cal-selected"
];

// The floating parts (DESIGN.md §3: blur only on these), their material tier,
// and the colors allowed on each. Text sitting directly on the bar's glass is
// body color only (text on a primary fill, such as today's date, uses
// cal-on-primary, an opaque pair checked above): cal-text-secondary and
// cal-primary text fall below 4.5:1 on the glass over a block (light: about
// 3.9 and 4.1), so primary appears on the bar only as a fill, an icon or a
// focus ring. cal-outline may sit on the bar but never as a control's only
// cue: it falls to about 2.9:1 (light) and 2.4:1 (dark) on the glass over a
// block, so bar controls are told apart by their text or icon (DESIGN.md §3).
const GLASS: Array<{ part: string; tier: string; colors: Array<[string, number]> }> = [
  { part: "top bar", tier: "glass-thick", colors: [["cal-text", TEXT], ["cal-primary", UI]] },
  { part: "add button", tier: "glass-thick", colors: [["cal-primary", UI]] },
  {
    part: "details",
    tier: "glass-modal",
    colors: [
      ["cal-text", TEXT],
      ["cal-text-secondary", TEXT],
      ["cal-primary", TEXT],
      ["cal-alert", TEXT],
      ["cal-outline", UI]
    ]
  }
];

// T005: what touches on the time grid (tasks.md T005, column.tsx). A block can
// sit on the plain surface, the closed-hours tint, today's tint in the week, or
// both tints. Tailwind mixes the tints in oklab; source-over in sRGB is close at
// these margins.
const tinted = (theme: Theme, name: string, alpha: number, under: Rgba): Rgba => {
  const [r, g, b] = color(theme, name);
  return over([r, g, b, alpha], under);
};
const gridBackdrops = (theme: Theme): Array<[string, Rgba]> => {
  const surface = color(theme, "cal-surface");
  const today = tinted(theme, "cal-selected", 0.2, surface);
  // Closed hours: cal-text at 5% in light, the opaque outer color in dark.
  const closed = (under: Rgba) => (theme === "light" ? tinted(theme, "cal-text", 0.05, under) : color(theme, "cal-outer"));
  return [
    ["surface", surface],
    ["today", today],
    ["closed hours", closed(surface)],
    ["closed hours today", closed(today)]
  ];
};
// A block's own edge: the fill of a confirmed or external block, and the
// outline-colored border of a pending one, whose fill is about 1.1:1 on the light
// surface. The now line is ringed in the surface color, so it only ever meets
// that ring (cal-alert on cal-surface, above); without the ring it is about
// 1.0:1 on a confirmed block in dark.
const GRID_EDGES = ["cal-confirmed", "cal-external", "cal-outline"];

// The month view's cells: the surface, the selected day, and a hovered cell.
const monthBackdrops = (theme: Theme): Array<[string, Rgba]> => {
  const surface = color(theme, "cal-surface");
  return [
    ["month surface", surface],
    ["selected day", color(theme, "cal-detail")],
    ["hovered day", tinted(theme, "cal-text", 0.08, surface)]
  ];
};

// T017 (DESIGN.md §4): with increased contrast (prefers-contrast: more) the
// calendar's own lines reach 3:1 on any part of the calendar beneath them: every
// class string with border-cal-grid in grid.tsx (hour and half-hour lines),
// column.tsx (column dividers) and month-view.tsx (the month grid). Read from the
// classes: cal-outline on these backdrops already passes (GRID_EDGES), so only
// the class in use shows the lines take it.
const GRID_LINE_FILES: Array<[string, (theme: Theme) => Array<[string, Rgba]>]> = [
  ["grid.tsx", gridBackdrops],
  ["column.tsx", gridBackdrops],
  ["month-view.tsx", monthBackdrops]
];
const moreContrastGridLines = () =>
  GRID_LINE_FILES.flatMap(([file, backdrops]) =>
    [...readFileSync(`admin-app/src/components/calendar-v2/${file}`, "utf8").matchAll(/"([^"]*\bborder-cal-grid\b[^"]*)"/g)].map(
      ([, classes]) => {
        const border = (variant: string) =>
          new RegExp(`(?:^|\\s)${variant}border-(cal-[a-z-]+)(?:/(\\d+))?(?=\\s|$)`).exec(classes);
        // Its contrast-more: color, else its own (a /percent is mixed over the backdrop).
        const match = border("contrast-more:") ?? border("");
        if (!match) throw new Error(`no border color on a grid line: ${classes}`);
        return { classes, name: match[1], alpha: match[2] ? Number(match[2]) / 100 : 1, backdrops };
      }
    )
  );

describe("admin calendar V2 tokens", () => {
  it("measures contrast with the WCAG formula", () => {
    expect(contrast([0, 0, 0, 1], [255, 255, 255, 1])).toBeCloseTo(21, 5);
    expect(contrast(parse("#FFFFFF"), parse("#1A73E8"))).toBeCloseTo(4.505, 3);
    expect(() => contrast(parse("rgba(60, 64, 67, 0)"), parse("#FFFFFF"))).toThrow(/opaque/);
    expect(over([255, 255, 255, 0.5], [0, 0, 0, 1])).toEqual([127.5, 127.5, 127.5, 1]);
    for (const { tier } of GLASS) expect(saturation(tier), tier).toBeGreaterThan(0);
    // Grey has no saturation to boost; saturate(1) changes nothing; saturate(0)
    // collapses a color to its luma (0.213 R + 0.715 G + 0.072 B).
    expect(saturate([128, 128, 128, 1], 1.8).map(Math.round)).toEqual([128, 128, 128, 1]);
    expect(saturate([26, 115, 232, 1], 1).map(Math.round)).toEqual([26, 115, 232, 1]);
    expect(saturate([255, 0, 0, 1], 0).map((v) => Number(v.toFixed(3)))).toEqual([54.315, 54.315, 54.315, 1]);
  });

  for (const theme of ["light", "dark"] as const) {
    it(`keeps every block's edge apart from the time grid beneath it (${theme})`, () => {
      for (const [where, backdrop] of gridBackdrops(theme)) {
        for (const edge of GRID_EDGES) {
          expect(contrast(color(theme, edge), backdrop), `${edge} on ${where}`).toBeGreaterThanOrEqual(UI);
        }
      }
    });

    it(`keeps the calendar's lines at 3:1 with increased contrast (${theme})`, () => {
      const lines = moreContrastGridLines();
      // The hour line, the half-hour line, the column divider, and the month grid's
      // top edge and cell borders.
      expect(
        lines.map(({ classes }) => classes),
        "expected 5 double-quoted class strings with border-cal-grid in grid.tsx, column.tsx and month-view.tsx; a template literal or a new file is not read",
      ).toHaveLength(5);
      for (const { classes, name, alpha, backdrops } of lines) {
        for (const [where, backdrop] of backdrops(theme)) {
          const line = alpha === 1 ? color(theme, name) : tinted(theme, name, alpha, backdrop);
          expect(contrast(line, backdrop), `${classes} on ${where}`).toBeGreaterThanOrEqual(UI);
        }
      }
    });

    it(`keeps the closed-hours label above the darker grid lines with increased contrast (${theme})`, () => {
      // The lines layer sits above the closed-hours bands (z-1). With increased
      // contrast the lines are cal-outline, so the label lifts over them on a
      // cal-surface patch, where cal-text-secondary stays readable.
      const lines = /data-grid-lines=""\s+className="[^"]*\bz-(\d+)\b/.exec(readFileSync("admin-app/src/components/calendar-v2/grid.tsx", "utf8"));
      const label = /data-closure=""[\s\S]*?<span className="([^"]*)"/.exec(readFileSync("admin-app/src/components/calendar-v2/column.tsx", "utf8"));
      expect(lines, "grid-lines layer with a z-index in grid.tsx").not.toBeNull();
      expect(label, "closed-hours label span in column.tsx").not.toBeNull();
      const classes = label![1].split(/\s+/);
      const lifted = classes.map((c) => /^contrast-more:z-(\d+)$/.exec(c)?.[1]).find(Boolean);
      expect(Number(lifted), "contrast-more z-index of the label").toBeGreaterThan(Number(lines![1]));
      expect(classes).toContain("contrast-more:relative");
      // Lifted over the slots too, so it must not take their presses.
      expect(classes).toContain("contrast-more:pointer-events-none");
      expect(classes).toContain("contrast-more:bg-cal-surface");
      expect(contrast(color(theme, "cal-text-secondary"), color(theme, "cal-surface"))).toBeGreaterThanOrEqual(TEXT);
    });

    it(`keeps every opaque pair readable (${theme})`, () => {
      for (const [fg, bg, min] of OPAQUE_PAIRS) {
        expect(contrast(color(theme, fg), color(theme, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(min);
      }
    });

    it(`keeps the floating glass readable over anything beneath it (${theme})`, () => {
      for (const { part, tier, colors } of GLASS) {
        const glass = color(theme, `${tier}-bg`);
        for (const backdrop of BACKDROPS) {
          const fill = color(theme, backdrop);
          for (const beneath of [fill, saturate(fill, saturation(tier))]) {
            const face = over(glass, beneath);
            for (const [fg, min] of colors) {
              expect(contrast(color(theme, fg), face), `${part}: ${fg} over ${backdrop}`).toBeGreaterThanOrEqual(min);
            }
          }
        }
        // Reduced transparency and increased contrast swap the glass for the
        // opaque elevated paper (public/glass-tokens.css media blocks).
        for (const [fg, min] of colors) {
          const fallback = color(theme, "paper-elevated");
          expect(contrast(color(theme, fg), fallback), `${part}: ${fg} without glass`).toBeGreaterThanOrEqual(min);
        }
      }
    });
  }
});
