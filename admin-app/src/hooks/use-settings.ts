import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api-client";
import { trackSettingsFetch } from "@/lib/calendar-switch-state";
import type { SettingsResponse } from "@/types/api";

const settingsQueryOptions = (queryClient: QueryClient) => ({
  queryKey: ["settings"] as const,
  queryFn: ({ signal }: { signal?: AbortSignal }) =>
    trackSettingsFetch(queryClient, () => api.get<SettingsResponse>("/api/admin/settings", { signal }), signal),
  staleTime: 5 * 60_000,
});

export function useSettings({ live = false }: { live?: boolean } = {}) {
  const queryClient = useQueryClient();
  return useQuery({
    ...settingsQueryOptions(queryClient),
    ...(live ? {
      staleTime: 30_000,
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: "always" as const,
    } : {}),
  });
}

// GET /api/admin/settings は一度の取得で stores / services / staff / closures /
// reminderOffsets を全部返す。派生フックはこれを使って select だけ差し替える
// こと — queryKey / URL を各フックで書き直してキャッシュを分岐させない。
// schedule の live は observer 単位の頻度だけを変え、同じ cache を共有する。
export function useSettingsSelect<T>(select: (data: SettingsResponse) => T) {
  const queryClient = useQueryClient();
  return useQuery({ ...settingsQueryOptions(queryClient), select });
}
