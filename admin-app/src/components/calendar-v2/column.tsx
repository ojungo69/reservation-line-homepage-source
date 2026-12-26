import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { GripHorizontal, MoveVertical, X } from "lucide-react";
import { canChangeReservationTime } from "@/hooks/use-calendar-reschedule";
import { displayServiceName } from "@/lib/service-pricing";
import { formatTime, statusLabel } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import type { CalendarMemo, ExternalBlock, Reservation } from "@/types/api";
import type { Layers } from "./body";
import type { CalendarColumn } from "./columns";
import { CalendarEvent, eventLines, useRootFontScale, type EventTone } from "./event";
import { CLEANING_MINUTES, DAY_MINUTES, MIN_EVENT_PX, SLOT_MINUTES, clipToDay, drawnSpan, layoutLanes, type Span } from "./geometry";
import { useCalendarScale } from "./density";
import { gridTime, spanLabel } from "./labels";
import type { CalendarDirectManipulation, Candidate } from "./use-direct-manipulation";

export type CalendarItem =
  | Readonly<{ kind: "reservation"; span: Span; reservation: Reservation }>
  | Readonly<{ kind: "block"; span: Span; block: ExternalBlock }>
  | Readonly<{ kind: "memo"; span: Span; memo: CalendarMemo }>;

export type ClosureBand = Readonly<{ id: string; span: Span; reason: string | null }>;

const HANDLE_PX = 44;

// A marker the block always shows, so its state is said in words, not only by its
// color (DESIGN.md §3): 承認待ち has its own fill, the others share the booking's.
const STATUS_MARKERS: Partial<Record<string, string>> = {
  pending_approval: "承認待ち",
  checked_in: "来店中",
  completed: "完了",
};

// Arrow keys walk the column's open slots: up and down to the next one, Home and
// End to the ends, left and right to the nearest time next door.
function moveSlotFocus(event: KeyboardEvent<HTMLButtonElement>) {
  const slot = event.currentTarget;
  const column = slot.closest<HTMLElement>("[data-calendar-column]");
  if (!column) return;
  const slotsOf = (scope: Element | undefined) => [...(scope?.querySelectorAll<HTMLElement>("[data-slot-minutes]") ?? [])];
  const own = slotsOf(column);
  const at = own.indexOf(slot);
  const minute = Number(slot.dataset.slotMinutes);
  const columns = [...(column.parentElement?.querySelectorAll<HTMLElement>("[data-calendar-column]") ?? [])];
  const nearest = (scope: Element | undefined) =>
    slotsOf(scope).reduce<HTMLElement | undefined>(
      (best, next) =>
        !best || Math.abs(Number(next.dataset.slotMinutes) - minute) < Math.abs(Number(best.dataset.slotMinutes) - minute) ? next : best,
      undefined,
    );
  const targets: Record<string, () => HTMLElement | undefined> = {
    ArrowUp: () => own[at - 1],
    ArrowDown: () => own[at + 1],
    Home: () => own[0],
    End: () => own.at(-1),
    ArrowLeft: () => nearest(columns[columns.indexOf(column) - 1]),
    ArrowRight: () => nearest(columns[columns.indexOf(column) + 1]),
  };
  const target = targets[event.key]?.();
  if (!target) return;
  event.preventDefault();
  target.focus();
}

