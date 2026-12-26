import { useSyncExternalStore, type CSSProperties, type MouseEvent, type PointerEventHandler } from "react";
import { ignoreHeldEnter } from "@/hooks/use-confirmed-submit";
import { cn } from "@/lib/utils";

export type EventTone = "confirmed" | "pending" | "external" | "memo";

// wrap: a narrow block lets the name run onto a second line rather than cut it
// to one character.
export type EventLine = Readonly<{
  part: "marker" | "title" | "time" | "detail";
  text: string;
  strong?: boolean;
  wrap?: boolean;
  clip?: boolean;
  trailingTime?: string;
}>;

// The line (leading-4) and padding (py-0.5) scale with the text; the 1px border
// at the top and bottom of a pending booking or a memo does not.
const LINE_PX = 16;
const PAD_PX = 4;
const borderPx = (tone: EventTone) => (tone === "pending" || tone === "memo" ? 2 : 0);
// Narrow blocks use their space for the source, name and menu before the time.
const NARROW_PX = 72;
const INLINE_TIME_PX = 100;
const INLINE_RANGE_PX = 164;
// A pair of 12px glyphs plus two ellipses, the inline gap and side padding.
const PAIR_PX = 56;
const BASE_FONT_PX = 16;

/**
 * How much larger than 16px the browser's text size is, which scales every rem
 * line height and text width the thresholds above stand for. 1 where the style
 * cannot be read (jsdom, no document) or reads as nothing sensible.
 */
export function rootFontScale(): number {
  if (typeof document === "undefined") return 1;
  const px = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(px) && px > 0 ? px / BASE_FONT_PX : 1;
}

// No event reports a new browser text size (zoom fires resize, but keeps the
// scale), so one hidden 1rem box, shared by every column, is watched for it.
let sharedScale: number | undefined;
const scaleListeners = new Set<() => void>();
let stopProbe: (() => void) | undefined;

function watchRootFontScale(listener: () => void) {
  scaleListeners.add(listener);
  if (!stopProbe && typeof ResizeObserver !== "undefined") {
    sharedScale = rootFontScale();
    const probe = document.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    probe.dataset.rootFontProbe = "";
    probe.style.cssText = "position:fixed;top:0;left:0;width:1rem;height:0;visibility:hidden;pointer-events:none";
    document.body.append(probe);
    const observer = new ResizeObserver(() => {
      const next = rootFontScale();
      if (next === sharedScale) return;
      sharedScale = next;
      for (const notify of scaleListeners) notify();
    });
    observer.observe(probe);
    stopProbe = () => {
      observer.disconnect();
      probe.remove();
      stopProbe = undefined;
      sharedScale = undefined;
    };
  }
  return () => {
    scaleListeners.delete(listener);
    if (scaleListeners.size === 0) stopProbe?.();
  };
}

/** rootFontScale(), read once for every column and again when the text size changes. */
export function useRootFontScale(): number {
  return useSyncExternalStore(watchRootFontScale, () => sharedScale ?? rootFontScale(), () => 1);
}

function fitMarker(marker: string | null, width: number, rows: number, hasTitle: boolean): string | null {
  if (marker === "承認待ち" && (width < 54 || (rows < 3 && width < 120))) return "待ち";
  if (marker === "ミニモ予約") {
    if (hasTitle && (width < 64 || (rows < 3 && width < 140))) return "ミニモ";
    if (width < (rows < 2 ? 64 : 38)) return "ミニモ";
  }
  return marker;
}

function oneRowLines(marker: string | null, title: string, start: string, detail: string, width: number): EventLine[] {
  const lines: EventLine[] = [];
  let labelWidth = width;
  if (marker) {
    lines.push({ part: "marker", text: marker, strong: true });
    if (marker === "ミニモ予約" && width >= 224) lines.push({ part: "time", text: start });
    // Leave space for the status, its gap and the pending border.
    labelWidth -= marker.length * 12 + 6;
    const showTitle = detail ? labelWidth >= 26 : width >= INLINE_TIME_PX || ((marker === "ミニモ" || marker === "メモ") && labelWidth >= 14);
    if (!title || !showTitle) return lines;
  } else if (width >= (detail ? INLINE_RANGE_PX : INLINE_TIME_PX)) {
    lines.push({ part: "time", text: start });
  }
  const clip = labelWidth < (detail ? PAIR_PX : 24);
  lines.push({ part: "title", text: title, strong: !marker, clip });
  if (detail) lines.push({ part: "detail", text: detail, clip });
  return lines;
}

