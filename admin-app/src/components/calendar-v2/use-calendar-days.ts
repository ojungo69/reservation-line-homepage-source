import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { externalBlocksQuery } from "@/hooks/use-external-blocks";
import { reservationsQuery } from "@/hooks/use-reservations";
import { formatJstDate, toJstDate } from "@/lib/timeline";
import type { CalendarMemo, ExternalBlock, Reservation } from "@/types/api";

// The day list returns at most 200 rows and says nothing when it cut some off, so
// a full page may be missing bookings and is treated as capped (UX-21).
const RESERVATION_ROW_CAP = 200;
// Today changes while staff work; other days rarely do. Polling a week's other six
// days every 2 minutes instead of every 30 seconds cuts its background requests
// from 14 to about 5 per 30 seconds (battery, and the Worker's daily requests).
const OTHER_DAY_POLL_MS = 120_000;
const EMPTY_RESERVATIONS: readonly Reservation[] = [];
const EMPTY_BLOCKS: readonly ExternalBlock[] = [];
const EMPTY_MEMOS: readonly CalendarMemo[] = [];
const EMPTY_FAILED: readonly string[] = [];
// The periods beside the shown one, which a swipe brings into view (INT-11-06):
// read once ahead and kept for 2 minutes. Their observers only watch the cache,
// so nothing polls them or reads them again on focus or an invalidation; a step
// makes them the shown period, whose own queries read them again as they come
// into view.
// A login change empties them (LoginChangeReset), so they are read ahead again then.
const PREVIEW = { enabled: false } as const;

export type DayData = Readonly<{
  dateKey: string;
  reservations: readonly Reservation[];
  blocks: readonly ExternalBlock[];
  // Read with the blocks, and hold no time.
  memos: readonly CalendarMemo[];
  loading: boolean;
  // A read waits instead of running: TanStack Query pauses one while offline (and a retry while the tab is hidden).
  paused: boolean;
  // The sources whose last fetch failed, each as a first load (読み込み) or a
  // refresh of data already shown (更新), e.g. 予約の更新.
  failed: readonly string[];
  capped: boolean;
  // The list can show bookings while its separate Minimo rows are still loading.
  reservationsStatus: "pending" | "failed" | "capped" | "ready";
  // Bookings have been read, and are kept through a failed refresh: the way back from the chart waits for them.
  reservationsRead: boolean;
  // The older of the two fetch times; 0 before both have one.
  updatedAt: number;
  refetch: () => void;
}>;

function reservationsStatusOf(pending: boolean, failed: boolean, rows: number): DayData["reservationsStatus"] {
  if (pending) return "pending";
  if (failed) return "failed";
  return rows >= RESERVATION_ROW_CAP ? "capped" : "ready";
}

/**
 * Bookings and external blocks for each shown day, one day per request as today
 * (the same queries and cache as the current day view, no server change). With
 * preview, the days of a neighbouring period, read ahead for the login scope: see PREVIEW.
 */