function present(item: CalendarItem, dayLabel: string, dateKey: string) {
  if (item.kind === "reservation") {
    const { reservation } = item;
    // The stored end includes the cleaning: the label gives the treatment's end,
    // and the cleaning is drawn as its own band (DESIGN.md §5). An old booking
    // stored with 5 minutes in all has no treatment part (contracts/
    // reservation-interactions.md), so no floor here, unlike the edit dialog.
    const treatmentEnd = new Date(Math.max(Date.parse(reservation.startAt), Date.parse(reservation.endAt) - CLEANING_MINUTES * 60_000));
    const start = formatTime(reservation.startAt);
    const finish = formatTime(treatmentEnd.toISOString());
    const release = formatTime(reservation.endAt);
    const detail = displayServiceName(reservation.serviceName);
    const cleaning = treatmentEnd.getTime() < Date.parse(reservation.endAt)
      ? clipToDay(treatmentEnd.toISOString(), reservation.endAt, dateKey)
      : null;
    return {
      id: reservation.id,
      tone: (reservation.status === "pending_approval" ? "pending" : "confirmed") as EventTone,
      marker: STATUS_MARKERS[reservation.status] ?? null,
      title: reservation.customerDisplayName,
      start,
      range: `${start}–${finish}`,
      detail,
      cleaning,
      label: `${reservation.customerDisplayName}、${dayLabel}、${start}から${finish}（枠の解放 ${release}）、${detail}、${statusLabel(reservation.status)}`,
    };
  }
  // A block or a memo can run past midnight (a Google event), so it shows the part
  // drawn in this day's column, and the label says its real days and times.
  const start = gridTime(item.span.start);
  const end = gridTime(item.span.end);
  if (item.kind === "memo") {
    const { id, title, startAt, endAt } = item.memo;
    return {
      id,
      tone: "memo" as EventTone,
      marker: "メモ",
      title,
      start,
      range: `${start}–${end}`,
      detail: "",
      cleaning: null,
      label: `メモ、${title}、${spanLabel(startAt, endAt)}、枠は押さえていません`,
    };
  }
  const { block } = item;
  const when = spanLabel(block.startAt, block.endAt);
  const timing = {
    id: block.id,
    tone: "external" as EventTone,
    start,
    range: `${start}–${end}`,
    cleaning: null,
  };
  if (block.source === "minimo") {
    // Only the current label can identify the booking. The stored title is a placeholder.
    const fields = block.status === "active" ? block.minimoLabel : undefined;
    const name = fields?.name?.trim();
    const menu = fields?.menu?.trim();
    return {
      ...timing,
      marker: "ミニモ予約",
      title: name || menu || "",
      detail: name && menu ? menu : "",
      label: ["ミニモ予約", when, name, menu].filter(Boolean).join("、"),
    };
  }
  const title = block.titleSnapshot ?? "外部予定";
  const google = block.source === "google_calendar";
  return {
    ...timing,
    marker: google ? "Google" : "ブロック",
    title,
    detail: "",
    label: `${title}、${when}、${google ? "Googleカレンダー" : "ブロック"}`,
  };
}

function isItemShown(item: CalendarItem, layers: Layers): boolean {
  if (item.kind === "reservation") return layers.pending || item.reservation.status !== "pending_approval";
  return layers.google || (item.kind === "block" && item.block.source !== "google_calendar");
}

type Drawn = Span & Readonly<{ item: CalendarItem }>;

/**
 * layoutLanes, with memos kept to the right half. They hold no time, so the left half stays
 * with the bookings beside them, however many memos there are, and with the free slots.
 */
function placeItems(items: readonly Drawn[]) {
  const runs: Drawn[][] = [];
  let runEnd = Number.NEGATIVE_INFINITY;
  for (const entry of [...items].sort((a, b) => a.start - b.start)) {
    if (entry.start >= runEnd) runs.push([]);
    runs.at(-1)?.push(entry);
    runEnd = Math.max(runEnd, entry.end);
  }
  return runs.flatMap((run) => {
    const memos = run.filter(({ item }) => item.kind === "memo");
    if (memos.length === 0) return layoutLanes(run);
    const beside = layoutLanes(run.filter(({ item }) => item.kind !== "memo"));
    return [
      ...beside.map((entry) => ({ ...entry, lanes: entry.lanes * 2 })),
      ...layoutLanes(memos).map((entry) => ({ ...entry, lane: entry.lane + entry.lanes, lanes: entry.lanes * 2 })),
      // Tab goes by time.
    ].sort((a, b) => a.start - b.start);
  });
}