// With no title the source can use both lines on a narrow lane.
function headingLines(marker: string | null, title: string, width: number, rows: number, hasMenu: boolean): EventLine[] {
  const narrow = width < NARROW_PX;
  // A memo is its title, so a long one takes a second line at every width.
  // shortcut: every character as 12px, the border as if it grew with the text. It errs to two lines, which can cost the
  // time; measure the title if the time is missed.
  const wrap = marker === "メモ" ? title.length * 12 > width - 14 : narrow && !marker;
  const name: EventLine = { part: "title", text: title, strong: true, wrap: rows > 2 && wrap };
  if (!marker) return [name];
  if (!title) return [{ part: "marker", text: marker, strong: true, wrap: narrow }];
  if (rows === 2 && (!narrow || hasMenu)) {
    const compact = marker === "待ち" || marker === "ミニモ";
    const labelWidth = width - marker.length * 12 - (compact ? 3 : 12) - (narrow ? 6 : 12);
    return [{ ...name, text: `${marker}${compact ? " " : "・"}${title}`, clip: hasMenu && labelWidth < 24 }];
  }
  return [{ part: "marker", text: marker }, name];
}

/**
 * What a block can show at its drawn size. The marker (承認待ち, or the source of
 * an external event) is never dropped: the fill alone must not be what tells
 * those blocks apart from a booking (DESIGN.md §3). Give the menu a row before
 * reserving a whole row for the time.
 */
export function eventLines({
  marker: fullMarker,
  heightPx,
  widthPx,
  title,
  start,
  range,
  detail,
  tone = "confirmed",
  scale = 1,
}: Readonly<{
  marker: string | null;
  heightPx: number;
  widthPx: number | null;
  title: string;
  start: string;
  range: string;
  detail: string;
  tone?: EventTone;
  // rootFontScale(): the thresholds are for 16px text.
  scale?: number;
}>): { inline: boolean; lines: EventLine[]; textWidth: number; narrowLayout?: "pair" | "stack" } {
  const width = (widthPx ?? Infinity) / scale;
  const rows = Math.floor(((heightPx - borderPx(tone)) / scale - PAD_PX) / LINE_PX);
  const marker = fitMarker(fullMarker, width, rows, Boolean(title));
  if (rows < 2) {
    return { inline: true, textWidth: width, lines: oneRowLines(marker, title, start, detail, width) };
  }
  if (marker === "ミニモ" && detail && rows === 2) {
    // Three 14px lines fit a one-hour block. Keep the name and menu side by side only below that.
    if (heightPx / scale >= PAD_PX + 3 * 14) {
      return { inline: false, textWidth: width, narrowLayout: "stack", lines: [
        { part: "marker", text: marker, trailingTime: width >= 88 ? start : undefined },
        { part: "title", text: title, strong: true },
        { part: "detail", text: detail },
      ] };
    }
    const lines = [{ part: "marker" as const, text: marker }, ...oneRowLines(null, title, start, detail, width)];
    return { inline: false, textWidth: width, lines, narrowLayout: "pair" };
  }
  return { inline: false, textWidth: width, lines: multiRowLines(marker, title, start, range, detail, width, rows) };
}

function multiRowLines(
  marker: string | null, title: string, start: string, range: string, detail: string, width: number, rows: number,
): EventLine[] {
  const narrow = width < NARROW_PX;
  const lines = headingLines(marker, title, width, rows, Boolean(detail));
  if (detail && rows === 2 && width >= (marker ? 224 : INLINE_TIME_PX)) {
    lines[0] = { ...lines[0], trailingTime: width >= INLINE_RANGE_PX ? range : start };
  }
  const canFitTime = !narrow || (!marker && !detail);
  if (canFitTime && rows > lines.length + (detail || lines.at(-1)?.wrap ? 1 : 0)) lines.push({ part: "time", text: narrow ? start : range });
  if (detail) lines.push({ part: "detail", text: detail });
  return lines;
}

const TONE_CLASSES: Record<EventTone, string> = {
  confirmed: "bg-cal-confirmed text-cal-on-confirmed",
  // The fill alone is about 1.1:1 on the light work surface, so the block's edge
  // is drawn in the outline color, which keeps 3:1 on every surface under it
  // (test/admin-calendar-tokens.test.ts).
  pending: "border border-cal-outline bg-cal-pending text-cal-on-pending",
  external: "bg-cal-external text-cal-on-external",
  // No fill: it holds no time.
  memo: "border border-cal-outline bg-cal-surface text-cal-text",
};

function eventBoxStyle(style: CSSProperties, inline: boolean, tone: EventTone): CSSProperties {
  if (!inline || typeof style.height !== "number") return style;
  // The font follows the line (12:16 as in the default look), so glyphs fit the short box too.
  return {
    ...style,
    "--event-line": `${style.height - borderPx(tone)}px`,
    fontSize: "min(0.75rem, calc(var(--event-line) * 0.75))",
  } as CSSProperties;
}

/**
 * One booking or external event on the time grid. A surface-colored ring keeps
 * touching blocks apart; the selected one gets a primary ring outside a surface
 * gap. Only blocks that open something are buttons (onSelect, which gets the
 * button so focus can go back to it).
 */
