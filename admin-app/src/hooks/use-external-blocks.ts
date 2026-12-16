import { queryOptions, useQuery, useMutation, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api-client";
import { showErrorToast } from "@/lib/error-messages";
import type {
  ExternalBlocksResponse,
  ExternalBlockCreateRequest,
  ExternalBlockActionResponse,
} from "@/types/api";

const EXTERNAL_BLOCKS_KEY = ["external-blocks"] as const;

// The device expects ordered label requests. Only the completion signal is shared across days.
let labelsIdle = Promise.resolve();
const LABEL_BUDGET_MS = 3_000;

async function readLabels(url: string, signal: AbortSignal, deadline: number) {
  if (signal.aborted) throw signal.reason;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  const request = new AbortController();
  const abort = () => request.abort(signal.reason);
  const timer = setTimeout(abort, remaining);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await api.get<ExternalBlocksResponse>(`${url}&minimoLabels=1`, { signal: request.signal });
  } catch (error) {
    if (signal.aborted || (error instanceof ApiError && (error.status === 401 || error.status === 403))) throw error;
    return;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

// A refetch error keeps the old day available, including during retries. Its optional
// labels no longer have a current authorization check. Keep the original freshness time.
function clearStaleLabels(client: QueryClient, key: QueryKey) {
  const state = client.getQueryState<ExternalBlocksResponse>(key);
  if (!state?.data?.ok || !state.data.externalBlocks.some(b => b.minimoLabel)) return;
  const externalBlocks = state.data.externalBlocks.map(({ minimoLabel: _label, ...block }) => block);
  client.setQueryData<ExternalBlocksResponse>(key, { ...state.data, externalBlocks }, { updatedAt: state.dataUpdatedAt });
}

// 1 日分の外部ブロックの取得定義。新しい予定表 (specs/008) は週の 7 日を日ごとに
// 取る: 期間で 1 本にすると全店舗の週で上限 (200 件) に届きやすく、日表示と
// キャッシュも共有できないため。
export function externalBlocksQuery(dateKey: string, preview = false) {
  const params = new URLSearchParams({ from: dateKey, to: dateKey, status: "active" });
  const url = `/api/admin/external-blocks?${params}`;
  return queryOptions({
    queryKey: [...EXTERNAL_BLOCKS_KEY, dateKey],
    queryFn: async ({ client, queryKey, signal }) => {
      try {
        const base = await api.get<ExternalBlocksResponse>(url, { signal });
        if (preview || !base.ok || !base.externalBlocks.some(b => b.source === "minimo" && b.status === "active")) return base;
        const deadline = Date.now() + LABEL_BUDGET_MS;
        const next = labelsIdle.then(() => readLabels(url, signal, deadline));
        labelsIdle = next.then(() => undefined, () => undefined);
        // The newer day can include a move or cancellation. Never graft labels onto stale rows.
        return (await next) ?? base;
      } catch (error) {
        if (!signal.aborted) clearStaleLabels(client, queryKey);
        throw error;
      }
    },
    staleTime: 30_000,
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
  });
}

export function useExternalBlocks(dateKey: string) {
  return useQuery(externalBlocksQuery(dateKey));
}

export function useExternalBlockCreate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: ExternalBlockCreateRequest) =>
      api.post<ExternalBlockActionResponse>("/api/admin/external-blocks", req),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: EXTERNAL_BLOCKS_KEY });
      // ブロックはスロットを占有するため空き状況にも影響する。
      qc.invalidateQueries({ queryKey: ["reservations"] });
      toast.success("ブロックを作成しました");
    },
    onError: (err) => showErrorToast(err, "ブロックの作成に失敗しました"),
  });
}

export function useExternalBlockCancel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      externalBlockId,
      reason,
    }: {
      externalBlockId: string;
      reason?: string;
    }) =>
      api.post<ExternalBlockActionResponse>(
        `/api/admin/external-blocks/${externalBlockId}/cancel`,
        {
          idempotencyKey: crypto.randomUUID(),
          ...(reason?.trim() ? { reason: reason.trim() } : {}),
        },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: EXTERNAL_BLOCKS_KEY });
      qc.invalidateQueries({ queryKey: ["reservations"] });
      toast.success("ブロックを解除しました");
    },
    onError: (err) => showErrorToast(err, "ブロックの解除に失敗しました"),
  });
}
