import type { PropsWithChildren } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient as createClient } from "@/test-utils/query-client";
import { mocks } from "@/test-utils/hook-mocks";
import { ApiError } from "@/lib/api-client";
import { useAuditLogs } from "./use-audit-logs";
import { useAuth } from "./use-auth";
import {
  externalBlocksQuery,
  useExternalBlockCancel,
  useExternalBlockCreate,
  useExternalBlocks,
} from "./use-external-blocks";
import { useReservationSearch } from "./use-reservation-search";
import {
  useStoreLoginRevoke,
  useStoreLogins,
  useStoreLoginUpsert,
} from "./use-store-logins";
import {
  AuthContext,
  type AuthContextValue,
} from "@/providers/auth-context";


const auth: AuthContextValue = {
  user: {
    email: "owner@example.com",
    role: "owner",
    staffMemberId: null,
    storeId: null,
  },
  isPrivileged: true,
  vapidPublicKey: "",
};

const createWrapper = (
  client: QueryClient,
  authValue: AuthContextValue | null = auth,
) =>
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>
        {authValue ? (
          <AuthContext.Provider value={authValue}>
            {children}
          </AuthContext.Provider>
        ) : (
          children
        )}
      </QueryClientProvider>
    );
  };

type MutationResult = {
  mutateAsync: (variables: unknown) => Promise<unknown>;
};

const renderMutation = (
  useHook: () => unknown,
  client: QueryClient,
) =>
  renderHook(() => useHook() as MutationResult, {
    wrapper: createWrapper(client),
  });

const mutationCases = [
  {
    name: "external block create",
    useHook: useExternalBlockCreate,
    method: "post",
    variables: {
      idempotencyKey: "block-key",
      storeId: "store-1",
      resourceId: "resource-1",
      startAt: "2026-08-01T01:00:00.000Z",
      endAt: "2026-08-01T02:00:00.000Z",
      title: "社内会議",
    },
    call: [
      "/api/admin/external-blocks",
      {
        idempotencyKey: "block-key",
        storeId: "store-1",
        resourceId: "resource-1",
        startAt: "2026-08-01T01:00:00.000Z",
        endAt: "2026-08-01T02:00:00.000Z",
        title: "社内会議",
      },
    ],
    invalidates: [["external-blocks"], ["reservations"]],
    success: "ブロックを作成しました",
    error: "ブロックの作成に失敗しました",
  },
  {
    name: "external block cancel with reason",
    useHook: useExternalBlockCancel,
    method: "post",
    variables: {
      externalBlockId: "block-1",
      reason: "  予定変更  ",
    },
    call: [
      "/api/admin/external-blocks/block-1/cancel",
      {
        idempotencyKey: "00000000-0000-4000-8000-000000000003",
        reason: "予定変更",
      },
    ],
    invalidates: [["external-blocks"], ["reservations"]],
    success: "ブロックを解除しました",
    error: "ブロックの解除に失敗しました",
  },
  {
    name: "external block cancel without reason",
    useHook: useExternalBlockCancel,
    method: "post",
    variables: {
      externalBlockId: "block-1",
      reason: "   ",
    },
    call: [
      "/api/admin/external-blocks/block-1/cancel",
      {
        idempotencyKey: "00000000-0000-4000-8000-000000000003",
      },
    ],
    invalidates: [["external-blocks"], ["reservations"]],
    success: "ブロックを解除しました",
    error: "ブロックの解除に失敗しました",
  },
  {
    name: "store login upsert",
    useHook: useStoreLoginUpsert,
    method: "post",
    variables: {
      storeId: "store-1",
      email: "staff@example.com",
      role: "staff",
      idempotencyKey: "login-key",
    },
    call: [
      "/api/admin/store-logins",
      {
        storeId: "store-1",
        email: "staff@example.com",
        role: "staff",
        idempotencyKey: "login-key",
      },
    ],
    invalidates: [["store-logins"]],
    success: "店舗ログインを設定しました",
    error: "店舗ログインの設定に失敗しました",
  },
  {
    name: "store login revoke",
    useHook: useStoreLoginRevoke,
    method: "delete",
    variables: "store-1",
    call: ["/api/admin/store-logins/store-1"],
    invalidates: [["store-logins"]],
    success: "店舗ログインを無効化しました",
    error: "無効化に失敗しました",
  },
] as const;

