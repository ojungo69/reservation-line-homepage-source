import { useSyncExternalStore, type CSSProperties, type MouseEvent, type PointerEventHandler } from "react";
import { cn } from "@/lib/utils";

export type EventTone = "confirmed" | "pending" | "external";

// wrap: a narrow block lets the name run onto a second line rather than cut it
// to one character.
export type EventLine = Readonly<{ part: "marker" | "title" | "time" | "detail"; text: string; strong?: boolean; wrap?: boolean }>;

// Below these heights a block has room for one row, then for a marker and a name
// on one line (the approved prototype's steps).
const ONE_ROW_PX = 34;
const TIGHT_PX = 52;
// A line (leading-4), a block's padding (py-0.5) and, on a 承認待ち block only
// (TONE_CLASSES), its border: the menu line shows only where it fits below the
// others. The line and the padding are rem and grow with the text size; the 1px
// border, top and bottom (2px), does not.
const LINE_PX = 16;
const PAD_PX = 4;
const BORDER_PX = 2;
// Under this usable width a block keeps only the name, or only its marker.
const NARROW_PX = 72;
// A one-row block shows its start time (or a marked block its name) only from
// this width: below it, both would be cut to a character.
const INLINE_TIME_PX = 100;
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

// One row: the marker and, when wide enough, the name; else the start time and
// the name.
function oneRowLines(marker: string | null, title: string, start: string, roomy: boolean): EventLine[] {
  if (marker) return [{ part: "marker", text: marker, strong: true }, ...(roomy ? [{ part: "title" as const, text: title }] : [])];
  return [...(roomy ? [{ part: "time" as const, text: start }] : []), { part: "title", text: title, strong: true }];
}

/**
 * What a block can show at its drawn size. The marker (承認待ち, or the source of
 * an external event) is never dropped: the fill alone must not be what tells
 * those blocks apart from a booking (DESIGN.md §3). The time and the name go
 * first.
 */
export function eventLines({
  marker,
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
}>): { inline: boolean; lines: EventLine[] } {
  const narrow = widthPx !== null && widthPx < NARROW_PX * scale;
  if (heightPx < ONE_ROW_PX * scale) {
    return { inline: true, lines: oneRowLines(marker, title, start, widthPx === null || widthPx >= INLINE_TIME_PX * scale) };
  }
  let head: EventLine[] = [{ part: "title", text: title, strong: true, wrap: narrow }];
  if (marker) {
    head = heightPx < TIGHT_PX * scale
      ? [{ part: "title", text: `${marker}・${title}`, strong: true }]
      : [{ part: "marker", text: marker, wrap: narrow }, ...head];
  }
  const time: EventLine[] = marker && narrow ? [] : [{ part: "time", text: narrow ? start : range }];
  const fitsMore = heightPx >= ((head.length + time.length + 1) * LINE_PX + PAD_PX) * scale + (tone === "pending" ? BORDER_PX : 0);
  const more: EventLine[] = fitsMore && !narrow && detail ? [{ part: "detail", text: detail }] : [];
  return { inline: false, lines: [...head, ...time, ...more] };
}

const TONE_CLASSES: Record<EventTone, string> = {
  confirmed: "bg-cal-confirmed text-cal-on-confirmed",
  // The fill alone is about 1.1:1 on the light work surface, so the block's edge
  // is drawn in the outline color, which keeps 3:1 on every surface under it
  // (test/admin-calendar-tokens.test.ts).
  pending: "border border-cal-outline bg-cal-pending text-cal-on-pending",
  external: "bg-cal-external text-cal-on-external",
};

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
  const className = cn(
    "absolute z-10 overflow-hidden rounded-md px-1.5 text-left text-xs ring-1 ring-cal-surface",
    // A one-row block's line is capped at the box's own height, so a larger text size
    // (1rem grows, the box's px height does not) cannot spill the text out of it.
    inline ? "flex items-center gap-1.5 py-0 leading-[min(1rem,var(--event-line,1rem))]" : "flex flex-col py-0.5 leading-4",
    TONE_CLASSES[tone],
    selected && "z-20 ring-2 ring-cal-primary ring-offset-2 ring-offset-cal-surface",
  );
  // The font follows the line (12:16 as in the default look), so glyphs fit the short box too.
  const boxStyle =
    inline && typeof style.height === "number"
      ? ({
          ...style,
          "--event-line": `${style.height - (tone === "pending" ? BORDER_PX : 0)}px`,
          fontSize: "min(0.75rem, calc(var(--event-line) * 0.75))",
        } as CSSProperties)
      : style;
  const band = cleaning && (
    <span
      aria-hidden="true"
      data-cleaning=""
      className="absolute inset-x-0 -z-1 border-t border-dashed border-current"
      style={{ top: cleaning.top, height: cleaning.height }}
    />
  );
  const body = lines.map((line) => (
    <span key={line.part} className={cn("min-w-0", line.wrap ? "line-clamp-2 wrap-anywhere" : "truncate", line.strong && "font-semibold")}>
      {line.text}
    </span>
  ));
  if (!onSelect) {
    return (
      <div className={className} style={boxStyle} data-event-tone={tone}>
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
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-current={selected || undefined}
      onClick={(event: MouseEvent<HTMLButtonElement>) => onSelect(event.currentTarget)}
      onPointerDown={onPointerDown}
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