export function CalendarEvent({
  tone,
  lines,
  inline,
  textWidth = Infinity,
  narrowLayout,
  label,
  style,
  selected = false,
  expanded = false,
  cleaning = null,
  bookingId,
  onSelect,
  onPointerDown,
}: Readonly<{
  tone: EventTone;
  lines: readonly EventLine[];
  inline: boolean;
  textWidth?: number;
  narrowLayout?: "pair" | "stack";
  label: string;
  style: CSSProperties;
  selected?: boolean;
  expanded?: boolean;
  // A booking's id, so the way back from the chart finds the block to reopen (T007).
  bookingId?: string;
  // The cleaning time at the end of a booking, in px from the block's top: marked
  // by a dashed line drawn behind the text, with no tint, so the text keeps its
  // contrast where the band crosses it (a short block centers its label).
  cleaning?: Readonly<{ top: number; height: number }> | null;
  onSelect?: (opener: HTMLElement) => void;
  onPointerDown?: PointerEventHandler<HTMLButtonElement>;
}>) {
  const shareRow = inline && lines.some((line) => line.part === "detail");
  const className = cn(
    "absolute z-10 overflow-hidden rounded-md px-1.5 text-left text-xs ring-1 ring-cal-surface",
    // A one-row block's line is capped at the box's own height, so a larger text size
    // (1rem grows, the box's px height does not) cannot spill the text out of it.
    inline ? "flex items-center gap-1.5 py-0 leading-[min(1rem,var(--event-line,1rem))]" : "flex flex-col py-0.5 leading-4",
    textWidth < NARROW_PX && "px-0.5",
    shareRow && "gap-1 px-0.5",
    textWidth < PAIR_PX && "px-px",
    inline && textWidth < NARROW_PX && lines[0]?.part === "marker" && "px-px gap-px",
    narrowLayout === "pair" && "grid grid-cols-2 content-start gap-x-0.5",
    narrowLayout === "stack" && "leading-[0.875rem]",
    TONE_CLASSES[tone],
    selected && "z-20 ring-2 ring-cal-primary ring-offset-2 ring-offset-cal-surface",
  );
  const boxStyle = eventBoxStyle(style, inline, tone);
  const band = cleaning && (
    <span
      aria-hidden="true"
      data-cleaning=""
      className="absolute inset-x-0 -z-1 border-t border-dashed border-current"
      style={{ top: cleaning.top, height: cleaning.height }}
    />
  );
  const body = lines.map((line) => {
    if (line.trailingTime) return (
      <span key={line.part} className="flex min-w-0 justify-between gap-1">
        <span className="truncate font-semibold">{line.text}</span>
        <span className="shrink-0">{line.trailingTime}</span>
      </span>
    );
    return (
      <span key={line.part} className={cn(
        "min-w-0", line.wrap ? "line-clamp-2 wrap-anywhere" : "truncate", line.strong && "font-semibold",
        line.clip && "text-clip",
        narrowLayout === "pair" && line.part === "marker" && "col-span-2",
        textWidth < 48 && line.part === "marker" && line.text === "Google" && "tracking-tighter",
        inline && line.part === "marker" && "max-w-full shrink-0",
        shareRow && (line.part === "title" || line.part === "detail") && "flex-1",
        // Keep short labels together and avoid drawing the cleaning boundary through the letters.
        (inline || cleaning) && "max-w-fit",
        cleaning && "bg-inherit",
      )}>
        {line.text}
      </span>
    );
  });
  if (!onSelect) {
    return (
      <div className={className} style={boxStyle} data-event-tone={tone} title={label}>
        <span className="sr-only">{label}</span>
        <span aria-hidden="true" className="contents">
          {body}
        </span>
        {band}
      </div>
    );
  }
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-current={selected || undefined}
      onClick={(event: MouseEvent<HTMLButtonElement>) => onSelect(event.currentTarget)}
      onPointerDown={onPointerDown}
      // Held on the button that closed it, Enter would open it again.
      onKeyDown={ignoreHeldEnter}
      className={cn(
        className,
        "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-cal-primary",
        onPointerDown && "cursor-grab select-none active:cursor-grabbing [-webkit-touch-callout:none]",
      )}
      style={boxStyle}
      data-event-tone={tone}
      data-calendar-booking={bookingId}
    >
      {body}
      {band}
      {/* Capped at the 16px sizes: the block is px, so at a larger text size a rem bar would cross a short block's text. */}
      {onPointerDown && (
        <span aria-hidden="true" data-calendar-resize-grip="" className="absolute inset-x-0 bottom-0 hidden h-[min(0.5rem,8px)] cursor-ns-resize place-items-center any-pointer-fine:grid">
          <span className="h-[min(0.125rem,2px)] w-[min(1rem,16px)] max-w-1/2 rounded-full bg-current" />
        </span>
      )}
    </button>
  );
}