describe("reservation and audit search queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("gates a null reservation filter without calling the API", () => {
    const client = createClient();
    renderHook(() => useReservationSearch(null), {
      wrapper: createWrapper(client),
    });

    expect(mocks.api.get).not.toHaveBeenCalled();
    expect(
      client.getQueryState(["reservations", "search", null])
        ?.fetchStatus,
    ).toBe("idle");
  });

  it("serializes every reservation search filter and repeated status exactly", async () => {
    const filter = {
      from: "2026-07-01",
      to: "2026-07-31",
      storeId: "store/1",
      serviceId: "service 1",
      statuses: ["confirmed", "pending_approval"],
      keyword: "  山田 花子  ",
    };
    const response = { ok: true, reservations: [], total: 0 };
    mocks.api.get.mockResolvedValue(response);
    const client = createClient();

    const { result } = renderHook(
      () => useReservationSearch(filter),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.data).toBe(response));
    const qs =
      "from=2026-07-01&to=2026-07-31&storeId=store%2F1&serviceId=service+1&status=confirmed&status=pending_approval&keyword=%E5%B1%B1%E7%94%B0+%E8%8A%B1%E5%AD%90";
    expect(mocks.api.get).toHaveBeenCalledWith(
      `/api/admin/reservations/search?${qs}`,
      { signal: expect.any(AbortSignal) },
    );
    expect(
      client.getQueryCache().find({
        queryKey: ["reservations", "search", filter],
        exact: true,
      }),
    ).toBeDefined();
  });

  it("一度も読めていない予約一覧は、失敗の案内を残して繰り返さない", async () => {
    mocks.api.get.mockRejectedValue(new Error("offline"));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { result } = renderHook(
        () => useReservationSearch({ from: "2026-07-01", to: "2026-07-31" }),
        { wrapper: createWrapper(createClient()) },
      );
      await waitFor(() => expect(result.current.isError).toBe(true));
      const calls = mocks.api.get.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(mocks.api.get).toHaveBeenCalledTimes(calls);
      expect(result.current.isError).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("開いたままの予約一覧を 30 秒ごとと、画面に戻ったときに読み直す", async () => {
    mocks.api.get.mockResolvedValue({ ok: true, reservations: [], total: 0 });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { result } = renderHook(
        // 展開して全部の項目を読む。読まない項目（isError）だけが変わっても、描き直されないため。
        () => ({ ...useReservationSearch({ from: "2026-07-01", to: "2026-07-31" }) }),
        { wrapper: createWrapper(createClient()) },
      );
      await waitFor(() => expect(result.current.data).toBeDefined());
      const calls = mocks.api.get.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(mocks.api.get).toHaveBeenCalledTimes(calls + 1);
      await act(async () => { window.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(100); });
      expect(mocks.api.get).toHaveBeenCalledTimes(calls + 2);
      // 読み直しに失敗しても止めない。次に読めたときに、承認・却下がまた使える。
      mocks.api.get.mockRejectedValue(new Error("offline"));
      await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
      expect(result.current.isError).toBe(true);
      mocks.api.get.mockResolvedValue({ ok: true, reservations: [], total: 0 });
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(result.current.isError).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits optional reservation filters and keeps previous data while the filter changes", async () => {
    const firstFilter = {
      from: "2026-07-01",
      to: "2026-07-31",
    };
    const nextFilter = {
      from: "2026-08-01",
      to: "2026-08-31",
      statuses: [] as string[],
      keyword: "   ",
    };
    const response = { ok: true, reservations: [], total: 0 };
    const pending = new Promise<never>(() => undefined);
    mocks.api.get
      .mockResolvedValueOnce(response)
      .mockImplementation(() => pending);
    const client = createClient();

    const { result, rerender } = renderHook(
      ({ filter }) => useReservationSearch(filter),
      {
        initialProps: { filter: firstFilter },
        wrapper: createWrapper(client),
      },
    );
    await waitFor(() => expect(result.current.data).toBe(response));

    rerender({ filter: nextFilter });
    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.data).toBe(response);
    expect(mocks.api.get).toHaveBeenLastCalledWith(
      "/api/admin/reservations/search?from=2026-08-01&to=2026-08-31",
      { signal: expect.any(AbortSignal) },
    );
  });

  it("serializes audit filters and trims the keyword", async () => {
    const filter = {
      from: "2026-07-01",
      to: "2026-07-31",
      actorType: "staff",
      keyword: "  山田  ",
    };
    const response = { ok: true, logs: [], total: 0 };
    mocks.api.get.mockResolvedValue(response);
    const client = createClient();

    const { result } = renderHook(() => useAuditLogs(filter), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => expect(result.current.data).toBe(response));
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/audit-logs?from=2026-07-01&to=2026-07-31&actorType=staff&keyword=%E5%B1%B1%E7%94%B0",
    );
    expect(
      client.getQueryCache().find({
        queryKey: ["audit-logs", filter],
        exact: true,
      }),
    ).toBeDefined();
  });

  it("uses the audit base URL for an empty filter and keeps prior data on filter changes", async () => {
    const response = { ok: true, logs: [], total: 0 };
    const pending = new Promise<never>(() => undefined);
    mocks.api.get
      .mockResolvedValueOnce(response)
      .mockImplementation(() => pending);
    const client = createClient();

    const { result, rerender } = renderHook(
      ({ filter }) => useAuditLogs(filter),
      {
        initialProps: { filter: {} },
        wrapper: createWrapper(client),
      },
    );
    await waitFor(() => expect(result.current.data).toBe(response));
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/audit-logs",
    );

    rerender({ filter: { keyword: "記録" } });
    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.data).toBe(response);
  });
});