export function useCalendarDays(dayKeys: readonly string[], { preview = false, scope = "" } = {}): DayData[] {
  const client = useQueryClient();
  const todayKey = formatJstDate(new Date());
  // A day that comes into view is read again even when its cache is fresh: it
  // may have been read ahead before a change made elsewhere (INT-11-06).
  const shownBefore = useRef<ReadonlySet<string>>(new Set());
  const poll = (dateKey: string) => {
    if (preview) return PREVIEW;
    const reread = shownBefore.current.has(dateKey) ? {} : { refetchOnMount: "always" as const };
    return { ...reread, ...(dateKey === todayKey ? {} : { refetchInterval: OTHER_DAY_POLL_MS }) };
  };
  const reservations = useQueries({ queries: dayKeys.map((dateKey) => ({ ...reservationsQuery(dateKey), ...poll(dateKey) })) });
  const blocks = useQueries({ queries: dayKeys.map((dateKey) => ({ ...externalBlocksQuery(dateKey, preview), ...poll(dateKey) })) });
  // Each day is read ahead once when it comes next door (with the usual retry),
  // and not again while it stays there.
  const keys = dayKeys.join(" ");
  // A read ahead still on its way may have been sent before a change: its late
  // answer would undo the change's invalidation, and the day's first read would
  // join it. A day coming into view drops it, before its observers subscribe.
  useLayoutEffect(() => {
    if (preview) return;
    for (const dateKey of keys ? keys.split(" ") : []) {
      if (shownBefore.current.has(dateKey)) continue;
      void client.cancelQueries({ queryKey: reservationsQuery(dateKey).queryKey, exact: true });
      void client.cancelQueries({ queryKey: externalBlocksQuery(dateKey).queryKey, exact: true });
    }
  }, [client, keys, preview]);
  useEffect(() => {
    if (!preview) shownBefore.current = new Set(keys ? keys.split(" ") : []);
  }, [keys, preview]);
  const readAhead = useRef(new Set<string>());
  const readFor = useRef(scope);
  useEffect(() => {
    if (!preview) return;
    // A new login: the shell's reset (a layout effect, so before this one) emptied what was read ahead.
    if (readFor.current !== scope) readAhead.current = new Set();
    readFor.current = scope;
    const near = keys ? keys.split(" ") : [];
    for (const dateKey of near) {
      if (readAhead.current.has(dateKey)) continue;
      void client.prefetchQuery({ ...reservationsQuery(dateKey), staleTime: OTHER_DAY_POLL_MS });
      void client.prefetchQuery({ ...externalBlocksQuery(dateKey, true), staleTime: OTHER_DAY_POLL_MS });
    }
    readAhead.current = new Set(near);
  }, [client, keys, preview, scope]);
  const cacheScopeRef = useRef(scope);
  const refetchersRef = useRef(new Map<string, () => void>());
  const latestRefetchRef = useRef(new Map<string, () => void>());
  const dayCacheRef = useRef(new Map<string, DayData>());
  const daysArrayRef = useRef<DayData[]>([]);
  if (cacheScopeRef.current !== scope) {
    cacheScopeRef.current = scope;
    refetchersRef.current.clear();
    latestRefetchRef.current.clear();
    dayCacheRef.current.clear();
    daysArrayRef.current = [];
  }
  const refetchFor = useCallback((dateKey: string) => {
    const map = refetchersRef.current;
    let fn = map.get(dateKey);
    if (!fn) {
      fn = () => {
        // Updated on every render below to target the active useQueries entries.
        latestRefetchRef.current.get(dateKey)?.();
      };
      map.set(dateKey, fn);
    }
    return fn;
  }, []);

  const nextDays = dayKeys.map((dateKey, index) => {
    const bookings = reservations[index];
    const others = blocks[index];
    latestRefetchRef.current.set(dateKey, () => {
      void bookings.refetch();
      void others.refetch();
    });
    const rows = bookings.data?.ok ? bookings.data.reservations : EMPTY_RESERVATIONS;
    const blockRows = others.data?.ok ? others.data.externalBlocks : EMPTY_BLOCKS;
    const memos = (others.data?.ok && others.data.memos) || EMPTY_MEMOS;
    const loading = bookings.isPending || others.isPending;
    // Per query: a paused refetch of data already held must not read as an unreadable day next to a query still pending.
    const paused = (bookings.isPending && bookings.isPaused) || (others.isPending && others.isPaused);
    const failedParts = [
      bookings.isError && `予約の${bookings.data ? "更新" : "読み込み"}`,
      others.isError && `ブロックの${others.data ? "更新" : "読み込み"}`,
    ].filter((name): name is string => Boolean(name));
    const failed = failedParts.length === 0 ? EMPTY_FAILED : failedParts;
    const capped = rows.length >= RESERVATION_ROW_CAP || Boolean(others.data?.ok && others.data.truncated);
    const reservationsStatus = reservationsStatusOf(bookings.isPending, bookings.isError, rows.length);
    const reservationsRead = bookings.data !== undefined;
    const updatedAt = bookings.dataUpdatedAt > 0 && others.dataUpdatedAt > 0 ? Math.min(bookings.dataUpdatedAt, others.dataUpdatedAt) : 0;
    const refetch = refetchFor(dateKey);
    const prev = dayCacheRef.current.get(dateKey);
    if (
      prev &&
      prev.reservations === rows &&
      prev.blocks === blockRows &&
      prev.memos === memos &&
      prev.loading === loading &&
      prev.paused === paused &&
      prev.capped === capped &&
      prev.reservationsStatus === reservationsStatus &&
      prev.reservationsRead === reservationsRead &&
      prev.updatedAt === updatedAt &&
      prev.refetch === refetch &&
      prev.failed.length === failed.length &&
      prev.failed.every((item, i) => item === failed[i])
    ) {
      return prev;
    }
    const day: DayData = {
      dateKey,
      reservations: rows,
      blocks: blockRows,
      memos,
      loading,
      paused,
      failed,
      capped,
      reservationsStatus,
      reservationsRead,
      updatedAt,
      refetch,
    };
    dayCacheRef.current.set(dateKey, day);
    return day;
  });
  // Prune days outside the active window so React Query can release unreferenced day slices.
  const activeDayKeys = new Set(dayKeys);
  for (const cachedKey of dayCacheRef.current.keys()) {
    if (!activeDayKeys.has(cachedKey)) {
      dayCacheRef.current.delete(cachedKey);
      refetchersRef.current.delete(cachedKey);
      latestRefetchRef.current.delete(cachedKey);
    }
  }
  const prevArray = daysArrayRef.current;
  if (prevArray.length === nextDays.length && prevArray.every((day, index) => day === nextDays[index])) {
    return prevArray;
  }
  daysArrayRef.current = nextDays;
  return nextDays;
}

/**
 * The shown date and the current time. A device left open on today moves on to
 * the next day after JST midnight (also after waking up); a day picked by hand
 * stays until today is picked again, as in the current calendar. start: the day
 * brought back from the chart, which stays the same way.
 */
export function useCalendarDate(start?: Date) {
  const [shownDate, setShownDate] = useState(() => start ?? new Date());
  const [now, setNow] = useState(() => new Date());
  const followToday = useRef(!start || formatJstDate(start) === formatJstDate(new Date()));
  const setDate = useCallback((next: Date) => {
    followToday.current = formatJstDate(next) === formatJstDate(new Date());
    setShownDate(next);
  }, []);

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== "visible") return;
      const next = new Date();
      setNow((prev) => {
        const prevJst = toJstDate(prev);
        const nextJst = toJstDate(next);
        return prevJst.getUTCFullYear() === nextJst.getUTCFullYear() &&
          prevJst.getUTCMonth() === nextJst.getUTCMonth() &&
          prevJst.getUTCDate() === nextJst.getUTCDate() &&
          prevJst.getUTCHours() === nextJst.getUTCHours() &&
          prevJst.getUTCMinutes() === nextJst.getUTCMinutes()
          ? prev
          : next;
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") tick();
    };
    const timer = window.setInterval(tick, 30_000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const todayKey = formatJstDate(now);
  const seenToday = useRef(todayKey);
  useEffect(() => {
    if (seenToday.current === todayKey) return;
    seenToday.current = todayKey;
    if (followToday.current) setShownDate(now);
  }, [todayKey, now]);

  return { date: shownDate, setDate, now };
}