type ColumnProps = Readonly<{
  column: CalendarColumn;
  dayLabel: string;
  items: readonly CalendarItem[];
  layers?: Layers;
  // What 表示する予定 hides: still taken (spec.md, clarifications), so a plain band
  // at each one's own time keeps it from looking free and takes the presses there.
  hidden?: readonly Span[];
  closed: readonly Span[];
  closures: readonly ClosureBand[];
  // The slot that takes Tab until the user moves: the opening time, where work starts.
  entryMinute: number;
  // The slots offered as a way into the booking form (openSlotMinutes); none
  // while the day's data is incomplete, which must not read as free time (UX-21).
  slots: readonly number[];
  tint: boolean;
  nowMinute: number | null;
  showNowDot: boolean;
  widthPx: number | null;
  selectedId: string | null;
  detailId: string | null;
  direct?: CalendarDirectManipulation;
  candidate?: Candidate | null;
  directEnabled?: boolean;
  onDirectStart?: CalendarDirectManipulation["start"];
  onClearSelection?: () => void;
  // Each gets the element that was pressed, so focus can go back to it.
  onSlot: (column: CalendarColumn, minute: number, opener: HTMLElement) => void;
  onReservation: (id: string, opener: HTMLElement) => void;
  onBlock?: (block: ExternalBlock, opener: HTMLElement) => void;
  onMemo?: (memo: CalendarMemo, opener: HTMLElement) => void;
}>;