describe("external block and store-login queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("requests active blocks for the viewed JST day and keeps each day in a separate cache", async () => {
    const response = { ok: true, externalBlocks: [] };
    mocks.api.get.mockResolvedValue(response);
    const client = createClient();
    const { result, rerender } = renderHook(({ date }) => useExternalBlocks(date), {
      initialProps: { date: "2026-07-24" },
      wrapper: createWrapper(client),
    });

    await waitFor(() => expect(result.current.data).toBe(response));
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/external-blocks?from=2026-07-24&to=2026-07-24&status=active",
      { signal: expect.any(AbortSignal) },
    );
    expect(
      client.getQueryCache().find({
        queryKey: ["external-blocks", "2026-07-24"],
        exact: true,
      }),
    ).toBeDefined();

    rerender({ date: "2026-07-25" });
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/external-blocks?from=2026-07-25&to=2026-07-25&status=active",
      { signal: expect.any(AbortSignal) },
    ));
    expect(client.getQueryData(["external-blocks", "2026-07-24"])).toBe(response);
    await waitFor(() => expect(client.getQueryData(["external-blocks", "2026-07-25"])).toBe(response));
  });

  it("selects store-logins from the store-logins response", async () => {
    const storeLogin = {
      storeId: "store-1",
      storeName: "銀座店",
      email: "staff@example.com",
      role: "staff",
      status: "active",
      lastSeenAt: "2026-07-24T00:00:00Z",
      attention: null,
      canConfigure: true,
    };
    mocks.api.get.mockResolvedValue({
      ok: true,
      storeLogins: [storeLogin],
    });
    const client = createClient();
    const { result } = renderHook(() => useStoreLogins(), {
      wrapper: createWrapper(client),
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current).toEqual({
      storeLogins: [storeLogin],
      isPending: false,
      isError: false,
    });
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/store-logins",
    );
    expect(
      client.getQueryCache().find({
        queryKey: ["store-logins"],
        exact: true,
      }),
    ).toBeDefined();
  });
});

