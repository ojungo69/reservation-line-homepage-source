import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import { Plus } from "lucide-react";
import {
  CalendarColumns,
  DayHeaderCells,
  DayList,
  FALLBACK_OPENING_MINUTE,
  columnState,
  isRangeBookable,
  openingOf,
} from "@/components/calendar-v2/body";
import { ChangeSummary } from "@/components/calendar-v2/change-summary";
import { STORE_COLUMN_MIN_WIDTH_PX, activeResourceIds, buildColumns, effectiveView, visibleStoreId, type CalendarColumn, type CalendarView } from "@/components/calendar-v2/columns";
import { mondayWeek, type Span } from "@/components/calendar-v2/geometry";
import { CalendarGrid } from "@/components/calendar-v2/grid";
import { dayLabel, gridTime, shortDayLabel, spanLabel, weekHeading } from "@/components/calendar-v2/labels";
import { CalendarNotices } from "@/components/calendar-v2/notices";
import { monthHeading, monthKeyOf, monthRange, stepMonth } from "@/components/calendar-v2/month";
import { MonthView, MonthWeekdays } from "@/components/calendar-v2/month-view";
import { PeriodStrip } from "@/components/calendar-v2/period-strip";
import { ReservationSearchSheet } from "@/components/calendar-v2/search-sheet";
import { calendarReturnScope, calendarReturnState, hasCalendarReturnState, readCalendarReturnContext } from "@/components/calendar-v2/return-context";
import { CalendarDensity, CalendarLayers, CalendarLetterKeys, CreateReservationButton } from "@/components/calendar-v2/sidebar-parts";
import { CalendarTopBar, DayHeader, DayHeaderRow } from "@/components/calendar-v2/top-bar";
import { useCalendarDate, useCalendarDays } from "@/components/calendar-v2/use-calendar-days";
import { SHOWN_PERIOD, useCalendarLayout } from "@/components/calendar-v2/use-calendar-layout";
import { stableAnchor } from "@/components/calendar-v2/stable-anchor";
import { CalendarScaleProvider, scaleOf, useCalendarDensity, type Density } from "@/components/calendar-v2/density";
import { useCalendarLayers } from "@/components/calendar-v2/use-calendar-layers";
import { useCalendarView } from "@/components/calendar-v2/use-calendar-view";
import { useDirectManipulation } from "@/components/calendar-v2/use-direct-manipulation";
import { useLetterKeys } from "@/components/calendar-v2/use-letter-keys";
import { usePeriodSwipe } from "@/components/calendar-v2/use-period-swipe";
import { useReturnFocus } from "@/components/calendar-v2/use-return-focus";
import { PendingApprovalsCard } from "@/components/schedule/pending-approvals-card";
import { CalendarRescheduleFeedback, ReservationDetailPanel } from "@/components/schedule/reservation-detail-panel";
import { LazyPanelBoundary, PanelSheetShell } from "@/components/error-boundary";
import { PRESSABLE } from "@/components/shell-v2/pressable";
import { useShellV2 } from "@/components/shell-v2/shell-context";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { PendingConfirmDialog } from "@/components/ui/pending-confirm-dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useAuth } from "@/hooks/use-auth";
import { usePageReservationMenuChange } from "@/providers/reservation-menu-change-provider";
import { undoUnavailableReason, useCalendarReschedule } from "@/hooks/use-calendar-reschedule";
import { ignoreHeldEnter } from "@/hooks/use-confirmed-submit";
import { useExternalBlockCancel } from "@/hooks/use-external-blocks";
import { useMonthCounts } from "@/hooks/use-month-counts";
import { DOCKED_QUERY, NARROW_QUERY, useMediaQuery } from "@/hooks/use-media-query";
import { usePendingReservations } from "@/hooks/use-reservations";
import { useSettings } from "@/hooks/use-settings";
import { useStores } from "@/hooks/use-stores";
import {
  markDirectUnavailable,
  markRescheduleContractUnsupported,
  markRescheduleUnavailable,
  useCalendarSwitchState,
} from "@/lib/calendar-switch-state";
import { addDays, formatFullJstDate, formatJstDate, toJstDate } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import { loginScope } from "@/providers/auth-context";
import type { CalendarMemo, ExternalBlock, ReservationSearchItem } from "@/types/api";

const ReservationCreatePanel = lazy(() =>
  import("@/components/schedule/reservation-create-panel").then((module) => ({ default: module.ReservationCreatePanel })),
);

// The pending list's row limit (listPendingReservations in src/admin/reservations.ts).
const PENDING_ROW_CAP = 200;

/** The bar's heading, the period read out when it changes (with its year), and the step of 前/次 for the view. */
function barText(view: CalendarView, narrow: boolean, date: Date, dayDates: readonly Date[]) {
  // A month steps by calendar months (stepMonth), not by a number of days.
  if (view === "month") return { heading: monthHeading(date), spoken: monthHeading(date), stepUnit: "月" as const, stepDays: 0 };
  if (view === "week") return { heading: weekHeading(dayDates), spoken: `${formatFullJstDate(dayDates[0])}から${formatFullJstDate(dayDates[6])}`, stepUnit: "週" as const, stepDays: 7 };
  return { heading: narrow ? shortDayLabel(date) : dayLabel(date), spoken: formatFullJstDate(date), stepUnit: "日" as const, stepDays: 1 };
}

/** The pending count for the store shown; null until the list is read. */
function pendingSummary(query: ReturnType<typeof usePendingReservations>, storeId: string | null) {
  const list = query.data?.ok ? query.data.reservations : [];
  const ready = !query.isPending && !query.isError;
  return {
    list,
    count: ready ? list.filter((item) => !storeId || item.storeId === storeId).length : null,
    // The list holds the 200 with the nearest deadlines across the stores you can
    // see (the shared card says so), so a full one may miss this store's.
    capped: list.length >= PENDING_ROW_CAP,
  };
}

// Columns need the store list, which comes with the store settings.
function NoColumns({ loading }: Readonly<{ loading: boolean }>) {
  return <p className="px-4 py-3 text-sm">{loading ? "予定を読み込み中…" : "表示できる店舗がありません。"}</p>;
}

type CreateDefaults = Readonly<{
  storeId: string | null;
  resourceId: string | null;
  minutes: number | null;
  preferredEndMinute?: number;
  date?: Date;
  serviceIds?: string[];
  customer?: { id?: string | null; displayName: string; displayNameKana?: string | null; phone?: string | null } | null;
}>;

const NO_DEFAULTS: CreateDefaults = { storeId: null, resourceId: null, minutes: null };

/**
 * The calendar on the switch's on side (spec 008 T005): a week of one store or a
 * day with a column per store on one 24-hour axis, under a floating glass bar.
 *
 * Back from a chart where the store was switched (T015, UX-12), the store the
 * calendar was left with is selected again before the calendar below is made, so it
 * reads its context with that store shown. Only the owner and the system admin can
 * switch, and only to a store still offered (or all stores); otherwise nothing is
 * selected and the calendar below drops the context and opens today.
 */
