import { useRef } from "react";
import { renderMinimoAgenda } from "@/components/schedule/minimo-agenda";
import { ReservationListCard } from "@/components/schedule/reservation-list-card";
import { isScheduleVisibleReservationStatus, jstWeekday, parseHHMM } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import type { CalendarMemo, ExternalBlock, SettingsResponse } from "@/types/api";
import { CalendarColumnView, type CalendarItem, type ClosureBand } from "./column";
import { activeResourceIds, type CalendarColumn } from "./columns";
import { clipToDay, closedRanges, openSlotMinutes, SLOT_MINUTES, spansOverlap, type Span } from "./geometry";
import { dayLabel, dayOfMonth, gridTime, spanLabel, weekdayOf } from "./labels";
import type { DayData } from "./use-calendar-days";
import type { CalendarDirectManipulation } from "./use-direct-manipulation";

export type CalendarSettings = Extract<SettingsResponse, { ok: true }>["settings"];

// The settings list keeps each store's 200 closures that start last, with no
// sign that it cut older ones (src/admin/operations.ts). A cut one can be long
// enough to reach any shown day, so a store at the cap draws no slots at all.
const CLOSURE_ROW_CAP = 200;

function reservationsComplete(day: DayData | undefined): boolean {
  return day !== undefined && !day.loading && day.failed.length === 0 && !day.capped;
}

function columnItems(column: CalendarColumn, day: DayData | undefined): CalendarItem[] {
  const items: CalendarItem[] = [];
  // The day list holds bookings that start that day, which is all of them: every
  // write path keeps a booking's start and end on one day (ensureBusinessTime in
  // src/reservations/business-hours.ts, and the Google import's own check).
  for (const reservation of day?.reservations ?? []) {
    if (reservation.storeId !== column.storeId || !isScheduleVisibleReservationStatus(reservation.status)) continue;
    const span = clipToDay(reservation.startAt, reservation.endAt, column.dateKey);
    if (span) items.push({ kind: "reservation", span, reservation });
  }
  // Blocks are listed by overlap with the day, so a block across midnight is in both days' lists already.
  for (const block of day?.blocks ?? []) {
    if (block.storeId !== column.storeId) continue;
    const span = clipToDay(block.startAt, block.endAt, column.dateKey);
    if (span) items.push({ kind: "block", span, block });
  }
  for (const memo of day?.memos ?? []) {
    if (memo.storeId !== column.storeId) continue;
    const span = clipToDay(memo.startAt, memo.endAt, column.dateKey);
    if (span) items.push({ kind: "memo", span, memo });
  }
  return items;
}

/** Overlapping closures share one band that lists their reasons: drawn apart, the labels print over each other. */
function closureBands(column: CalendarColumn, settings: CalendarSettings | null): ClosureBand[] {
  if (!settings) return [];
  const bands = settings.closures.flatMap((closure) => {
    if (closure.storeId !== column.storeId) return [];
    const span = clipToDay(closure.startsAt, closure.endsAt, column.dateKey);
    return span ? [{ id: closure.id, span, reason: closure.reason }] : [];
  });
  const groups: ClosureBand[][] = [];
  for (const band of bands.sort((a, b) => a.span.start - b.span.start)) {
    const group = groups.at(-1);
    if (group?.some((other) => spansOverlap(other.span, band.span))) group.push(band);
    else groups.push([band]);
  }
  return groups.map((group) => ({
    id: group[0].id,
    span: { start: group[0].span.start, end: Math.max(...group.map((band) => band.span.end)) },
    reason: [...new Set(group.flatMap((band) => band.reason || []))].join("・") || null,
  }));
}

/**
 * What 表示する予定 in the sidebar shows (DESIGN.md §5): pending bookings and the
 * blocks from Google Calendar. Every other block (the store's own, a system one)
 * always shows. The slots offered never change with it (INT-06-02): they come from
 * opening hours and closures only, and the booking form checks the time against the
 * server's free slots. A slot under a hidden item only says so in its name.
 */