describe("useAuth", () => {
  it("returns the exact AuthContext value", () => {
    const client = createClient();
    const { result } = renderHook(() => useAuth(), {
      wrapper: createWrapper(client),
    });
    expect(result.current).toBe(auth);
  });

  it("requires an AuthProvider", () => {
    const client = createClient();
    expect(() =>
      renderHook(() => useAuth(), {
        wrapper: createWrapper(client, null),
      }),
    ).toThrow("useAuth must be inside AuthProvider");
  });
});

describe("Minimo labels for visible days", () => {
  const day = "2026-07-24";
  const nextDay = "2026-07-25";
  const raw = { ok: true, externalBlocks: [{ id: "one", status: "active", source: "minimo" }], truncated: false };
  const labelled = { ...raw, externalBlocks: [{ ...raw.externalBlocks[0], minimoLabel: { menu: "カット" } }] };
  const suffix = "&minimoLabels=1";
  beforeEach(() => { mocks.api.get.mockReset(); });

  it("shares a read per day, keeps base reads parallel and serializes only label requests", async () => {
    const client = createClient();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const changed = { ok: true, externalBlocks: [], truncated: true };
    mocks.api.get.mockImplementation(async (url: string) => {
      if (!url.endsWith(suffix)) return raw;
      if (url.includes(nextDay)) return changed;
      await gate;
      return labelled;
    });
    const first = client.fetchQuery(externalBlocksQuery(day));
    const repeat = client.fetchQuery(externalBlocksQuery(day));
    const next = client.fetchQuery(externalBlocksQuery(nextDay));
    try {
      await waitFor(() => expect(mocks.api.get.mock.calls.map(([url]) => url)).toEqual([
        `/api/admin/external-blocks?from=${day}&to=${day}&status=active`,
        `/api/admin/external-blocks?from=${nextDay}&to=${nextDay}&status=active`,
        `/api/admin/external-blocks?from=${day}&to=${day}&status=active${suffix}`,
      ]));
    } finally {
      release();
    }
    expect(await Promise.all([first, repeat, next])).toEqual([labelled, labelled, changed]);
    expect(mocks.api.get).toHaveBeenCalledTimes(4);
  });

  it("never requests labels for cancelled or manually entered blocks", async () => {
    mocks.api.get.mockResolvedValue({ ok: true, externalBlocks: [
      { source: "minimo", status: "cancelled" }, { source: "google_calendar", status: "active" },
    ] });
    await createClient().fetchQuery(externalBlocksQuery(day));
    expect(mocks.api.get).toHaveBeenCalledOnce();
  });

  it("keeps the base list after a failed lookup and still reads the next day", async () => {
    const client = createClient();
    mocks.api.get.mockResolvedValueOnce(raw).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(raw).mockResolvedValueOnce(labelled);
    expect(await client.fetchQuery(externalBlocksQuery(day))).toEqual(raw);
    expect(await client.fetchQuery(externalBlocksQuery(nextDay))).toEqual(labelled);
  });

  it.each([401, 403])("does not turn a %i label failure into a successful list", async (status) => {
    const error = new ApiError(status, null);
    mocks.api.get.mockResolvedValueOnce(raw).mockRejectedValueOnce(error);
    await expect(createClient().fetchQuery(externalBlocksQuery(day))).rejects.toBe(error);
  });

  it.each([
    ["base", new ApiError(401, null)], ["labels", new ApiError(403, null)], ["base", new Error("offline")],
  ] as const)("drops previous names and menus after a %s refetch error, preserving the block and its age (%s)", async (step, error) => {
    const client = createClient();
    const query = externalBlocksQuery(day);
    mocks.api.get.mockResolvedValueOnce(raw).mockResolvedValueOnce(labelled);
    expect(await client.fetchQuery(query)).toEqual(labelled);
    const first = client.getQueryState(query.queryKey)!;
    client.setQueryData(query.queryKey, first.data, { updatedAt: 123 });
    if (step === "labels") mocks.api.get.mockResolvedValueOnce(raw);
    mocks.api.get.mockRejectedValueOnce(error);
    await expect(client.fetchQuery(query)).rejects.toBe(error);
    const failed = client.getQueryState(query.queryKey)!;
    expect(failed.data).toEqual(raw);
    expect(failed.dataUpdatedAt).toBe(123);
    expect(failed.error).toBe(error);
    expect(failed.status).toBe("error");
  });

  it("removes labels before a retry and reuses the repaired list if the retry also fails", async () => {
    const client = createClient();
    const query = { ...externalBlocksQuery(day), staleTime: 0 };
    mocks.api.get.mockResolvedValueOnce(raw).mockResolvedValueOnce(labelled);
    await client.fetchQuery(query);
    let beforeRetry;
    const offline = new Error("offline");
    mocks.api.get.mockRejectedValueOnce(offline).mockImplementationOnce(async () => {
      beforeRetry = client.getQueryData(query.queryKey);
      throw offline;
    });
    await expect(client.fetchQuery({ ...query, retry: 1, retryDelay: 0 })).rejects.toBe(offline);
    expect(beforeRetry).toEqual(raw);
    expect(client.getQueryData(query.queryKey)).toBe(beforeRetry);
  });

  it("aborts in-flight enrichment and skips a cancelled day waiting in the queue", async () => {
    const client = createClient();
    const stopped = vi.fn();
    mocks.api.get.mockImplementation((url: string, { signal }: { signal: AbortSignal }) => {
      if (!url.endsWith(suffix)) return raw;
      return new Promise((_, reject) => signal.addEventListener("abort", () => {
        stopped();
        reject(signal.reason);
      }));
    });
    const reads = Promise.allSettled([day, nextDay].map(date => client.fetchQuery(externalBlocksQuery(date))));
    await waitFor(() => expect(mocks.api.get).toHaveBeenCalledTimes(3));
    await client.cancelQueries({ queryKey: ["external-blocks"] });
    expect((await reads).map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(stopped).toHaveBeenCalledOnce();
    expect(mocks.api.get).toHaveBeenCalledTimes(3);
  });

  it("limits time spent waiting for labels across the whole week", async () => {
    vi.useFakeTimers();
    try {
      const client = createClient();
      mocks.api.get.mockImplementation((url: string, { signal }: { signal: AbortSignal }) =>
        url.endsWith(suffix) ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))) : raw);
      const reads = [day, nextDay].map(date => client.fetchQuery(externalBlocksQuery(date)));
      await vi.advanceTimersByTimeAsync(3_001);
      expect(await Promise.all(reads)).toEqual([raw, raw]);
      expect(mocks.api.get).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("admin mutations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
      "00000000-0000-4000-8000-000000000003",
    );
  });

  it.each(mutationCases)(
    "$name sends the exact request and invalidates every affected key",
    async (testCase) => {
      mocks.api[testCase.method].mockResolvedValue({ ok: true });
      const client = createClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderMutation(testCase.useHook, client);

      await act(async () => {
        await result.current.mutateAsync(testCase.variables);
      });

      expect(mocks.api[testCase.method]).toHaveBeenCalledWith(
        ...testCase.call,
      );
      expect(
        invalidate.mock.calls.map(
          ([filters]) =>
            (filters as { queryKey?: readonly unknown[] }).queryKey,
        ),
      ).toEqual(testCase.invalidates);
      expect(mocks.toast.success).toHaveBeenCalledWith(testCase.success);
      expect(mocks.showErrorToast).not.toHaveBeenCalled();
    },
  );

  it.each(mutationCases)(
    "$name reports its configured error without invalidating success caches",
    async (testCase) => {
      const error = new Error(`${testCase.name} failed`);
      mocks.api[testCase.method].mockRejectedValue(error);
      const client = createClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      const { result } = renderMutation(testCase.useHook, client);

      await act(async () => {
        await expect(
          result.current.mutateAsync(testCase.variables),
        ).rejects.toBe(error);
      });

      expect(mocks.showErrorToast).toHaveBeenCalledWith(
        error,
        testCase.error,
      );
      expect(invalidate).not.toHaveBeenCalled();
      expect(mocks.toast.success).not.toHaveBeenCalled();
    },
  );
});
