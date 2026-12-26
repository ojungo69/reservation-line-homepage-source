import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { addDays, formatJstDate } from "@/lib/timeline";
import type { ReservationSearchResponse } from "@/types/api";

export type ReservationSearchFilter = {
  from: string;
  to: string;
  storeId?: string;
  serviceId?: string;
  statuses?: string[];
  keyword?: string;
};

function buildSearchParams(filter: ReservationSearchFilter): string {
  const params = new URLSearchParams();
  params.set("from", filter.from);
  params.set("to", filter.to);
  if (filter.storeId) params.set("storeId", filter.storeId);
  if (filter.serviceId) params.set("serviceId", filter.serviceId);
  if (filter.statuses?.length) {
    for (const s of filter.statuses) params.append("status", s);
  }
  if (filter.keyword?.trim()) params.set("keyword", filter.keyword.trim());
  return params.toString();
}

export function useReservationSearch(filter: ReservationSearchFilter | null) {
  return useQuery({
    queryKey: ["reservations", "search", filter],
    queryFn: ({ signal }) =>
      api.get<ReservationSearchResponse>(
        `/api/admin/reservations/search?${buildSearchParams(filter!)}`,
        { signal },
      ),
    enabled: !!filter,
    staleTime: 30_000,
    // 開いたままの一覧にも、ほかの人の変更とお客様の予約を出す（予定表と同じ間隔）。
    // 一度も読めていない検索は繰り返さない。失敗の案内が 30 秒ごとに消えて、また出るため。
    refetchInterval: (query) => (query.state.data ? 30_000 : false),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
    placeholderData: (prev) => prev,
  });
}

// The calendar's search looks at 90 days around today (the API takes at most 92): the last two
// weeks, which staff look back at, and the next 75 days.
export const SEARCH_DAYS_BACK = 14;
export const SEARCH_DAYS_AHEAD = 75;

/**
 * 予定表の検索 (spec 008 T014b): the same API as 予約管理, by name, kana or phone number. The key holds the
 * term, so a newer term never shows an older term's rows, and the request is cancelled with its key.
 */
export function useCalendarReservationSearch(keyword: string, storeId: string | null) {
  const today = new Date();
  const filter: ReservationSearchFilter = {
    from: formatJstDate(addDays(today, -SEARCH_DAYS_BACK)),
    to: formatJstDate(addDays(today, SEARCH_DAYS_AHEAD)),
    storeId: storeId ?? undefined,
    keyword,
  };
  return useQuery({
    queryKey: ["reservations", "calendar-search", filter],
    queryFn: ({ signal }) =>
      api.get<ReservationSearchResponse>(`/api/admin/reservations/search?${buildSearchParams(filter)}`, { signal }),
    enabled: keyword.trim() !== "",
  });
}