export type Layers = Readonly<{ pending: boolean; google: boolean }>;
export const ALL_LAYERS: Layers = { pending: true, google: true };

// Where a column starts when its store has no opening that day (the current
// calendar's fallback).
export const FALLBACK_OPENING_MINUTE = 9 * 60;

/** The store's earliest opening that weekday; null when it does not open then. */
export function openingOf(settings: CalendarSettings | null, column: CalendarColumn): number | null {
  const weekday = jstWeekday(column.date);
  const opens = (settings?.businessHours ?? [])
    .filter((row) => row.active && row.storeId === column.storeId && row.weekday === weekday)
    .map((row) => parseHHMM(row.opensAt));
  return opens.length > 0 ? Math.min(...opens) : null;
}

export type ColumnState = Readonly<{
  column: CalendarColumn;
  items: CalendarItem[];
  closed: Span[];
  closures: ClosureBand[];
  // The slot that takes Tab first: the opening time, where work starts.
  entryMinute: number;
  // None while the day's data is incomplete (UX-21: it must not read as free
  // time) or the store has no active resource to book.
  slots: number[];
  reservationsReady: boolean;
  rangeResources: readonly string[];
  noResource: boolean;
  // No opening hours saved at all: the settings call the store 未設定・予約受付不可.
  noHours: boolean;
  closuresUnknown: boolean;
}>;

/** Everything one column needs, from the day's lists and the store settings. */
export function columnState(
  column: CalendarColumn,
  dayByKey: ReadonlyMap<string, DayData>,
  settings: CalendarSettings | null,
  settingsUsable: boolean,
): ColumnState {
  const day = dayByKey.get(column.dateKey);
  const items = columnItems(column, day);
  const closures = closureBands(column, settings);
  const closed = settings ? closedRanges(settings.businessHours, column.storeId, jstWeekday(column.date)) : [];
  const activeResources = settings ? activeResourceIds(column.storeId, settings.resources) : [];
  const noResource = settings !== null && activeResources.length === 0;
  // Any row, open or closed, counts as set, as in the settings (src/admin/settings-business-hours.ts).
  const noHours = settings !== null && !settings.businessHours.some((row) => row.storeId === column.storeId);
  const closuresUnknown =
    settings !== null && settings.closures.filter((closure) => closure.storeId === column.storeId).length >= CLOSURE_ROW_CAP;
  const reservationsReady = reservationsComplete(day);
  const offers = settingsUsable && reservationsReady && !closuresUnknown && !noResource && !noHours;
  return {
    column,
    items,
    closed,
    closures,
    entryMinute: Math.floor((openingOf(settings, column) ?? FALLBACK_OPENING_MINUTE) / SLOT_MINUTES) * SLOT_MINUTES,
    slots: offers ? openSlotMinutes([...closed, ...closures.map((band) => band.span)]) : [],
    reservationsReady,
    rangeResources: offers ? activeResources : [],
    noResource,
    noHours,
    closuresUnknown,
  };
}

function dayStatus(day: DayData | undefined): string {
  if (!day || day.loading) return "読み込み中";
  if (day.failed.length > 0) return "読み込み失敗";
  return day.capped ? "上限到達" : "";
}

export function isRangeBookable(state: ColumnState, span: Span): boolean {
  return state.rangeResources.length > 0 &&
    ![...state.closed, ...state.closures.map((closure) => closure.span)].some((band) => spansOverlap(span, band)) &&
    state.rangeResources.some((id) => state.items.every((item) => item.kind === "memo" ||
      id !== (item.kind === "block" ? item.block.resourceId : item.reservation.resourceId) || !spansOverlap(item.span, span)));
}

