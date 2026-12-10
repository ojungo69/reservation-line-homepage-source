import type { MonthCounts } from "@/hooks/use-month-counts";
import { WEEKDAYS, formatJstDate } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import { PRESSABLE } from "@/components/shell-v2/pressable";
import type { Layers } from "./body";
import { dayLabel, dayOfMonth } from "./labels";
import { cellName, monthCell, monthGrid, monthHeading, monthKeyOf } from "./month";

// Monday first, as the grid runs (DESIGN.md §5).
const WEEKDAY_NAMES = [...WEEKDAYS.slice(1), WEEKDAYS[0]];

/** The weekday names over the month grid, under the bar's tools. */
export function MonthWeekdays() {
  return (
    <div aria-hidden="true" className="grid grid-cols-7 pb-1 text-center text-xs">
      {WEEKDAY_NAMES.map((name) => <span key={name}>{name}</span>)}
    </div>
  );
}

/**
 * The month: 42 day boxes, each a button that opens that day (T014, UX-07). A box shows the
 * day's reservations and its pending approvals as text, and says in words when it has not been
 * read, could not be read, or may be out of date: an unread day is never shown as no bookings.
 * Bookings only: external blocks are not counted. Nothing here creates or moves a booking.
 */
export function MonthView({
  month,
  counts,
  layers,
  todayKey,
  selectedKey,
  onOpenDay,
}: Readonly<{
  month: Date;
  counts: MonthCounts;
  layers: Layers;
  todayKey: string;
  selectedKey: string;
  onOpenDay: (day: Date) => void;
}>) {
  const thisMonth = monthKeyOf(month);
  return (
    <div role="group" aria-label={`${monthHeading(month)}の予約件数`} className="grid grid-cols-7 border-t border-cal-grid contrast-more:border-cal-outline">
      {monthGrid(month).map((day) => {
        const key = formatJstDate(day);
        const cell = monthCell(counts.byDate.get(key), counts, layers.pending);
        const inMonth = monthKeyOf(day) === thisMonth;
        return (
          <button
            key={key}
            type="button"
            data-month-day={key}
            data-stale={cell.stale ? "" : undefined}
            aria-label={cellName(dayLabel(day), cell, key === selectedKey)}
            aria-current={key === todayKey ? "date" : undefined}
            onClick={() => onOpenDay(day)}
            className={cn(
              "flex min-h-20 min-w-0 flex-col items-center gap-0.5 border-b border-r border-cal-grid contrast-more:border-cal-outline px-0.5 py-1 text-xs hover:bg-cal-text/8",
              inMonth ? "text-cal-text" : "text-cal-text-secondary",
              key === selectedKey && "bg-cal-detail",
              PRESSABLE,
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "grid size-7 place-items-center rounded-full text-sm",
                key === todayKey && "bg-cal-selected font-medium text-cal-on-selected",
              )}
            >
              {dayOfMonth(day)}
            </span>
            <MonthCellText cell={cell} />
          </button>
        );
      })}
    </div>
  );
}

function MonthCellText({ cell }: Readonly<{ cell: ReturnType<typeof monthCell> }>) {
  const body = "block max-w-full text-center leading-tight wrap-anywhere";
  if (cell.state === "loading") return <span aria-hidden="true" className={cn(body, "text-cal-text-secondary")}>…</span>;
  if (cell.state === "failed") return <span aria-hidden="true" className={cn(body, "text-cal-alert")}>取得不可</span>;
  return (
    <span aria-hidden="true" className={cn("flex flex-col items-center gap-0.5", cell.stale && "italic underline decoration-dotted")}>
      {cell.visible > 0 && <span className={body}>{cell.visible}件</span>}
      {cell.pending > 0 && <span className={cn(body, "rounded-full bg-cal-pending px-1.5 text-cal-on-pending")}>承認待ち{cell.pending}</span>}
      {cell.hiddenPending > 0 && <span className={cn(body, "text-cal-text-secondary")}>承認待ち{cell.hiddenPending}非表示</span>}
      {cell.visible === 0 && cell.hiddenPending === 0 && <span className={cn(body, "text-cal-text-secondary")}>予約なし</span>}
    </span>
  );
}
