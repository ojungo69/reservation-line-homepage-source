import type { PropsWithChildren } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient as createClient } from "@/test-utils/query-client";
import { mocks } from "@/test-utils/hook-mocks";
import { ApiError } from "@/lib/api-client";
import {
  useAddCustomerVisit,
  useCreateCustomer,
  useCustomerArchiveAction,
  useCustomerBlockAction,
  useCustomerDelete,
  useCustomerDetail,
  useCustomerList,
  useCustomerMemoUpdate,
  useCustomerReferrerUpdate,
  useCustomerReservationsPage,
  useCustomerMerge,
  useCustomerPhoneMatch,
  useCustomerProfileUpdate,
  useCustomerSearch,
  useDeleteCustomerVisit,
  useMergeCandidates,
  useUpdateCustomerVisit,
  useVisitNotesUpdate,
} from "./use-customers";
import {
  AuthContext,
  type AuthContextValue,
} from "@/providers/auth-context";


const ownerAuth: AuthContextValue = {
  user: {
    email: "owner@example.com",
    role: "owner",
    staffMemberId: null,
    storeId: null,
  },
  isPrivileged: true,
  vapidPublicKey: "",
};

const staffAuth: AuthContextValue = {
  user: {
    email: "staff@example.com",
    role: "staff",
    staffMemberId: "staff-1",
    storeId: "store-1",
  },
  isPrivileged: false,
  vapidPublicKey: "",
};