/** The columns of the grid, each with its bookings, closed times and slots. */
export function CalendarColumns({
  states,
  week,
  nowDotInGutter,
  todayKey,
  nowMinute,
  columnPx,
  selectedId,
  detailId,
  direct,
  layers,
  onSlot,
  onReservation,
  onBlock,
  onMemo,
}: Readonly<{
  states: readonly ColumnState[];
  week: boolean;
  nowDotInGutter: boolean;
  todayKey: string;
  nowMinute: number;
  columnPx: number | null;
  selectedId: string | null;
  detailId: string | null;
  direct?: CalendarDirectManipulation;
  layers: Layers;
  onSlot: (column: CalendarColumn, minute: number, opener: HTMLElement) => void;
  onReservation: (id: string, opener: HTMLElement) => void;
  onBlock?: (block: ExternalBlock, opener: HTMLElement) => void;
  onMemo: (memo: CalendarMemo, opener: HTMLElement) => void;
}>) {
  const firstToday = states.find((state) => state.column.dateKey === todayKey)?.column.key;
  return states.map((state) => {
    const { column } = state;
    const today = column.dateKey === todayKey;
    return (
      <CalendarColumnView
        key={column.key}
        column={column}
        dayLabel={dayLabel(column.date)}
        items={state.items}
        layers={layers}
        closed={state.closed}
        closures={state.closures}
        entryMinute={state.entryMinute}
        slots={state.slots}
        tint={week && today}
        nowMinute={today ? nowMinute : null}
        showNowDot={!nowDotInGutter && column.key === firstToday}
        widthPx={columnPx}
        selectedId={state.reservationsReady ? selectedId : null}
        detailId={detailId}
        candidate={state.reservationsReady && direct?.candidate?.column.key === column.key ? direct.candidate : null}
        directEnabled={Boolean(direct && state.reservationsReady)}
        onDirectStart={direct?.start}
        onClearSelection={direct?.clearSelection}
        onSlot={onSlot}
        onReservation={onReservation}
        onBlock={onBlock}
        onMemo={onMemo}
      />
    );
  });
}

/**
 * The bar's day header: in the week a button per day that opens that day; in a
 * day, the store's day or, for all stores, the store names. A day that is not
 * fully loaded says so under its date.
 */
export function DayHeaderCells({
  columns,
  dayByKey,
  week,
  allStores,
  todayKey,
  onOpenDay,
}: Readonly<{
  columns: readonly CalendarColumn[];
  dayByKey: ReadonlyMap<string, DayData>;
  week: boolean;
  allStores: boolean;
  todayKey: string;
  onOpenDay: (date: Date) => void;
}>) {
  return columns.map((column) => {
    const status = dayStatus(dayByKey.get(column.dateKey));
    if (!week) {
      return (
        <div key={column.key} className="flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center px-1 py-1 text-sm">
          <span className="max-w-full truncate font-medium">
            {allStores ? column.storeName : `${weekdayOf(column.date)} ${dayOfMonth(column.date)}`}
          </span>
          {status && <span className="text-xs">{status}</span>}
        </div>
      );
    }
    const today = column.dateKey === todayKey;
    const statusSuffix = status ? `（${status}）` : "";
    return (
      <button
        key={column.key}
        type="button"
        onClick={() => onOpenDay(column.date)}
        aria-label={`${dayLabel(column.date)}の日表示を開く${statusSuffix}`}
        aria-current={today ? "date" : undefined}
        className="flex min-h-11 min-w-0 flex-1 flex-col items-center py-1 hover:bg-cal-text/8 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cal-primary"
      >
        <span className="text-xs">{weekdayOf(column.date)}</span>
        <span className={cn("grid size-9 place-items-center rounded-full text-lg", today && "bg-cal-primary text-cal-on-primary")}>
          {dayOfMonth(column.date)}
        </span>
        {status && <span className="text-xs">{status}</span>}
      </button>
    );
  });
}

