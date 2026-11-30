import { useEffect, useLayoutEffect, useRef } from "react";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api-client";
import type { MonthCountsResponse } from "@/types/api";

// The same pace as the other days' reads (use-calendar-days.ts).
const REFRESH_MS = 120_000;

/** One 42-day month screen's counts (API-32), under "reservations" so a saved change refreshes them too. */
export function monthCountsQuery(range: Readonly<{ from: string; to: string }>, storeId: string | null) {
  const params = new URLSearchParams({ from: range.from, to: range.to });
  if (storeId) params.set("storeId", storeId);
  return queryOptions({
    queryKey: ["reservations", "month-counts", range.from, range.to, storeId ?? "all"],
    queryFn: ({ signal }) => api.get<MonthCountsResponse>(`/api/admin/reservations/month-counts?${params}`, { signal }),
    staleTime: REFRESH_MS,
    // shortcut: a save's ["reservations"] invalidation landing while a month's first counts read is still in flight joins that read (TanStack restarts only reads that already have data), so counts from before the save can stay until the 120 s poll or the next step; upgrade by cancelling no-data reads before the invalidation in one shared helper if staff see stale counts.
  });
}

/**
 * A month screen's counts. shown: read, and read again every 2 minutes. preview: a neighbouring
 * month, read ahead once (and again only after its login scope changes) and only watched after
 * that, so a swipe brings it in with its counts. off: only what the cache holds.
 * Another month's result is never given for this one: the key holds the range.
 */
export function useMonthCounts(
  range: Readonly<{ from: string; to: string }>,
  storeId: string | null,
  { mode, scope }: Readonly<{ mode: "shown" | "preview" | "off"; scope: string }>,
) {
  const client = useQueryClient();
  const options = monthCountsQuery(range, storeId);
  const query = useQuery({
    ...options,
    // 404 is the settled feature_disabled answer; other failures keep the client's own retry rule.
    retry: (failureCount, error) => {
      if (error instanceof ApiError && error.status === 404) return false;
      const base = client.getDefaultOptions().queries?.retry;
      if (typeof base === "function") return base(failureCount, error);
      return typeof base === "number" ? failureCount < base : (base ?? failureCount < 3);
    },
    enabled: mode === "shown",
    ...(mode === "shown" ? { refetchInterval: REFRESH_MS, refetchIntervalInBackground: false } : {}),
  });
  const { from, to } = range;
  useEffect(() => {
    if (mode === "preview") void client.prefetchQuery(monthCountsQuery({ from, to }, storeId));
  }, [client, mode, from, to, storeId, scope]);
  // A month coming into view (as use-calendar-days.ts does for days): a read ahead still on its
  // way may have been sent before a saved change, and its late answer would undo the change's
  // invalidation. It is dropped before the observer subscribes, and the month is read again even
  // when its cache looks fresh. A read the observer starts itself is joined, not repeated.
  const shownKey = mode === "shown" ? options.queryKey.join("|") : null;
  const shownBefore = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (shownKey !== null && shownKey !== shownBefore.current) {
      void client.cancelQueries({ queryKey: options.queryKey, exact: true });
    }
  }, [client, shownKey]);
  useEffect(() => {
    const comingIntoView = shownKey !== null && shownKey !== shownBefore.current;
    shownBefore.current = shownKey;
    if (comingIntoView) void client.invalidateQueries({ queryKey: options.queryKey, exact: true }, { cancelRefetch: false });
  }, [client, shownKey]);
  return {
    byDate: new Map((query.data?.days ?? []).map((day) => [day.date, day])),
    loading: query.isPending,
    failed: query.isError,
    // The month view is off for this deployment (404 feature_disabled): no retry will help.
    disabled: query.error instanceof ApiError && query.error.status === 404,
    stale: query.isError && query.data !== undefined,
    refetch: () => void query.refetch(),
  };
}

export type MonthCounts = ReturnType<typeof useMonthCounts>;