const createWrapper = (
  client: QueryClient,
  auth: AuthContextValue = ownerAuth,
) =>
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>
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
    name: "顧客メモ更新",
    useHook: useCustomerMemoUpdate,
    method: "put",
    variables: { customerId: "customer-1", memo: null, expectedMemo: "元のメモ" },
    call: ["/api/admin/customers/customer-1/memo", { memo: null, expectedMemo: "元のメモ" }],
    // 顧客メモは予約詳細の「顧客情報」にも出るので reservations も無効化する。
    invalidates: [["customers"], ["reservations"]],
    success: "顧客メモを保存しました",
    error: "顧客メモの保存に失敗しました",
  },
  {
    name: "紹介者更新",
    useHook: useCustomerReferrerUpdate,
    method: "put",
    variables: { customerId: "customer-1", referrerName: "紹介 花子", expectedReferrerName: null },
    call: ["/api/admin/customers/customer-1/referrer", { referrerName: "紹介 花子", expectedReferrerName: null }],
    invalidates: [["customers"]],
    success: "紹介者を保存しました",
    error: "紹介者の保存に失敗しました",
  },
  {
    name: "顧客プロフィール更新",
    useHook: useCustomerProfileUpdate,
    method: "patch",
    variables: {
      customerId: "customer-1",
      displayName: "山田 花子",
      phone: null,
    },
    call: [
      "/api/admin/customers/customer-1/profile",
      { displayName: "山田 花子", phone: null },
    ],
    invalidates: [["customers"], ["reservations"]],
    success: "顧客情報を更新しました",
    error: "顧客情報の更新に失敗しました",
  },
  {
    name: "顧客ブロック",
    useHook: useCustomerBlockAction,
    method: "post",
    variables: { customerId: "customer-1", action: "block" },
    call: [
      "/api/admin/customers/customer-1/block",
      {
        idempotencyKey: "00000000-0000-4000-8000-000000000001",
        reason: "",
      },
    ],
    invalidates: [["customers"]],
    success: "ブロックしました",
    error: "ブロックに失敗しました",
  },
  {
    name: "顧客ブロック解除",
    useHook: useCustomerBlockAction,
    method: "post",
    variables: { customerId: "customer-1", action: "unblock" },
    call: [
      "/api/admin/customers/customer-1/unblock",
      {
        idempotencyKey: "00000000-0000-4000-8000-000000000001",
        reason: "",
      },
    ],
    invalidates: [["customers"]],
    success: "ブロック解除しました",
    error: "ブロック解除に失敗しました",
  },
  {
    name: "顧客統合",
    useHook: useCustomerMerge,
    method: "post",
    variables: { sourceId: "customer-1", targetId: "customer-2" },
    call: [
      "/api/admin/customers/customer-1/merge",
      { targetId: "customer-2" },
    ],
    invalidates: [["customers"], ["reservations"]],
    success: "顧客を統合しました",
    error: "顧客の統合に失敗しました",
  },
  {
    name: "施術メモ更新",
    useHook: useVisitNotesUpdate,
    method: "put",
    variables: {
      customerId: "customer-1",
      visitId: "visit-1",
      treatmentNotes: "保湿",
      expectedTreatmentNotes: null,
    },
    call: [
      "/api/admin/customers/customer-1/visits/visit-1/notes",
      { treatmentNotes: "保湿", expectedTreatmentNotes: null },
    ],
    invalidates: [["customers"], ["reservations"]],
    success: "施術メモを保存しました",
    error: "施術メモの保存に失敗しました",
  },
  {
    name: "顧客アーカイブ",
    useHook: useCustomerArchiveAction,
    method: "post",
    variables: { customerId: "customer-1", action: "archive" },
    call: [
      "/api/admin/customers/customer-1/archive",
      { idempotencyKey: "00000000-0000-4000-8000-000000000001" },
    ],
    invalidates: [["customers"]],
    success: "アーカイブしました",
    error: "アーカイブに失敗しました",
  },
  {
    name: "顧客復元",
    useHook: useCustomerArchiveAction,
    method: "post",
    variables: { customerId: "customer-1", action: "unarchive" },
    call: [
      "/api/admin/customers/customer-1/unarchive",
      { idempotencyKey: "00000000-0000-4000-8000-000000000001" },
    ],
    invalidates: [["customers"]],
    success: "復元しました",
    error: "復元に失敗しました",
  },
  {
    name: "顧客完全削除",
    useHook: useCustomerDelete,
    method: "post",
    variables: { customerId: "customer-1" },
    call: ["/api/admin/customers/customer-1/delete", {}],
    invalidates: [["customers"], ["reservations"]],
    success: "顧客を完全に削除しました",
    error: "削除に失敗しました",
  },
  {
    name: "来店履歴追加",
    useHook: useAddCustomerVisit,
    method: "post",
    variables: {
      customerId: "customer-1",
      idempotencyKey: "visit-key",
      visitedAt: "2026-07-20",
      storeId: "store-1",
      treatmentNotes: null,
    },
    call: [
      "/api/admin/customers/customer-1/visits",
      {
        idempotencyKey: "visit-key",
        visitedAt: "2026-07-20",
        storeId: "store-1",
        treatmentNotes: null,
      },
    ],
    invalidates: [["customers"], ["reservations"]],
    success: "来店履歴を追加しました",
    error: "来店履歴の追加に失敗しました",
  },
  {
    name: "来店日更新",
    useHook: useUpdateCustomerVisit,
    method: "patch",
    variables: {
      customerId: "customer-1",
      visitId: "visit-1",
      idempotencyKey: "visit-key",
      visitedAt: "2026-07-21",
    },
    call: [
      "/api/admin/customers/customer-1/visits/visit-1",
      { idempotencyKey: "visit-key", visitedAt: "2026-07-21" },
    ],
    invalidates: [["customers"], ["reservations"]],
    success: "来店日を更新しました",
    error: "来店日の更新に失敗しました",
  },
  {
    name: "来店履歴削除",
    useHook: useDeleteCustomerVisit,
    method: "delete",
    variables: { customerId: "customer-1", visitId: "visit-1" },
    call: ["/api/admin/customers/customer-1/visits/visit-1"],
    invalidates: [["customers"], ["reservations"]],
    success: "来店履歴を削除しました",
    error: "来店履歴の削除に失敗しました",
  },
  {
    name: "顧客手動追加",
    useHook: useCreateCustomer,
    method: "post",
    variables: {
      idempotencyKey: "customer-key",
      displayName: "山田 花子",
      displayNameKana: null,
      phone: null,
    },
    call: [
      "/api/admin/customers",
      {
        idempotencyKey: "customer-key",
        displayName: "山田 花子",
        displayNameKana: null,
        phone: null,
      },
    ],
    invalidates: [["customers"]],
    success: "顧客を追加しました",
    error: "顧客の追加に失敗しました",
  },
] as const;