/** After the bookings, as the Minimo rows: a late block response must not shift a restored booking. */
function DayMemos({ day, storeId, stores }: Readonly<{ day: DayData; storeId: string | null; stores: StoreNames }>) {
  const rows = day.memos
    .filter((memo) => !storeId || memo.storeId === storeId)
    .flatMap((memo) => {
      const span = clipToDay(memo.startAt, memo.endAt, day.dateKey);
      return span ? [{ memo, span }] : [];
    })
    .sort((a, b) => a.span.start - b.span.start);
  if (rows.length === 0) return null;
  return (
    <>
      <h2 className="mt-4 border-t border-cal-grid pt-3 text-sm font-semibold text-cal-text-secondary">メモ（{rows.length}件）</h2>
      <p className="mt-1 text-xs text-cal-text-secondary">予約などと重なっていた Google カレンダーの予定です。枠は押さえていません。変えるときは、Google カレンダーで直してください。</p>
      <ul aria-label="メモ" className="mt-3 space-y-2">
        {rows.map(({ memo, span }) => (
          <li key={memo.id} className="min-w-0 rounded-[24px] border border-cal-grid p-4 text-sm wrap-anywhere">
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1 font-medium">
              <span aria-hidden="true" className="tabular-nums">{gridTime(span.start)}–{gridTime(span.end)}</span>
              <span className="sr-only">{spanLabel(memo.startAt, memo.endAt)}</span>
              <span className="rounded-md border border-cal-outline px-2 py-0.5">メモ</span>
            </p>
            <p className="mt-1 font-semibold">{memo.title}</p>
            <p className="mt-1 text-xs text-cal-text-secondary">{stores.find((store) => store.id === memo.storeId)?.name}</p>
          </li>
        ))}
      </ul>
    </>
  );
}

type StoreNames = readonly Readonly<{ id: string; name: string }>[];

/** The phone's first view: the day's bookings in time order, as on the current calendar. */
export function DayList({
  day,
  storeId,
  stores,
  layers,
  onDetails,
}: Readonly<{
  day: DayData | undefined;
  storeId: string | null;
  stores: StoreNames;
  layers: Layers;
  onDetails: (id: string, opener: HTMLElement) => void;
}>) {
  // The shared card does not pass on which button was pressed, and Safari does not
  // focus buttons on click, so the press is caught on its way down.
  const pressed = useRef<HTMLElement | null>(null);
  const all = [...(day?.reservations ?? [])]
    .filter((reservation) => isScheduleVisibleReservationStatus(reservation.status) && (!storeId || reservation.storeId === storeId))
    .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  const rows = layers.pending ? all : all.filter((reservation) => reservation.status !== "pending_approval");
  const hidden = all.length - rows.length;
  const minimo = day && renderMinimoAgenda(day.blocks, day.dateKey, storeId, "calendar-v2");
  const loading = !day || day.reservationsStatus === "pending" || (day.loading && !all.length);
  const empty = day?.reservationsStatus === "ready" && !day.loading && !all.length && !minimo;
  return (
    <section aria-label="選択日の予約" className="px-4 py-3">
      {/* Always there, so a screen reader hears the day's state after 前/次. */}
      <output className={cn("block text-sm", (loading || empty || hidden > 0) && "mb-2")}>
        {loading && "予定を読み込み中…"}
        {empty && (
          <span className="block rounded-md border border-cal-grid p-6 text-center">
            {day.failed.length || day.capped ? "通常の予約はありません" : "この日の予約はありません"}
          </span>
        )}
        {hidden > 0 && `承認待ちの予約${hidden}件を「表示する予定」で隠しています。`}
      </output>
      {rows.length > 0 && (
        <ul className="space-y-2">
          {rows.map((reservation) => (
            <li
              key={reservation.id}
              data-calendar-booking={reservation.id}
              onClickCapture={(event) => {
                pressed.current = event.target instanceof Element ? event.target.closest("button") : null;
              }}
            >
              <ReservationListCard look="calendar-v2" reservation={reservation} onDetails={(id) => onDetails(id, pressed.current ?? document.body)} />
            </li>
          ))}
        </ul>
      )}
      {minimo}
      {day && layers.google && <DayMemos day={day} storeId={storeId} stores={stores} />}
    </section>
  );
}