/** One day of one store on the shared time axis (UX-02, UX-03). */
export const CalendarColumnView = memo(function CalendarColumnView({
  column,
  dayLabel,
  items,
  layers,
  hidden,
  closed,
  closures,
  entryMinute,
  slots,
  tint,
  nowMinute,
  showNowDot,
  widthPx,
  selectedId,
  detailId,
  direct,
  candidate: propCandidate,
  directEnabled: propDirectEnabled,
  onDirectStart,
  onClearSelection,
  onSlot,
  onReservation,
  onBlock,
  onMemo,
}: ColumnProps) {
  const { pxPerMinute } = useCalendarScale();
  const dayPx = DAY_MINUTES * pxPerMinute;
  const scale = useRootFontScale();
  const minEventMinutes = MIN_EVENT_PX / pxPerMinute;
  // Roving tab stop: the slot last focused keeps Tab, so Shift+Tab leaves the grid
  // instead of jumping back to the opening time.
  const [tabMinute, setTabMinute] = useState<number | null>(null);
  const tabStop =
    tabMinute !== null && slots.includes(tabMinute) ? tabMinute : (slots.find((minute) => minute >= entryMinute) ?? slots[0]);
  const directStart = onDirectStart ?? direct?.start;
  const clearSelection = onClearSelection ?? direct?.clearSelection;
  const directActive = (propDirectEnabled ?? Boolean(direct)) && directStart !== undefined;
  const columnRef = useRef<HTMLDivElement>(null);
  // A settings refetch (a closure, new hours) can remove the slot that has focus;
  // the browser then drops focus to the page body, so move it to the closest slot.
  const focusedSlot = useRef<number | null>(null);
  useLayoutEffect(() => {
    const lost = focusedSlot.current;
    if (lost === null || slots.includes(lost) || (document.activeElement && document.activeElement !== document.body)) return;
    const nearest = slots.reduce<number | undefined>((best, next) => (best === undefined || Math.abs(next - lost) < Math.abs(best - lost) ? next : best), undefined);
    focusedSlot.current = null;
    const target =
      nearest === undefined
        ? document.querySelector<HTMLElement>("[data-calendar-period-heading]")
        : columnRef.current?.querySelector<HTMLElement>(`[data-slot-minutes="${nearest}"]`) ?? null;
    target?.focus();
  }, [slots]);
  const focusedHandle = useRef<string | null>(null);
  useLayoutEffect(() => {
    const lost = focusedHandle.current;
    if (lost === null || (directActive && selectedId === lost)) return;
    if (
      (document.activeElement && document.activeElement !== document.body) ||
      document.querySelector('[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])')
    ) {
      focusedHandle.current = null;
      return;
    }
    focusedHandle.current = null;
    const booking = [...(columnRef.current?.querySelectorAll<HTMLElement>("[data-calendar-booking]") ?? [])].find(
      (element) => element.dataset.calendarBooking === lost,
    );
    (booking ?? document.querySelector<HTMLElement>("[data-calendar-period-heading]"))?.focus();
  }, [directActive, selectedId]);
  const visibleItems = useMemo(
    () => (layers ? items.filter((item) => isItemShown(item, layers)) : items),
    [items, layers],
  );
  const hiddenSpans = useMemo(
    () => hidden ?? (layers ? items.filter((item) => item.kind !== "memo" && !isItemShown(item, layers)).map((item) => item.span) : []),
    [hidden, items, layers],
  );
  const placed = useMemo(
    () => placeItems(visibleItems.map((item) => ({ item, ...drawnSpan(item.span, minEventMinutes) }))),
    [visibleItems, minEventMinutes],
  );
  const candidate = propCandidate !== undefined ? propCandidate : (direct?.candidate?.column.key === column.key ? direct.candidate : null);
  return (
    <div ref={columnRef} data-calendar-column={column.key} className="relative min-w-0 flex-1 border-l border-cal-grid contrast-more:border-cal-outline" style={{ height: dayPx }}>
      {tint && <div aria-hidden="true" className="absolute inset-0 bg-cal-selected/20" />}
      {closed.map((range) => (
        <div
          key={`closed-${range.start}`}
          aria-hidden="true"
          data-closed-hours=""
          className="absolute inset-x-0 bg-cal-text/5 dark:bg-cal-outer"
          style={{ top: range.start * pxPerMinute, height: (range.end - range.start) * pxPerMinute }}
        />
      ))}
      {closures.map((closure) => (
        <div
          key={closure.id}
          data-closure=""
          className="absolute inset-x-0 overflow-hidden bg-cal-text/5 px-1 pt-1 text-xs text-cal-text-secondary dark:bg-cal-outer"
          style={{ top: closure.span.start * pxPerMinute, height: (closure.span.end - closure.span.start) * pxPerMinute }}
        >
          {/* The calendar opens at the opening time, so a closure that started before it is labelled there, not up at 0:00.
              With increased contrast the grid lines (z-1) are dark: lift the label over them on a surface patch. */}
          <span
            className="relative contrast-more:pointer-events-none contrast-more:z-2 contrast-more:rounded-sm contrast-more:bg-cal-surface"
            style={{ top: Math.max(0, Math.min(entryMinute, closure.span.end - minEventMinutes) - closure.span.start) * pxPerMinute }}
          >
            休業{closure.reason ? `（${closure.reason}）` : ""}
          </span>
        </div>
      ))}
      {slots.map((minute) => (
        <button
          key={minute}
          type="button"
          tabIndex={minute === tabStop ? 0 : -1}
          data-slot-minutes={minute}
          // The band below is not read out, so the slot says what it covers.
          aria-label={`${dayLabel} ${gridTime(minute)} ${column.storeName}に予約を追加${
            hiddenSpans.some((span) => minute < span.end && minute + SLOT_MINUTES > span.start) ? "（この時間には非表示の予定があります）" : ""
          }`}
          onClick={(event) => onSlot(column, minute, event.currentTarget)}
          onPointerDown={directActive ? (event) => directStart(event, { kind: "range", column }) : undefined}
          onFocus={() => {
            focusedSlot.current = minute;
            setTabMinute(minute);
          }}
          // A tick later: some browsers fire blur as a focused slot is removed, before the
          // layout effect above looks at it. A focus that moved on has set a newer minute,
          // and a slot focused again within the tick keeps its mark.
          onBlur={(event) => {
            const slot = event.currentTarget;
            setTimeout(() => {
              if (focusedSlot.current === minute && document.activeElement !== slot) focusedSlot.current = null;
            }, 0);
          }}
          onKeyDown={moveSlotFocus}
          // The slot stays under the bookings, so a focused one never takes their
          // clicks; only its ring is drawn above them, on a layer clicks pass through.
          // Two tones (a surface line inside the primary one), so the ring shows on a
          // dark confirmed booking of the same blue; the outline also stays under
          // forced colors, which drop the shadow-drawn ring.
          className="absolute inset-x-0 hover:bg-cal-text/5 focus-visible:outline-hidden focus-visible:after:pointer-events-none focus-visible:after:absolute focus-visible:after:inset-0 focus-visible:after:z-40 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-cal-primary focus-visible:after:outline-2 focus-visible:after:-outline-offset-4 focus-visible:after:outline-cal-surface"
          // In px like its position: a rem height grows with the browser's text
          // size and would reach into the next slot or a closed band.
          style={{ top: minute * pxPerMinute, height: SLOT_MINUTES * pxPerMinute }}
        />
      ))}
      {hiddenSpans.map((span, index) => {
        // Not stretched like a short booking: the slots' names go by the same time.
        const height = (span.end - span.start) * pxPerMinute;
        return (
          // This plain box takes the presses, at exactly that time; the look inside it
          // takes none, so its edge, padding and corners cannot move where presses go.
          // It also clips the look, which large text can make taller than a short time.
          <div
            key={`hidden-${index}-${span.start}`}
            aria-hidden="true"
            data-hidden-item=""
            className="absolute inset-x-0 z-10 overflow-hidden"
            style={{ top: span.start * pxPerMinute, height }}
          >
            {/* The fill is about 1.1:1 on the surface, so the edge is drawn in the outline
                color (3:1, as the pending booking's; DESIGN.md §3), dashed to stay apart from it. */}
            <div className="pointer-events-none h-full overflow-hidden rounded-md border border-dashed border-cal-outline bg-cal-text/5 px-1.5 pt-0.5 text-xs text-cal-text-secondary dark:bg-cal-outer">
              {height >= MIN_EVENT_PX && "非表示の予定"}
            </div>
          </div>
        );
      })}
      {placed.map(({ item, start, end, lane, lanes, span }) => {
        const top = start * pxPerMinute;
        const height = (end - start) * pxPerMinute;
        const shown = present(item, dayLabel, column.dateKey);
        const layout = eventLines({
          marker: shown.marker,
          heightPx: height,
          widthPx: widthPx === null ? null : (widthPx * span) / lanes - 4,
          title: shown.title,
          start: shown.start,
          range: shown.range,
          detail: shown.detail,
          tone: shown.tone,
          scale,
        });
        // At its true time: a short booking drawn taller keeps its band where the
        // cleaning is, with the extra height below it.
        const { cleaning } = shown;
        let onSelect: ((opener: HTMLElement) => void) | undefined;
        if (item.kind === "reservation") onSelect = (opener) => onReservation(item.reservation.id, opener);
        else if (item.kind === "memo") onSelect = onMemo && ((opener) => onMemo(item.memo, opener));
        else if (onBlock && item.block.source === "admin_block") onSelect = (opener) => onBlock(item.block, opener);
        const editable = item.kind === "reservation" && directActive && canChangeReservationTime(item.reservation.status);
        const selected = selectedId === shown.id;
        const stacked = widthPx !== null && widthPx < HANDLE_PX * 3 + 4;
        let onPointerDown: ((event: PointerEvent<HTMLButtonElement>) => void) | undefined;
        if (editable && directStart) {
          onPointerDown = (event) => {
            let kind: "select" | "resize" | "move" = "move";
            if (event.pointerType === "touch") {
              kind = "select";
            } else if (event.target instanceof Element && event.target.closest("[data-calendar-resize-grip]")) {
              kind = "resize";
            }
            directStart(event, { kind, column, reservation: item.reservation });
          };
        }
        return (
          <Fragment key={`${item.kind}-${shown.id}`}>
            <CalendarEvent
              tone={shown.tone}
              {...layout}
              label={shown.label}
              selected={selected}
              expanded={detailId === shown.id}
              bookingId={item.kind === "reservation" ? shown.id : undefined}
              onSelect={onSelect}
              onPointerDown={onPointerDown}
              cleaning={cleaning ? { top: (cleaning.start - start) * pxPerMinute, height: (cleaning.end - cleaning.start) * pxPerMinute } : null}
              style={{
                top,
                height,
                left: `calc(${(lane / lanes) * 100}% + 2px)`,
                width: `calc(${(span / lanes) * 100}% - 4px)`,
              }}
            />
            {editable && selected && (
              <fieldset
                aria-label="選択した予約の操作"
                data-calendar-selection=""
                onFocusCapture={() => { focusedHandle.current = shown.id; }}
                onBlurCapture={() => {
                  const id = shown.id;
                  setTimeout(() => {
                    if (focusedHandle.current === id && !document.activeElement?.closest("[data-calendar-selection]")) {
                      focusedHandle.current = null;
                    }
                  }, 0);
                }}
                className={cn("absolute right-0.5 z-30 flex w-max min-w-0 divide-cal-grid rounded-lg border border-cal-outline bg-cal-surface shadow-sm",
                  stacked ? "flex-col divide-y" : "divide-x")}
                style={{ top: Math.min(top + height + 2, dayPx - HANDLE_PX * (stacked ? 3 : 1) - 2) }}
              >
                {([
                  { kind: "move", label: "予約を移動", Icon: MoveVertical },
                  { kind: "resize", label: "施術終了時刻を変更", Icon: GripHorizontal },
                ] as const).map(({ kind, label, Icon }) => (
                  <button
                    key={kind}
                    type="button"
                    aria-label={label}
                    aria-haspopup="dialog"
                    title={label}
                    data-calendar-handle={kind}
                    className={cn("grid size-[44px] shrink-0 touch-none select-none place-items-center rounded text-cal-primary hover:bg-cal-selected focus-visible:z-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-cal-primary",
                      kind === "move" ? "cursor-grab active:cursor-grabbing" : "cursor-ns-resize")}
                    onPointerDown={directStart ? (event) => directStart(event, { kind, column, reservation: item.reservation }) : undefined}
                    onClick={(event) => {
                      const booking = event.currentTarget.parentElement?.previousElementSibling;
                      if (booking instanceof HTMLElement) onReservation(shown.id, booking);
                    }}
                  >
                    <Icon className="pointer-events-none size-5" aria-hidden="true" />
                  </button>
                ))}
                <button
                  type="button"
                  aria-label="予約の選択を解除"
                  title="予約の選択を解除"
                  className="grid size-[44px] shrink-0 place-items-center rounded hover:bg-cal-text/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-cal-primary"
                  onClick={(event) => {
                    const booking = event.currentTarget.parentElement?.previousElementSibling;
                    if (booking instanceof HTMLElement) booking.focus();
                    clearSelection?.();
                  }}
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </fieldset>
            )}
          </Fragment>
        );
      })}
      {candidate && (
        <div
          aria-hidden="true"
          data-calendar-candidate=""
          className="pointer-events-none absolute inset-x-0.5 z-30 min-h-1 overflow-hidden rounded-md border-2 border-dashed border-cal-primary bg-cal-selected/55"
          style={{ top: candidate.span.start * pxPerMinute, height: (Math.min(DAY_MINUTES, candidate.span.end) - candidate.span.start) * pxPerMinute }}
        >
          {candidate.treatmentEnd !== undefined && (
            <div className="absolute inset-x-0 border-t border-dashed border-cal-primary bg-cal-surface/65"
              style={{ top: (candidate.treatmentEnd - candidate.span.start) * pxPerMinute, height: CLEANING_MINUTES * pxPerMinute }} />
          )}
        </div>
      )}
      {nowMinute !== null && (
        // A surface halo keeps the line 3:1 apart from whatever it crosses: in dark
        // mode it is about as light as a confirmed booking (tasks.md T005).
        <div
          aria-hidden="true"
          data-now-line=""
          className="pointer-events-none absolute inset-x-0 z-30 h-1 -translate-y-1/2 border-y border-cal-surface bg-cal-alert"
          style={{ top: nowMinute * pxPerMinute }}
        >
          {showNowDot && (
            <div className="absolute -left-1.5 top-1/2 size-3 -translate-y-1/2 rounded-full bg-cal-alert ring-1 ring-cal-surface" />
          )}
        </div>
      )}
    </div>
  );
});