describe("customer queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the complete list key and URL, including archived and encoded store filters", async () => {
    const response = { customers: [], total: 0 };
    mocks.api.get.mockResolvedValue(response);
    const client = createClient();
    const storeId = "store/東京";

    const { result } = renderHook(
      () => useCustomerList(20, true, storeId),
      { wrapper: createWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBe(response);
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/customers?mode=list&offset=20&view=archived&store=store%2F%E6%9D%B1%E4%BA%AC",
      { signal: expect.any(AbortSignal) },
    );
    expect(
      client.getQueryCache().find({
        queryKey: ["customers", "list", 20, true, storeId],
        exact: true,
      }),
    ).toBeDefined();
  });

  it("omits optional list and search filters when they are not selected", async () => {
    mocks.api.get
      .mockResolvedValueOnce({ customers: [], total: 0 })
      .mockResolvedValueOnce({ ok: true, customers: [] });
    const listClient = createClient();
    const searchClient = createClient();

    const list = renderHook(
      () => useCustomerList(0, false, null),
      { wrapper: createWrapper(listClient) },
    );
    const search = renderHook(
      () => useCustomerSearch("ab", null),
      { wrapper: createWrapper(searchClient) },
    );

    await waitFor(() => expect(list.result.current.isSuccess).toBe(true));
    await waitFor(() =>
      expect(search.result.current.isSuccess).toBe(true),
    );
    expect(mocks.api.get.mock.calls).toEqual([
      ["/api/admin/customers?mode=list&offset=0", { signal: expect.any(AbortSignal) }],
      ["/api/admin/customers?q=ab", { signal: expect.any(AbortSignal) }],
    ]);
    expect(
      listClient.getQueryCache().find({
        queryKey: ["customers", "list", 0, false, null],
        exact: true,
      }),
    ).toBeDefined();
    expect(
      searchClient.getQueryCache().find({
        queryKey: ["customers", "search", "ab", null],
        exact: true,
      }),
    ).toBeDefined();
  });

  it("keeps a previous page only when store and archived filters stay unchanged", async () => {
    const first = { customers: [], total: 7 };
    const pending = new Promise<never>(() => undefined);
    mocks.api.get
      .mockResolvedValueOnce(first)
      .mockImplementation(() => pending);
    const client = createClient();

    const { result, rerender } = renderHook(
      ({ offset, storeId }: { offset: number; storeId: string }) =>
        useCustomerList(offset, false, storeId),
      {
        initialProps: { offset: 0, storeId: "store-1" },
        wrapper: createWrapper(client),
      },
    );
    await waitFor(() => expect(result.current.data).toBe(first));

    rerender({ offset: 20, storeId: "store-1" });
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(true));
    expect(result.current.data).toBe(first);

    rerender({ offset: 20, storeId: "store-2" });
    await waitFor(() => expect(result.current.data).toBeUndefined());
    expect(result.current.isPlaceholderData).toBe(false);
  });

  it("gates blank searches and encodes the active query and store in key and URL", async () => {
    const disabledClient = createClient();
    renderHook(() => useCustomerSearch("   "), {
      wrapper: createWrapper(disabledClient),
    });
    expect(mocks.api.get).not.toHaveBeenCalled();
    expect(
      disabledClient.getQueryState(["customers", "search", "   ", null])
        ?.fetchStatus,
    ).toBe("idle");

    const response = { ok: true, customers: [] };
    mocks.api.get.mockResolvedValue(response);
    const client = createClient();
    const { result } = renderHook(
      () => useCustomerSearch("山 田", "store/1"),
      { wrapper: createWrapper(client) },
    );
    await waitFor(() => expect(result.current.data).toBe(response));
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/customers?q=%E5%B1%B1%20%E7%94%B0&store=store%2F1",
      { signal: expect.any(AbortSignal) },
    );
    expect(
      client.getQueryCache().find({
        queryKey: ["customers", "search", "山 田", "store/1"],
        exact: true,
      }),
    ).toBeDefined();
  });

  it.each(["山", "a"])("searches a single name character: %s", async (query) => {
    const response = { ok: true, customers: [{ id: "matching-customer" }] };
    mocks.api.get.mockResolvedValue(response);
    const { result } = renderHook(() => useCustomerSearch(query), {
      wrapper: createWrapper(createClient()),
    });

    await waitFor(() => expect(result.current.data).toBe(response));
    expect(mocks.api.get).toHaveBeenCalledWith(
      `/api/admin/customers?q=${encodeURIComponent(query)}`,
      { signal: expect.any(AbortSignal) },
    );
  });


  it.each(["0", "09", "(+0) 9", "-"])("does not request a phone-like search below three digits: %s", (query) => {
    const client = createClient();
    const { result } = renderHook(() => useCustomerSearch(query), { wrapper: createWrapper(client) });
    expect(mocks.api.get).not.toHaveBeenCalled();
    expect(result.current.fetchStatus).toBe("idle");
  });

  it.each(["0 90", "A1", "１"])("keeps valid partial phones and name text searchable: %s", async (query) => {
    mocks.api.get.mockResolvedValue({ ok: true, customers: [] });
    const { result } = renderHook(() => useCustomerSearch(query), { wrapper: createWrapper(createClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mocks.api.get).toHaveBeenCalledWith(`/api/admin/customers?q=${encodeURIComponent(query)}`, { signal: expect.any(AbortSignal) });
  });
  it("fetches merge candidates only for privileged users", async () => {
    const staffClient = createClient();
    renderHook(() => useMergeCandidates(), {
      wrapper: createWrapper(staffClient, staffAuth),
    });
    expect(mocks.api.get).not.toHaveBeenCalled();
    expect(
      staffClient.getQueryState(["customers", "merge-candidates"])
        ?.fetchStatus,
    ).toBe("idle");

    const response = { ok: true, groups: [], truncated: false };
    mocks.api.get.mockResolvedValue(response);
    const ownerClient = createClient();
    const { result } = renderHook(() => useMergeCandidates(), {
      wrapper: createWrapper(ownerClient),
    });
    await waitFor(() => expect(result.current.data).toBe(response));
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/customers/merge-candidates",
      { signal: expect.any(AbortSignal) },
    );
    expect(
      ownerClient.getQueryCache().find({
        queryKey: ["customers", "merge-candidates"],
        exact: true,
      }),
    ).toBeDefined();
  });

  it("gates null customer detail and fetches an identified customer", async () => {
    const disabledClient = createClient();
    renderHook(() => useCustomerDetail(null), {
      wrapper: createWrapper(disabledClient),
    });
    expect(mocks.api.get).not.toHaveBeenCalled();
    expect(
      disabledClient.getQueryState(["customers", "detail", null])
        ?.fetchStatus,
    ).toBe("idle");

    const response = { ok: true, customer: { id: "customer-1" } };
    mocks.api.get.mockResolvedValue(response);
    const client = createClient();
    const { result } = renderHook(
      () => useCustomerDetail("customer-1"),
      { wrapper: createWrapper(client) },
    );
    await waitFor(() => expect(result.current.data).toBe(response));
    expect(mocks.api.get).toHaveBeenCalledWith(
      "/api/admin/customers/customer-1",
      { signal: expect.any(AbortSignal) },
    );
    expect(
      client.getQueryCache().find({
        queryKey: ["customers", "detail", "customer-1"],
        exact: true,
      }),
    ).toBeDefined();
  });
});