export default function ScheduleV2Page(props: Readonly<{ onCommitSessionChange?: (open: boolean) => void }>) {
  const { isPrivileged, user } = useAuth();
  const { stores, selectedStoreId, selectStore } = useStores();
  const location = useLocation();
  const settingsQuery = useSettings({ live: true });
  const scope = calendarReturnScope(loginScope(user));
  // Read once: the store of the context saved for this login, undefined when there is none.
  const [target] = useState(() => readCalendarReturnContext(location.state, scope)?.storeId);
  const [restoring, setRestoring] = useState(() => target !== undefined && target !== selectedStoreId);
  // Pressed, keyed or scrolled during the wait: the staff moved on, so the way back is not used.
  const [dropped, setDropped] = useState(false);
  // A new login or role during the wait ends it: the shell's reset (LoginChangeReset) owns the store then,
  // and the old login's store must not be picked over it.
  const [scopeAtStart] = useState(scope);
  const loginChanged = scope !== scopeAtStart;
  if (restoring && loginChanged) {
    setDropped(true);
    setRestoring(false);
  }
  // The store list comes with the settings. One cached from before is read again first: its list may be out of date.
  // A failed read fails the restore even over an older cached list: that list cannot say the store is still offered.
  const listFailed = settingsQuery.isError;
  const listPending = !listFailed && (!settingsQuery.data?.ok || settingsQuery.isFetching);
  const offered = isPrivileged && (target === null || (!listPending && !listFailed && stores.some((store) => store.id === target)));
  // A failed read is not a list without the store: it waits for a retry or for the staff to go on.
  const settled = target === selectedStoreId || !isPrivileged || (!listPending && !listFailed && !offered);
  if (restoring && settled) setRestoring(false);
  const pick = restoring && !settled && offered && !loginChanged;
  useLayoutEffect(() => {
    if (pick && target !== undefined) selectStore(target);
  }, [pick, target, selectStore]);
  useEffect(() => {
    if (!restoring) return;
    const drop = (event: Event) => {
      if (event instanceof KeyboardEvent && event.repeat) return;
      if (event.target instanceof Element && event.target.closest("[data-restore-panel]")) return;
      setDropped(true);
      setRestoring(false);
    };
    const inputs = ["pointerdown", "touchstart", "keydown", "wheel", "click"] as const;
    for (const type of inputs) document.addEventListener(type, drop, { capture: true, passive: true });
    return () => {
      for (const type of inputs) document.removeEventListener(type, drop, { capture: true });
    };
  }, [restoring]);
  if (restoring && !settled) {
    if (!listFailed) return <NoColumns loading />;
    return (
      <div data-restore-panel className="px-4 py-3 text-sm">
        <p>店舗の一覧を読み込めませんでした。</p>
        <div className="mt-2 flex gap-2">
          <Button type="button" variant="outline" disabled={settingsQuery.isFetching} onClick={() => void settingsQuery.refetch()}>
            {settingsQuery.isFetching ? "読み込み中…" : "再読み込み"}
          </Button>
          <Button type="button" variant="outline" onClick={() => { setDropped(true); setRestoring(false); }}>今日の予定を開く</Button>
        </div>
      </div>
    );
  }
  return <ScheduleV2Calendar {...props} dropReturn={dropped} />;
}