describe("customer mutations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
      "00000000-0000-4000-8000-000000000001",
    );
  });

  it.each(mutationCases)(
    "$name sends the exact request and invalidates the required caches",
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
    "$name reports the configured error without invalidating success caches",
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


it("予約の追加ページは顧客とoffsetを保持して同じ管理APIから取得する", async () => {
  mocks.api.get.mockReset();
  mocks.api.get.mockResolvedValue({ ok: true, reservations: [], nextOffset: null });
  const { result } = renderHook(() => useCustomerReservationsPage(), { wrapper: createWrapper(createClient()) });
  await act(async () => { await result.current.mutateAsync({ customerId: "customer-1", offset: 50 }); });
  expect(mocks.api.get).toHaveBeenCalledWith("/api/admin/customers/customer-1/reservations?offset=50");
  await waitFor(() => expect(result.current.data).toEqual({ ok: true, reservations: [], nextOffset: null }));
});

// specs/010: 手動予約の確認画面の照会。番号と名前は架空のもの。
describe("useCustomerPhoneMatch", () => {
  const PHONE = "090-0000-1111";
  const answer = { ok: true, existingCustomer: { displayName: "既存 花子" } };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("電話番号は本文だけで送り、宛先は固定の経路にする", async () => {
    mocks.api.post.mockResolvedValue(answer);
    const { result } = renderHook(() => useCustomerPhoneMatch(PHONE), {
      wrapper: createWrapper(createClient()),
    });
    // 確認画面の「照会中」は、確かめた答えがまだ無い isPending で決める。
    expect(result.current.isPending).toBe(true);

    await waitFor(() => expect(result.current.data).toBe(answer));
    expect(result.current.isPending).toBe(false);
    // 読むだけの POST。閉じたら止められるように signal を渡す。
    expect(mocks.api.post.mock.calls).toEqual([
      ["/api/admin/customers/phone-match", { phone: PHONE }, { signal: expect.any(AbortSignal), read: true }],
    ]);
    expect(mocks.api.get).not.toHaveBeenCalled();
  });

  it("電話番号が無いと照会しない", () => {
    renderHook(() => useCustomerPhoneMatch(null), { wrapper: createWrapper(createClient()) });

    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  it("照会が失敗してもトーストを出さない", async () => {
    mocks.api.post.mockRejectedValue(new Error("network"));
    const { result } = renderHook(() => useCustomerPhoneMatch(PHONE), {
      wrapper: createWrapper(createClient()),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.isPending).toBe(false);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
  });

  it("確認画面を閉じたら答えを残さず、開き直すと前の答えを出さずに照会し直す", async () => {
    mocks.api.post.mockResolvedValueOnce(answer).mockImplementation(() => new Promise(() => undefined));
    const client = createClient();
    const { result, rerender } = renderHook(
      ({ phone }: { phone: string | null }) => useCustomerPhoneMatch(phone),
      { wrapper: createWrapper(client), initialProps: { phone: PHONE as string | null } },
    );
    await waitFor(() => expect(result.current.data).toBe(answer));

    rerender({ phone: null });
    await waitFor(() =>
      expect(client.getQueryCache().find({ queryKey: ["customer-phone-match", PHONE], exact: true })).toBeUndefined(),
    );

    rerender({ phone: PHONE });
    expect(result.current.data).toBeUndefined();
    expect(mocks.api.post).toHaveBeenCalledTimes(2);
  });

  it("照会中に閉じると照会を止め、同じ番号で開き直すと照会し直す", async () => {
    mocks.api.post.mockImplementation(() => new Promise(() => undefined));
    const client = createClient();
    const { result, rerender } = renderHook(
      ({ phone }: { phone: string | null }) => useCustomerPhoneMatch(phone),
      { wrapper: createWrapper(client), initialProps: { phone: PHONE as string | null } },
    );
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(1));

    rerender({ phone: null });
    await waitFor(() =>
      expect(client.getQueryCache().find({ queryKey: ["customer-phone-match", PHONE], exact: true })).toBeUndefined(),
    );
    expect(mocks.api.post.mock.calls[0]?.[2]?.signal.aborted).toBe(true);

    rerender({ phone: PHONE });
    expect(result.current.isPending).toBe(true);
    expect(mocks.api.post).toHaveBeenCalledTimes(2);
  });

  // 確認画面は開いた時点の答えを出す（spec の Edge Cases と Assumptions）。
  it("答えが届いた後は、開いている間に通信が戻っても照会し直さない", async () => {
    mocks.api.post.mockResolvedValue(answer);
    const { result } = renderHook(() => useCustomerPhoneMatch(PHONE), {
      wrapper: createWrapper(createClient()),
    });
    await waitFor(() => expect(result.current.data).toBe(answer));

    try {
      await act(async () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    } finally {
      onlineManager.setOnline(true);
    }

    expect(mocks.api.post).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBe(answer);
  });

  // 答えの無い照会（失敗）は、通信が戻るともう一度照会し、届いた答えを出す。
  it("照会が失敗した後は、通信が戻ると照会し直し、届いた答えを出す", async () => {
    mocks.api.post.mockRejectedValueOnce(new Error("network")).mockResolvedValue(answer);
    const { result } = renderHook(() => useCustomerPhoneMatch(PHONE), {
      wrapper: createWrapper(createClient()),
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    try {
      act(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(result.current.data).toBe(answer));
    } finally {
      onlineManager.setOnline(true);
    }

    expect(mocks.api.post).toHaveBeenCalledTimes(2);
    expect(result.current.isError).toBe(false);
  });

  // 400 は答え（作成自身が断る番号）。同じ本文は同じ 400 になるので、通信が戻っても照会し直さない。
  it("400 の答えの後は、通信が戻っても照会し直さない", async () => {
    mocks.api.post.mockRejectedValue(new ApiError(400, { ok: false, reason: "invalid_request" }));
    const { result } = renderHook(() => useCustomerPhoneMatch(PHONE), {
      wrapper: createWrapper(createClient()),
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    try {
      await act(async () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    } finally {
      onlineManager.setOnline(true);
    }

    expect(mocks.api.post).toHaveBeenCalledTimes(1);
    expect(result.current.isError).toBe(true);
    expect(result.current.isPending).toBe(false);
  });
});