function ScheduleV2Calendar({ onCommitSessionChange, dropReturn = false }: Readonly<{ onCommitSessionChange?: (open: boolean) => void; dropReturn?: boolean }>) {
  const { isPrivileged, user, calendarV2, calendarV2DirectManipulation } = useAuth();
  const calendarScope = loginScope(user);
  const menuChange = usePageReservationMenuChange();
  // The save in flight or not known yet holds the key, so nothing else is written from the grid meanwhile.
  const menuBusy = menuChange?.change.busy === true;
  const heldReservationId = menuBusy ? menuChange.change.reservationId : undefined;
  const queryClient = useQueryClient();
  const switchState = useCalendarSwitchState(queryClient);
  const [rangeChecking, setRangeChecking] = useState(false);
  const rangeCheckSeq = useRef(0);
  const pendingRangeTokenRef = useRef<number | null>(null);
  const invalidateRangeCheck = () => {
    rangeCheckSeq.current += 1;
    if (pendingRangeTokenRef.current !== null) {
      pendingRangeTokenRef.current = null;
      setRangeChecking(false);
    }
  };
  useEffect(() => {
    const onHidden = () => { if (document.hidden) invalidateRangeCheck(); };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || ["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
      const hadPending = pendingRangeTokenRef.current !== null;
      invalidateRangeCheck();
      if (event.key === "Escape" && hadPending) event.preventDefault();
    };
    const onOffline = () => {
      const hadPending = pendingRangeTokenRef.current !== null;
      invalidateRangeCheck();
      if (hadPending) {
        setDragError("オフラインのため、範囲選択で予約を作成できません。通信が回復してからもう一度お試しください。");
      }
    };
    window.addEventListener("blur", invalidateRangeCheck);
    window.addEventListener("resize", invalidateRangeCheck);
    window.addEventListener("offline", onOffline);
    document.addEventListener("pointerdown", invalidateRangeCheck, true);
    document.addEventListener("touchstart", invalidateRangeCheck, { capture: true, passive: true });
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("wheel", invalidateRangeCheck, { capture: true, passive: true });
    document.addEventListener("scroll", invalidateRangeCheck, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      rangeCheckSeq.current += 1;
      pendingRangeTokenRef.current = null;
      window.removeEventListener("blur", invalidateRangeCheck);
      window.removeEventListener("resize", invalidateRangeCheck);
      window.removeEventListener("offline", onOffline);
      document.removeEventListener("pointerdown", invalidateRangeCheck, true);
      document.removeEventListener("touchstart", invalidateRangeCheck, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("wheel", invalidateRangeCheck, true);
      document.removeEventListener("scroll", invalidateRangeCheck, true);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, []);
  const settingsQuery = useSettings({ live: true });
  const settings = settingsQuery.data?.ok ? settingsQuery.data.settings : null;
  const settingsHasData = settingsQuery.data?.ok === true;
  const settingsDirect = settingsQuery.data?.ok === true && settingsQuery.data.calendarV2DirectManipulation === true;
  const effectiveDirect = switchState.meSeq > 0
    ? (settingsHasData && switchState.settingsSeq > switchState.meSeq
      ? switchState.settingsDirect === true
      : switchState.meDirect === true)
    : calendarV2DirectManipulation === true && (!settingsHasData || settingsDirect);
  const meRejectedSeq = switchState.meSeq > 0
    ? (switchState.meDirect !== true ? switchState.meSeq : 0)
    : (calendarV2DirectManipulation === true ? 0 : -1);
  const rescheduleLatchedOff = switchState.rescheduleLatchedAt !== null
    && switchState.meSeq <= switchState.rescheduleLatchedAt;
  const rescheduleUnavailable = rescheduleLatchedOff || switchState.contractUnsupported;
  const directLatchedOff = switchState.directLatchedAt !== null
    && Math.max(switchState.meSeq, switchState.settingsSeq) <= switchState.directLatchedAt;
  const [createDefaults, setCreateDefaults] = useState<CreateDefaults | null>(null);
  const [hasDetailDraft, setHasDetailDraft] = useState(false);
  const pauseMeRetry = createDefaults !== null || hasDetailDraft;
  const meRetryInFlight = useRef(false);
  const rescheduleDisabled = calendarV2 !== true || rescheduleUnavailable;
  const directAllowed = calendarV2 === true && effectiveDirect && !directLatchedOff;
  useLayoutEffect(() => {
    const meQuery = { queryKey: ["auth", "me"], exact: true } as const;
    if (pauseMeRetry) {
      // A retry started before the edit could still switch the calendar when its response arrives.
      if (meRetryInFlight.current) void queryClient.cancelQueries(meQuery);
      return;
    }
    if (!rescheduleLatchedOff || switchState.contractUnsupported) return;
    const retryMe = () => {
      // Don't queue an offline refetch that could resume while a draft is open.
      if (document.visibilityState !== "visible" || !onlineManager.isOnline()) return;
      if (meRetryInFlight.current || queryClient.getQueryState(meQuery.queryKey)?.fetchStatus !== "idle") return;
      meRetryInFlight.current = true;
      void queryClient.refetchQueries(meQuery).finally(() => { meRetryInFlight.current = false; });
    };
    const timer = window.setInterval(retryMe, 30_000);
    document.addEventListener("visibilitychange", retryMe);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", retryMe);
    };
  }, [rescheduleLatchedOff, switchState.contractUnsupported, pauseMeRetry, queryClient]);
  // AppRoutes keeps this page while a write holds its key, the time change's or the menu change's: both report
  // here, and it hears whether either still does.
  const heldKeys = useRef({ timeChange: false, menuChange: false });
  const reportHeld = useCallback((source: "timeChange" | "menuChange", open: boolean) => {
    heldKeys.current[source] = open;
    onCommitSessionChange?.(heldKeys.current.timeChange || heldKeys.current.menuChange);
  }, [onCommitSessionChange]);
  const reportCalendarHeld = useCallback((open: boolean) => reportHeld("timeChange", open), [reportHeld]);
  const calendarChange = useCalendarReschedule({
    scope: calendarScope,
    disabled: rescheduleDisabled,
    directDisabled: !directAllowed,
    onUnavailable: (reason) => {
      invalidateRangeCheck();
      if (reason === "unsupported_contract") {
        markRescheduleContractUnsupported(queryClient);
      } else {
        markRescheduleUnavailable(queryClient);
      }
    },
    onDirectUnavailable: () => {
      invalidateRangeCheck();
      markDirectUnavailable(queryClient);
    },
    onCommitSessionChange: reportCalendarHeld,
  });
  const { stores, selectedStoreId } = useStores();
  const storeId = visibleStoreId(selectedStoreId, stores);
  const location = useLocation();
  const navigate = useNavigate();
  // Back from the chart (UX-12): read once, and only for the login and store it was saved for
  // (the page above selects the store again when the chart switched it).
  const returnScope = calendarReturnScope(calendarScope);
  const [saved] = useState(() => {
    const context = dropReturn ? null : readCalendarReturnContext(location.state, returnScope);
    return context?.storeId === selectedStoreId ? context : null;
  });
  // Also read once: whether this entry holds one at all, used or not (below).
  const [savedInEntry] = useState(() => hasCalendarReturnState(location.state));
  const narrow = useMediaQuery(NARROW_QUERY);
  // The sidebar stays on screen: the detail opens beside what was pressed (DESIGN.md §5).
  const docked = useMediaQuery(DOCKED_QUERY);
  const { requested, chosen: chosenView, choose: chooseView, openDay: showDay, dayFromWeek } = useCalendarView(narrow, selectedStoreId, saved);
  // The 週 button was pressed while all stores are shown: say why the day stays.
  const [weekAsked, setWeekAsked] = useState(false);
  const view = effectiveView(requested, { narrow, storeId });
  const week = view === "week";
  const month = view === "month";
  const { date, setDate, now } = useCalendarDate(saved ? new Date(saved.date) : undefined);
  const shell = useShellV2();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const dateBandRef = useRef<HTMLFieldSetElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // The month reads counts (useMonthCounts), not days: it has no days of its own to read.
  const periodOf = (at: Date) => {
    if (month) return [];
    return week ? mondayWeek(at) : [at];
  };
  const dayDates = periodOf(date);
  const dayKeys = dayDates.map(formatJstDate);
  const bar = barText(view, narrow, date, dayDates);
  const stepFrom = (at: Date, direction: -1 | 1) => (month ? stepMonth(at, direction) : addDays(at, direction * bar.stepDays));
  // The periods a swipe brings in from the sides (PeriodStrip).
  const prevDate = stepFrom(date, -1);
  const nextDate = stepFrom(date, 1);
  const paneKey = (at: Date) => (month ? monthKeyOf(at) : formatJstDate(periodOf(at)[0]));
  const days = useCalendarDays(dayKeys, { scope: calendarScope });
  const neighbourDays = useCalendarDays([prevDate, nextDate].flatMap(periodOf).map(formatJstDate), { preview: true, scope: calendarScope });
  const dayByKey = useMemo(
    () => new Map([...days, ...neighbourDays].map((day) => [day.dateKey, day])),
    [days, neighbourDays],
  );
  const pendingQuery = usePendingReservations();
  const monthCounts = useMonthCounts(monthRange(date), storeId, { mode: month ? "shown" : "off", scope: calendarScope });
  const prevMonthCounts = useMonthCounts(monthRange(prevDate), storeId, { mode: month ? "preview" : "off", scope: calendarScope });
  const nextMonthCounts = useMonthCounts(monthRange(nextDate), storeId, { mode: month ? "preview" : "off", scope: calendarScope });
  const cancelBlockMutation = useExternalBlockCancel();

  const [selectedReservationId, setSelectedReservationId] = useState<string | null>(null);
  const [detailReservationId, setDetailReservationId] = useState<string | null>(null);
  const [dragError, setDragErrorState] = useState<{ text: string; directDisabled?: boolean }>({ text: "" });
  const setDragError = useCallback((text: string, directDisabled = false) => {
    setDragErrorState((prev) => (prev.text === text && Boolean(prev.directDisabled) === directDisabled ? prev : { text, directDisabled }));
  }, []);
  const [pendingOpen, setPendingOpen] = useState(false);
  // The search's term outlives its sheet, so the next opening has it (T014b).
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [cancelBlock, setCancelBlock] = useState<ExternalBlock | null>(null);
  const [openMemo, setOpenMemo] = useState<Readonly<{ id: string; dateKey: string }> | null>(null);
  // As the last read of its day has it. One that is gone, or whose day is no longer shown, closes and does not open
  // again by itself.
  const memo = days.find((day) => day.dateKey === openMemo?.dateKey)?.memos.find((one) => one.id === openMemo?.id);
  if (openMemo && !memo) setOpenMemo(null);
  const [layers, setLayers] = useCalendarLayers(saved?.layers);
  // The one scale the time axis is drawn and measured by (T014c).
  const [density, chooseDensity] = useCalendarDensity(saved?.density);
  const scale = useMemo(() => scaleOf(density), [density]);

  const columnsAt = useCallback(
    (at: Date) => (view === "day" || view === "week" ? buildColumns(view, at, storeId, stores) : []),
    [view, storeId, stores],
  );
  const columns = useMemo(() => columnsAt(date), [columnsAt, date]);
  const prevColumns = useMemo(() => columnsAt(prevDate), [columnsAt, prevDate]);
  const nextColumns = useMemo(() => columnsAt(nextDate), [columnsAt, nextDate]);
  const allStoresDay = view === "day" && storeId === null;
  const minColumnsWidth = allStoresDay ? columns.length * STORE_COLUMN_MIN_WIDTH_PX : undefined;
  const periodKey = `${view}|${paneKey(date)}|${storeId ?? "all"}`;
  const settingsUsable = settings !== null && !settingsQuery.isError;
  const states = useMemo(
    () => columns.map((column) => columnState(column, dayByKey, settings, settingsUsable)),
    [columns, dayByKey, settings, settingsUsable],
  );
  const prevStates = useMemo(
    () => prevColumns.map((column) => columnState(column, dayByKey, settings, settingsUsable)),
    [prevColumns, dayByKey, settings, settingsUsable],
  );
  const nextStates = useMemo(
    () => nextColumns.map((column) => columnState(column, dayByKey, settings, settingsUsable)),
    [nextColumns, dayByKey, settings, settingsUsable],
  );
  const storesWhere = (test: (state: (typeof states)[number]) => boolean) =>
    [...new Set(states.filter(test).map((state) => state.column.storeName))];
  const { overlayRef, scrollerRef, columnsViewport, layout, columnsOverflow } = useCalendarLayout(columns.length, periodKey);
  const detailId = detailReservationId ?? calendarChange.unknown?.operation.id ?? null;
  // The key is held while it is in use, while the detail still shows the result of the save, and while its menu dialog
  // is on screen (pressing メニューを変更 again clears that result): the legacy grid would drop any of these.
  const menuPhase = menuChange?.change.phase;
  const menuHeld = menuBusy || (detailId !== null && (menuChange?.change.notice?.reservationId === detailId || menuPhase === "previewing" || menuPhase === "confirming"));
  useEffect(() => {
    if (!menuHeld) return;
    reportHeld("menuChange", true);
    return () => reportHeld("menuChange", false);
  }, [menuHeld, reportHeld]);
  const clearDrop = useEffectEvent(() => {
    // An open detail keeps its form, confirmation and result; a drop and a result over the grid were
    // the last period's. The result goes first, so the notice that ends a stale re-check stays.
    if (detailId !== null) return;
    calendarChange.dismiss();
    calendarChange.cancel({ periodChanged: true });
  });
  useLayoutEffect(() => {
    clearDrop();
    setDragError("");
  }, [periodKey]);

  // Page move stays shut while a sheet of this page is open (see ShellV2).
  // A save not finished holds the page without a sheet on screen, so focus does not wait for it.
  const focusSheetOpen = detailId !== null || createDefaults !== null || pendingOpen || searchOpen || cancelBlock !== null || memo !== undefined || calendarChange.busy;
  const sheetOpen = focusSheetOpen || menuBusy;
  useEffect(() => {
    if (!shell) return;
    shell.setPaletteBlocked(sheetOpen);
    return () => shell.setPaletteBlocked(false);
  }, [shell, sheetOpen]);

  const opener = useReturnFocus(focusSheetOpen, scrollerRef);
  // Made when a detail opens, so one opened from <body> does not take the last one's place.
  const detailAnchor = useRef<ReturnType<typeof stableAnchor> | null>(null);
  // Chosen when it opens and kept while open: a switch across 64rem would mount a
  // second modal over an open confirmation (the discard check) and take its focus.
  const [detailLayout, setDetailLayout] = useState<"popover" | "bottom">("popover");
  const prepareDetail = (id: string, from: HTMLElement) => {
    opener.current = from;
    detailAnchor.current = stableAnchor(from);
    setDetailLayout(docked ? "popover" : "bottom");
    setSelectedReservationId(id);
    setDragError("");
  };
  const openDetail = (id: string, from: HTMLElement) => {
    invalidateRangeCheck();
    if (calendarChange.busy) return;
    calendarChange.close();
    prepareDetail(id, from);
    setDetailReservationId(id);
  };

  // Open at the store's opening time (DESIGN.md §5) when the shown days, the store
  // or the view change; scrollKey names every input read here, so a refresh does
  // not move the grid. A step to the next or previous period keeps the hours in
  // view, so days compare at the same time (INT-01-05). The first measure of the
  // bar counts too: before it the grid has no room for the bar (useCalendarLayout).
  const scrollKey = `${periodKey}|${String(settings !== null)}|${String(layout.measured)}`;
  const keepHours = useRef(false);
  // Whether the grid was open at a time, so a step has hours to keep.
  const gridOpen = useRef(false);
  // The place to bring back from the chart, until it is back (below), and the
  // period it was left in: a move before then (前/次, 今日, a view, a store) drops it.
  // That period is known once the settings are in: the store list comes with them,
  // and a lone store's week shows only then, which is no move.
  const restore = useRef(saved);
  const restoreFor = useRef<string | null>(null);
  // The shown period's pane: its neighbours in the strip are previews (PeriodStrip).
  const shownPane = () => scrollerRef.current?.querySelector<HTMLElement>(SHOWN_PERIOD) ?? null;
  // A place put back while the bar is taller than measured (it grew with the day
  // headers the settings brought): the grid's padding for it comes a render later,
  // and the browser cut the place short meanwhile, so it is set again then. Before
  // the effect below, so it sets again only what an earlier commit left.
  const restoredTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    const top = restoredTop.current;
    restoredTop.current = null;
    if (top !== null && scrollerRef.current) scrollerRef.current.scrollTop = top;
  }, [layout.barPx]);
  useLayoutEffect(() => {
    if (settings) restoreFor.current ??= periodKey;
    if (restoreFor.current !== null && periodKey !== restoreFor.current) restore.current = null;
    const keep = keepHours.current && gridOpen.current;
    keepHours.current = false;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (view === "list" || !settings || columns.length === 0) {
      gridOpen.current = false;
      scroller.scrollTop = 0;
      return;
    }
    gridOpen.current = true;
    if (keep) return;
    // The grid has its height and its columns once the settings are in: back from
    // the chart, it opens where it was left instead of at the opening time.
    if (restore.current) {
      // Pixels in the density it was left in; the same time here when the device's has changed since.
      const top = (restore.current.scrollTop * scale.pxPerMinute) / scaleOf(restore.current.density ?? "compact").pxPerMinute;
      scroller.scrollTop = top;
      if (overlayRef.current && overlayRef.current.offsetHeight !== layout.barPx) restoredTop.current = top;
      if (columnsViewport.current) columnsViewport.current.scrollLeft = restore.current.scrollLeft;
      return;
    }
    // A closed day has no opening, so it does not pull the start back to 09:00.
    const opens = columns.map((column) => openingOf(settings, column)).filter((minute) => minute !== null);
    const open = opens.length > 0 ? Math.min(...opens) : FALLBACK_OPENING_MINUTE;
    scroller.scrollTop = Math.max(0, (open - 30) * scale.pxPerMinute);
  }, [scrollKey]);
  // A density chosen keeps the time in view: the scroll as it was when pressed (a shorter grid
  // would have cut it), in the new scale. The list and the month have no time axis.
  const densityFrom = useRef<{ pxPerMinute: number; scrollTop: number } | null>(null);
  const onDensity = (next: Density) => {
    if (next === density) return;
    densityFrom.current = { pxPerMinute: scale.pxPerMinute, scrollTop: scrollerRef.current?.scrollTop ?? 0 };
    chooseDensity(next);
  };
  useLayoutEffect(() => {
    const from = densityFrom.current;
    densityFrom.current = null;
    if (from && scrollerRef.current && gridOpen.current) scrollerRef.current.scrollTop = (from.scrollTop * scale.pxPerMinute) / from.pxPerMinute;
  }, [scale.pxPerMinute]);
  // A move that stayed in the shown period (a day picked in the week) changed no
  // key; its flag must not carry over to a later change of view or store.
  useLayoutEffect(() => {
    keepHours.current = false;
  });

  // The rest comes back once the shown days' bookings (the list's height, the booking
  // drawn) and usable settings are in too: the grid has no columns without them, and
  // the list goes to the top when they arrive. After the effect above, in the same
  // commit. A failed read waits for a later one that succeeds. Minimo rows follow the
  // bookings in the list, so they cannot shift one. On the grid, a saved booking already
  // drawn waits only for its own day's blocks: another day's rows cannot move it there.
  const savedDay = view === "list" || saved === null
    ? undefined
    : days.find((day) => day.reservations.some((row) => row.id === saved.reservationId));
  const gridIn = savedDay ? !savedDay.loading : days.every((day) => !day.loading && day.reservationsRead);
  const daysIn = view === "list" ? days.every((day) => day.reservationsRead) : gridIn;
  // The month reads no days; its cells may grow when their counts arrive, so its place waits for them.
  const restoreReady = layout.measured && settings !== null && daysIn && (!month || !monthCounts.loading);
  // A list row's first button is its 詳細; in the grid the booking is the button.
  const drawnBooking = (id: string) => {
    const row = shownPane()?.querySelector<HTMLElement>(`[data-calendar-booking="${id}"]`);
    return row?.querySelector("button") ?? row ?? null;
  };
  const restorePlace = useEffectEvent(() => {
    const context = restore.current;
    restore.current = null;
    if (!context) return;
    // The grid's place came back with the settings (above). The list and the month
    // have no columns, so the effect above sent them to the top; theirs comes back here.
    if ((view === "list" || view === "month") && scrollerRef.current) scrollerRef.current.scrollTop = context.scrollTop;
    const booking = drawnBooking(context.reservationId);
    // Not drawn (another period, gone, out of reach): the detail's own fetch says why.
    openDetail(context.reservationId, booking ?? document.body);
    // Closing it then goes to the heading, which names the period (INT-12-03).
    if (!booking) opener.current = headingRef.current;
  });
  useLayoutEffect(() => {
    if (restoreReady) restorePlace();
  }, [restoreReady]);
  // A press, a key, a wheel or a touch while the day is still on its way is the
  // staff moving on: what has not come back yet is not put over what they did
  // (a sheet, the drawer or the palette opened, a scroll). A key held down from
  // the way back (Alt+←) repeats, which is not a new move.
  useEffect(() => {
    if (restoreReady || !restore.current) return;
    const drop = (event: Event) => {
      if (!(event instanceof KeyboardEvent && event.repeat)) restore.current = null;
    };
    const inputs = ["pointerdown", "touchstart", "keydown", "wheel", "click"] as const;
    for (const type of inputs) document.addEventListener(type, drop, { capture: true, passive: true });
    return () => {
      for (const type of inputs) document.removeEventListener(type, drop, { capture: true });
    };
  }, [restoreReady]);
  // Used once, and dropped as well when it was another login's or store's or
  // malformed: a later visit to this history entry starts afresh.
  useEffect(() => {
    if (savedInEntry) navigate(".", { replace: true, state: null });
  }, [savedInEntry, navigate]);

  // Another login or role, seen when /me is read again (plan.md:28): close what
  // the last one opened. What was read with its rights is discarded by the shell
  // (LoginChangeReset), on whichever page sees the change.
  const shownScope = useRef(calendarScope);
  useLayoutEffect(() => {
    if (shownScope.current === calendarScope) return;
    shownScope.current = calendarScope;
    restore.current = null;
    setSelectedReservationId(null);
    setDetailReservationId(null);
    setCreateDefaults(null);
    setPendingOpen(false);
    setSearchOpen(false);
    setSearchTerm("");
    setCancelBlock(null);
    setOpenMemo(null);
  }, [calendarScope]);

  // 次回予約 from a customer's chart lands here with the customer in the history
  // state; it opens the booking form once, as on the current calendar.
  const rebookConsumed = useRef(false);
  useEffect(() => {
    const rebook = (location.state as { rebook?: NonNullable<CreateDefaults["customer"]> } | null)?.rebook;
    if (!rebook) {
      rebookConsumed.current = false;
      return;
    }
    if (rebookConsumed.current) return;
    rebookConsumed.current = true;
    navigate(".", { replace: true, state: null });
    // A held menu-change key writes nothing from the calendar: the rebook is dropped, and the grid says why.
    if (menuBusy) return;
    // Nothing on this page opened the form: closing it goes to the grid.
    opener.current = document.body;
    setCreateDefaults({ ...NO_DEFAULTS, customer: rebook });
  }, [location.state, navigate, menuBusy]);

  const shellModalOpen = shell?.paletteOpen === true || shell?.menuOpen === true;
  useLayoutEffect(() => {
    invalidateRangeCheck();
  }, [calendarScope, periodKey, view, sheetOpen, shellModalOpen]);
  useLayoutEffect(() => {
    if (meRejectedSeq !== 0 || rescheduleDisabled) invalidateRangeCheck();
  }, [meRejectedSeq, rescheduleDisabled]);
  const dayByKeyRef = useRef(dayByKey);
  dayByKeyRef.current = dayByKey;
  const rangeGateRef = useRef({ sheetOpen, shellModalOpen, calendarV2, rescheduleDisabled, directAllowed });
  rangeGateRef.current = { sheetOpen, shellModalOpen, calendarV2, rescheduleDisabled, directAllowed };

  const createFromGrid = (
    column: CalendarColumn,
    minutes: number,
    from: HTMLElement,
    range?: Span,
    currentSettings = settings,
  ) => {
    invalidateRangeCheck();
    if (!currentSettings || sheetOpen || shellModalOpen) return;
    // Slots exist only where the store has an active resource (columnState).
    const ids = activeResourceIds(column.storeId, currentSettings.resources);
    opener.current = from;
    setSelectedReservationId(null);
    setDragError("");
    calendarChange.close();
    setCreateDefaults({
      storeId: column.storeId, resourceId: ids.length === 1 ? ids[0] : null, minutes, date: column.date,
      preferredEndMinute: range?.end,
    });
  };
  const createFromRange = async (column: CalendarColumn, span: Span, from: HTMLElement) => {
    if (!settings || sheetOpen || shellModalOpen) return;
    if ((typeof navigator !== "undefined" && navigator.onLine === false) || !onlineManager.isOnline()) {
      invalidateRangeCheck();
      setDragError("オフラインのため、範囲選択で予約を作成できません。通信が回復してからもう一度お試しください。");
      return;
    }
    const token = ++rangeCheckSeq.current;
    pendingRangeTokenRef.current = token;
    setDragError("");
    setRangeChecking(true);
    let latest;
    try {
      latest = await settingsQuery.refetch();
    } finally {
      if (pendingRangeTokenRef.current === token) {
        pendingRangeTokenRef.current = null;
        setRangeChecking(false);
      }
    }
    if (rangeCheckSeq.current !== token) return;
    if (rangeGateRef.current.sheetOpen || rangeGateRef.current.shellModalOpen) return;
    if (document.querySelector('[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"]), [role="menu"]:not([data-state="closed"])')) return;
    if (latest.isError || !latest.data?.ok) return;
    if (latest.data.calendarV2DirectManipulation !== true) {
      setDragError("現在、予定表の直接操作は停止しています。空き枠のタップや「予約を追加」から作成してください。", true);
      return;
    }
    if (rangeGateRef.current.calendarV2 !== true || rangeGateRef.current.rescheduleDisabled || !rangeGateRef.current.directAllowed) return;
    const freshSettings = latest.data.settings;
    const store = freshSettings.stores.find((item) => item.id === column.storeId);
    const refreshedState = columnState(column, dayByKeyRef.current, freshSettings, true);
    if (!store || refreshedState.noResource) {
      setDragError(
        store
          ? `${store.name}には予約を受ける枠（リソース）がありません。設定で追加すると、空いた時間から予約を作れます。`
          : "この店舗の設定が見つからないため、予約を作成できません。",
      );
      return;
    }
    if (!isRangeBookable(refreshedState, span)) {
      setDragError("選択した範囲を予約できません。空いている時間帯をお選びください。");
      return;
    }
    createFromGrid(column, span.start, from, span, freshSettings);
  };
  // Escape that no open part took (Radix's own, INT-12-11) and no drag or booking with handles was
  // there to end (useDirectManipulation), in order (INT-12-22): a drop still being checked, which
  // keeps direct manipulation off; a booking left selected while changes are off; the message over
  // the grid. cancel() and dismiss() never end a sent save or a result not known yet.
  const escapeRest = () => {
    invalidateRangeCheck();
    if (calendarChange.pending && !calendarChange.confirmation) {
      calendarChange.cancel();
      return true;
    }
    if ((view === "day" || view === "week") && selectedReservationId !== null) {
      setSelectedReservationId(null);
      return true;
    }
    if (!dragError.text && !calendarChange.notice) return false;
    setDragError("");
    calendarChange.dismiss();
    return true;
  };
  useLayoutEffect(() => {
    if (!directAllowed && detailId === null) setSelectedReservationId(null);
    if (directAllowed && dragError.directDisabled) setDragError("");
  }, [directAllowed, detailId, dragError.directDisabled, setDragError]);
  const directEnabled = directAllowed && (view === "day" || view === "week") && !rescheduleDisabled && !sheetOpen;
  const direct = useDirectManipulation({
    enabled: directEnabled, scrollerRef, overlayRef, selectedId: selectedReservationId, states,
    pxPerMinute: scale.pxPerMinute,
    layoutKey: `${calendarScope}|${periodKey}|${layout.barPx}|${layout.columnPx}|${layout.scrollbarPx}|${density}|${shellModalOpen ? 1 : 0}`,
    onSelect: (id) => {
      invalidateRangeCheck();
      setSelectedReservationId(id);
    },
    onRange: (column, span, from) => { void createFromRange(column, span, from); },
    onChange: (reservation, intent, from) => {
      if (shellModalOpen) return;
      invalidateRangeCheck();
      const booking = from.matches("[data-calendar-handle]") ? from.parentElement?.previousElementSibling : from;
      prepareDetail(reservation.id, booking instanceof HTMLElement ? booking : from);
      void calendarChange.previewDrop(reservation, intent);
    },
    onInvalid: (message) => {
      invalidateRangeCheck();
      setDragError(message);
    },
    onEscape: escapeRest,
  });
  // The sidebar's 予約を追加 and the ＋ button: the shown store and day, no time,
  // as the current calendar's create button.
  // A held menu-change key writes nothing else from the calendar, as the grid's own create (sheetOpen).
  const openCreate = (from: HTMLElement) => {
    invalidateRangeCheck();
    if (calendarChange.busy || menuBusy) return;
    shell?.closeMenu();
    opener.current = from;
    setCreateDefaults(NO_DEFAULTS);
  };
  const openSearch = (from: HTMLElement) => {
    invalidateRangeCheck();
    if (calendarChange.busy) return;
    shell?.closeMenu();
    opener.current = from;
    setSearchOpen(true);
  };
  // As the pending list's pick: the day of the booking in the view that is shown, and its detail.
  // The detail opens for a status the calendar hides too (the row says so).
  const openSearchResult = (found: ReservationSearchItem) => {
    setSearchOpen(false);
    setDate(new Date(found.startAt));
    openDetail(found.id, opener.current ?? document.body);
  };
  const onBlock = (block: ExternalBlock, from: HTMLElement) => {
    if (calendarChange.busy || menuBusy) return;
    opener.current = from;
    setCancelBlock(block);
  };
  const onMemo = (next: CalendarMemo, from: HTMLElement) => {
    // The pressed one: past midnight a memo is in two days, which are not read together.
    const day = days.find((one) => one.memos.includes(next));
    if (calendarChange.busy || !day) return;
    opener.current = from;
    setOpenMemo({ id: next.id, dateKey: day.dateKey });
  };
  // The pressed day header goes away with the week, so focus moves to the heading,
  // which names the day just opened.
  const focusHeading = useRef(false);
  useEffect(() => {
    if (!focusHeading.current) return;
    focusHeading.current = false;
    headingRef.current?.focus();
  });
  const openDay = (day: Date) => {
    invalidateRangeCheck();
    setDate(day);
    showDay();
    focusHeading.current = true;
  };
  const onView = (next: CalendarView) => {
    invalidateRangeCheck();
    chooseView(next);
    setWeekAsked(next === "week");
  };
  const showToday = () => {
    invalidateRangeCheck();
    setDate(new Date());
  };
  // C opens the booking form as the calendar's ways in do (INT-12-20): the focused free slot, as pressing
  // it; else the shown store and day with no time, as 予約を追加. A resting mouse picks no time.
  const createByKey = () => {
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
    if (focused.matches("[data-slot-minutes]") && shownPane()?.contains(focused)) focused.click();
    else openCreate(focused);
  };
  // As the bar's buttons (INT-12-16〜18), and never under an open sheet.
  const [letterKeys, setLetterKeys] = useLetterKeys((key) => {
    if (sheetOpen || shellModalOpen) return;
    if (key === "t") showToday();
    else if (key === "d") onView("day");
    else if (key === "w") onView("week");
    else if (key === "m") onView("month");
    else if (key === "/") openSearch(document.activeElement instanceof HTMLElement ? document.activeElement : document.body);
    else createByKey();
  });

  const { list: pendingList, count: pendingCount, capped: pendingCapped } = pendingSummary(pendingQuery, storeId);

  const todayKey = formatJstDate(now);
  const nowJst = toJstDate(now);
  const nowMinute = nowJst.getUTCHours() * 60 + nowJst.getUTCMinutes();
  // The bar's 前/次, its date picker and the body's swipe and wheel move here (T006).
  const goTo = (next: Date) => {
    invalidateRangeCheck();
    keepHours.current = true;
    setDate(next);
  };
  const step = (direction: -1 | 1) => goTo(stepFrom(date, direction));
  usePeriodSwipe({ scrollerRef, rootRef, dateBandRef, onStep: step, periodKey, columnsOverflow, directOwnsPointer: direct.ownsPointer });

  const createFromGridRef = useRef(createFromGrid);
  createFromGridRef.current = createFromGrid;
  const stableCreateFromGrid = useCallback(
    (column: CalendarColumn, minutes: number, from: HTMLElement) => createFromGridRef.current(column, minutes, from),
    [],
  );
  const openDetailRef = useRef(openDetail);
  openDetailRef.current = openDetail;
  const stableOpenDetail = useCallback(
    (id: string, from: HTMLElement) => openDetailRef.current(id, from),
    [],
  );
  const onBlockRef = useRef(onBlock);
  onBlockRef.current = onBlock;
  const stableOnBlock = useCallback(
    (block: ExternalBlock, from: HTMLElement) => onBlockRef.current(block, from),
    [],
  );
  const blockHandler = isPrivileged ? stableOnBlock : undefined;
  const onMemoRef = useRef(onMemo);
  onMemoRef.current = onMemo;
  const stableOnMemo = useCallback((next: CalendarMemo, from: HTMLElement) => onMemoRef.current(next, from), []);
  const headerAt = (at: Date) => (
    <DayHeaderRow minColumnsWidth={minColumnsWidth}>
      <DayHeaderCells
        columns={columnsAt(at)}
        dayByKey={dayByKey}
        week={week}
        allStores={storeId === null}
        todayKey={todayKey}
        onOpenDay={openDay}
      />
    </DayHeaderRow>
  );
  const bodyAt = (at: Date, current = false) => {
    if (month) {
      const counts = [[monthCounts, date], [prevMonthCounts, prevDate], [nextMonthCounts, nextDate]] as const;
      const shown = (current ? counts[0] : counts.find(([, from]) => monthKeyOf(from) === monthKeyOf(at)) ?? counts[0])[0];
      return <MonthView month={at} counts={shown} layers={layers} todayKey={todayKey} selectedKey={formatJstDate(date)} onOpenDay={openDay} />;
    }
    if (view === "list") {
      return <DayList day={dayByKey.get(formatJstDate(at))} storeId={storeId} stores={stores} layers={layers} onDetails={stableOpenDetail} />;
    }
    let paneStates = nextStates;
    if (current) paneStates = states;
    else if (at.getTime() === prevDate.getTime()) paneStates = prevStates;
    if (paneStates.length === 0) return <NoColumns loading={settingsQuery.isPending} />;
    return (
      <CalendarGrid
        minColumnsWidth={minColumnsWidth}
        columnsOverflow={layout.columnsOverflow}
        gutterNowMinute={allStoresDay && paneStates[0].column.dateKey === todayKey ? nowMinute : null}
      >
        <CalendarColumns
          states={paneStates}
          week={week}
          nowDotInGutter={allStoresDay}
          todayKey={todayKey}
          nowMinute={nowMinute}
          columnPx={layout.columnPx}
          selectedId={current ? selectedReservationId : null}
          detailId={current ? detailId : null}
          direct={current && directEnabled ? direct : undefined}
          layers={layers}
          onSlot={stableCreateFromGrid}
          onReservation={stableOpenDetail}
          onBlock={blockHandler}
          onMemo={stableOnMemo}
        />
      </CalendarGrid>
    );
  };
  // The bar's names and the body each sit in a strip of three periods.
  const strip = (paneAt: (at: Date, current: boolean) => ReactNode, className?: string) => (
    <PeriodStrip
      className={className}
      fromTop={view === "list"}
      prev={{ key: paneKey(prevDate), content: paneAt(prevDate, false) }}
      current={{ key: paneKey(date), content: paneAt(date, true) }}
      next={{ key: paneKey(nextDate), content: paneAt(nextDate, false) }}
    />
  );
  // The weekday names stay the same from month to month, so they are not a strip.
  const dayHeader = <DayHeader scrollbarPx={layout.scrollbarPx}>{month ? <MonthWeekdays /> : strip(headerAt)}</DayHeader>;
  const candidate = direct.candidate;
  const confirmation = calendarChange.confirmation;
  // Each confirmation gets its own AlertDialog instance so a new one (e.g. after preview_stale)
  // mounts fresh and focuses キャンセル even if React batches open=false->true or the prior
  // dialog is still in its closing animation (Presence unmountSuspended). The key stays while
  // closing so a normal close keeps its exit transition.
  const [confirmationDialog, setConfirmationDialog] = useState<{ of: typeof confirmation; key: number }>({
    of: undefined,
    key: 0,
  });
  if (confirmation && confirmation !== confirmationDialog.of) {
    setConfirmationDialog({ of: confirmation, key: confirmationDialog.key + 1 });
  }
  const feedbackShown = candidate === null && detailId === null && Boolean(dragError.text || calendarChange.notice ||
    rescheduleUnavailable || rangeChecking || (calendarChange.pending && !confirmation) || menuBusy);
  // A key held with no detail open (carried in from another page too) says why the grid and its create buttons wait.
  const menuHeldReasonId = feedbackShown && menuBusy ? "calendar-menu-held-reason" : undefined;
  // The notice over the grid is the toast INT-09-15 names: its 変更を戻す shows with a saved change's
  // notice, and goes with it. The detail keeps its own. The day's list may know a later version.
  const { undoable } = calendarChange;
  const undoReason = undoable && undoUnavailableReason(
    undoable, days.flatMap((day) => day.reservations).find((row) => row.id === undoable.reservation.id)?.version,
  );
  // As a drop of the booking it names: a detail for a result not known yet opens beside it, and focus
  // goes back to it (INT-12-03), as the pressed button leaves with its notice; else to the heading.
  const undoFromBar = (id: string) => {
    prepareDetail(id, drawnBooking(id) ?? headingRef.current ?? document.body);
    calendarChange.undo(true);
  };

  return (
    <div ref={rootRef} className="relative h-full overflow-hidden bg-cal-surface text-cal-text">
      {/* First in the DOM, so Tab after 本文へスキップ reaches the bar before the grid. */}
      <div ref={overlayRef} className="pointer-events-none absolute inset-x-0 top-0 z-40">
        <CalendarTopBar
          heading={bar.heading}
          spoken={bar.spoken}
          headingRef={headingRef}
          dateBandRef={dateBandRef}
          date={date}
          onPickDate={goTo}
          view={view}
          weekShown={!narrow}
          onView={onView}
          onToday={showToday}
          onStep={step}
          stepUnit={bar.stepUnit}
          pendingCount={pendingCount}
          pendingCapped={pendingCapped}
          onOpenPending={(from) => {
            if (calendarChange.busy) return;
            opener.current = from;
            setPendingOpen(true);
          }}
          onOpenSearch={openSearch}
          onToolOpen={invalidateRangeCheck}
          letterKeys={letterKeys}
          dayHeader={view === "list" ? null : dayHeader}
        />
        <CalendarNotices
          days={days}
          dayName={(dateKey) => dayLabel(new Date(`${dateKey}T00:00:00+09:00`))}
          noResourceStores={storesWhere((state) => state.noResource)}
          noHoursStores={storesWhere((state) => state.noHours)}
          closuresUnknownStores={storesWhere((state) => state.closuresUnknown)}
          settings={{
            failed: settingsQuery.isError,
            hadData: settings !== null,
            updatedAt: settingsQuery.dataUpdatedAt,
            refetch: () => void settingsQuery.refetch(),
          }}
          weekNeedsStore={weekAsked && requested === "week" && !narrow && storeId === null && stores.length > 1}
          month={month ? monthCounts : undefined}
          onRetried={() => headingRef.current?.focus()}
        />
      </div>

      {candidate && (
        <div aria-hidden="true" className="pointer-events-none absolute left-2 z-40 max-w-[calc(100%-1rem)] rounded-md border border-cal-outline bg-cal-surface px-3 py-2 text-sm shadow-sm"
          style={{ top: layout.barPx }}>
          <div>{dayLabel(candidate.column.date)} {candidate.column.storeName}{candidate.reservation && `・${candidate.reservation.resourceName}`}</div>
          {candidate.treatmentEnd === undefined
            ? <div>希望の時間帯 {gridTime(candidate.span.start)}–{gridTime(candidate.span.end)}</div>
            : <div>{gridTime(candidate.span.start)} 開始・{gridTime(candidate.treatmentEnd)} 施術終了・{gridTime(candidate.span.end)} 枠の解放</div>}
        </div>
      )}
      {/* Always mounted and outside every modal, so its live region is the page's one: there before
          a detail, form or confirmation opens, exposed under them, and read out as a result arrives
          (INT-12-05). Out of sight when it has nothing to show, or when the open detail shows it. */}
      <div
        data-calendar-feedback=""
        className={cn(
          "pointer-events-none absolute left-2 z-40 max-w-[calc(100%-1rem)]",
          feedbackShown ? "rounded-md border border-cal-outline bg-cal-surface px-3 py-2 shadow-sm" : "sr-only",
        )}
        style={{ top: layout.barPx }}
      >
        {feedbackShown && dragError.text && <output className="block text-sm">{dragError.text}</output>}
        {feedbackShown && menuBusy && (
          <output id={menuHeldReasonId} className="block text-sm">
            メニューの変更の保存が終わるまで、予定表から予約を作ったり動かしたりできません。結果が分からないときは、その予約の詳細で「確認する」を押してください。
          </output>
        )}
        <CalendarRescheduleFeedback change={calendarChange} disabled={feedbackShown && rescheduleDisabled} live />
        {/* Outside the live region; the only part of the bar that takes presses. */}
        {feedbackShown && calendarChange.notice?.saved && undoable && (undoReason
          ? <p className="text-sm">{undoReason}</p>
          : (
            <Button size="sm" variant="outline" className="pointer-events-auto mt-2" disabled={rescheduleDisabled || menuBusy}
              onKeyDown={ignoreHeldEnter} onClick={() => undoFromBar(undoable.reservation.id)}>
              変更を戻す
            </Button>
          ))}
        {feedbackShown && calendarChange.pending && !confirmation && <output className="block text-sm">変更できるか確認しています…</output>}
        {feedbackShown && rangeChecking && <output className="block text-sm">空き状況を確認しています…</output>}
      </div>

      <div
        ref={scrollerRef}
        data-calendar-scroll=""
        // Focus falls back here when what opened a sheet is gone.
        tabIndex={-1}
        // Keep the grid's layers under the bar and the neighbouring panes out of sight.
        // With overflowing columns the browser handles both scroll axes and zoom.
        className={cn(
          "isolate h-full overflow-x-hidden overflow-y-auto overscroll-contain focus-visible:outline-hidden",
          !layout.columnsOverflow && "touch-pan-y touch-pinch-zoom",
        )}
        style={{ paddingTop: layout.barPx, scrollPaddingTop: layout.barPx }}
      >
        {/* At least a screen tall, so a short day's neighbours show a screen of theirs.
            Room below for the ＋ button while the sidebar is a drawer: the grid's last
            hour and the list's last card scroll clear of it. It is the strip's, so the
            neighbours' previews, clipped to the strip, take it too. */}
        <CalendarScaleProvider value={scale}>
          {strip(bodyAt, cn("min-h-full", !docked && "pb-[calc(6rem+env(safe-area-inset-bottom))]"))}
        </CalendarScaleProvider>
      </div>

      {/* The sidebar's parts for this page, before and after its page links (DESIGN.md §5). */}
      {shell?.sidebarSlots.top && createPortal(<CreateReservationButton onCreate={openCreate} disabled={menuBusy} describedBy={menuHeldReasonId} />, shell.sidebarSlots.top)}
      {shell?.sidebarSlots.end && createPortal(
        <>
          <CalendarLayers layers={layers} onChange={setLayers} />
          <CalendarDensity density={density} onChange={onDensity} />
          <CalendarLetterKeys on={letterKeys} onChange={setLetterKeys} />
        </>,
        shell.sidebarSlots.end,
      )}
      {/* Without the docked sidebar its create button is in the drawer: this one stays on screen. */}
      {!docked && (
        <button
          type="button"
          aria-label="予約を追加"
          disabled={menuBusy}
          aria-describedby={menuHeldReasonId}
          onKeyDown={ignoreHeldEnter}
          onClick={(event) => openCreate(event.currentTarget)}
          className={cn(
            "glass-thick absolute bottom-[calc(1rem+env(safe-area-inset-bottom))] right-4 z-40 grid size-14 place-items-center rounded-full",
            PRESSABLE,
          )}
        >
          <Plus className="size-6 text-cal-primary" aria-hidden="true" />
        </button>
      )}

      <ReservationDetailPanel
        key={calendarScope}
        reservationId={detailId}
        onDraftChange={setHasDetailDraft}
        calendarReschedule={{ scope: calendarScope, disabled: rescheduleDisabled, change: calendarChange }}
        menuChange={menuChange}
        layout={detailLayout}
        look="calendar-v2"
        anchor={detailAnchor}
        onClose={() => {
          calendarChange.close();
          setDetailReservationId(null);
          if (!directAllowed) setSelectedReservationId(null);
        }}
        onOpenChart={(customerId, reservationId) => {
          // Into this entry first, as the current calendar does: the chart goes back to it.
          navigate(".", { replace: true, state: calendarReturnState({
            scope: returnScope, storeId: selectedStoreId, date: date.toISOString(), view: chosenView, dayFromWeek, layers, reservationId,
            scrollTop: scrollerRef.current?.scrollTop ?? 0,
            scrollLeft: columnsViewport.current?.scrollLeft ?? 0,
            density,
          }) });
          navigate(`/customers?customerId=${encodeURIComponent(customerId)}&reservationId=${encodeURIComponent(reservationId)}`, {
            state: { fromSchedule: true },
          });
        }}
        onRebook={(info) => {
          if (menuBusy) return;
          setCreateDefaults({
            storeId: info.storeId ?? null,
            resourceId: info.resourceId ?? null,
            minutes: null,
            serviceIds: info.serviceIds,
            customer: { id: info.customerId ?? null, displayName: info.customerName, displayNameKana: info.customerKana, phone: info.phone },
          });
        }}
      />
      {createDefaults && (
        <LazyPanelBoundary onClose={() => setCreateDefaults(null)} inSheet>
          <Suspense
            fallback={(
              <PanelSheetShell
                title="予約を作成"
                message="読み込み中…"
                onClose={() => setCreateDefaults(null)}
                onKeyDown={ignoreHeldEnter}
              />
            )}
          >
            <ReservationCreatePanel
              key={JSON.stringify(createDefaults)}
              open
              onClose={() => setCreateDefaults(null)}
              defaultStoreId={createDefaults.storeId ?? storeId}
              defaultResourceId={createDefaults.resourceId}
              defaultDate={createDefaults.date ?? date}
              defaultMinutes={createDefaults.minutes}
              preferredEndMinute={createDefaults.preferredEndMinute}
              defaultServiceIds={createDefaults.serviceIds}
              defaultCustomer={createDefaults.customer}
            />
          </Suspense>
        </LazyPanelBoundary>
      )}
      {/* Opaque: over a detail and its form, the blur DESIGN.md §3 allows is taken. A held Enter
          that opened it from a form repeats on its キャンセル, and must not close it (INT-12-14). */}
      <PendingConfirmDialog
        key={confirmationDialog.key}
        open={confirmation !== undefined}
        pending={calendarChange.pending}
        title={confirmation?.undo ? "変更を戻す" : "予約の変更を確認"}
        description={confirmation && <ChangeSummary {...confirmation.summary} />}
        confirmLabel={confirmation?.undo ? "変更を戻す" : "変更を保存"}
        pendingLabel="保存中…"
        material="surface"
        onKeyDown={ignoreHeldEnter}
        onOpenChange={(open) => { if (!open) calendarChange.cancel(); }}
        onConfirm={calendarChange.confirm}
      />
      <Sheet open={pendingOpen} onOpenChange={setPendingOpen}>
        <SheetContent side="right" className="w-full sm:max-w-md" aria-describedby={undefined}>
          <SheetTitle>承認待ち</SheetTitle>
          <div className="mt-4">
            <PendingApprovalsCard
              selectedStoreId={storeId}
              heldReservationId={heldReservationId}
              fullList
              listCapped={pendingCapped}
              onSelect={(id) => {
                const reservation = pendingList.find((item) => item.id === id);
                if (reservation) setDate(new Date(reservation.startAt));
                setPendingOpen(false);
                // Beside the bar's 承認待ち button, which opened the list.
                openDetail(id, opener.current ?? document.body);
              }}
            />
          </div>
        </SheetContent>
      </Sheet>
      <ReservationSearchSheet
        open={searchOpen}
        onOpenChange={setSearchOpen}
        term={searchTerm}
        onTermChange={setSearchTerm}
        storeId={storeId}
        showStore={storeId === null}
        staff={!isPrivileged}
        onSelect={openSearchResult}
      />
      <PendingConfirmDialog
        open={cancelBlock !== null}
        pending={cancelBlockMutation.isPending}
        title="ブロックを取消しますか?"
        description={
          cancelBlock
            ? `${cancelBlock.titleSnapshot ?? "ブロック"}（${spanLabel(cancelBlock.startAt, cancelBlock.endAt)}）を取消します。この操作は元に戻せません。`
            : ""
        }
        confirmLabel="ブロックを取消す"
        pendingLabel="取消中..."
        destructive
        onOpenChange={() => setCancelBlock(null)}
        onConfirm={() => {
          if (!cancelBlock) return;
          cancelBlockMutation.mutate({ externalBlockId: cancelBlock.id }, { onSuccess: () => setCancelBlock(null) });
        }}
      />
      {memo && (
        <Dialog open onOpenChange={() => setOpenMemo(null)}>
          <DialogContent className="max-h-[85dvh] overflow-y-auto" onKeyDown={ignoreHeldEnter}>
            <DialogHeader>
              <DialogTitle className="leading-snug wrap-anywhere">{memo.title}</DialogTitle>
              <DialogDescription>
                {[stores.find((store) => store.id === memo.storeId)?.name, spanLabel(memo.startAt, memo.endAt)].filter(Boolean).join("、")}
              </DialogDescription>
            </DialogHeader>
            <p className="text-sm">
              Google カレンダーの予定です。取り込むときに予約などと重なっていたため、メモとして表示しています。この時間の枠は押さえていません。変えるときは、Google カレンダーで直してください。
            </p>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
