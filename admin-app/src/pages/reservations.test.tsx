import { ReservationMenuChangeProvider } from "@/providers/reservation-menu-change-provider";
import { act, fireEvent, render as renderWithTestingLibrary, screen, within } from "@testing-library/react";
import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReservationsPage from "./reservations";
import { useReservationSearch } from "@/hooks/use-reservation-search";
import type { ReservationMenuChange } from "@/hooks/use-reservation-menu-change";
import { api, ApiError, ApiOutcomeUnknownError } from "@/lib/api-client";

const authState = vi.hoisted(() => ({
  storeId: null as string | null,
  selectedStoreId: undefined as string | null | undefined,
  selectStore: vi.fn(),
  menuChange: undefined as boolean | undefined,
}));

const settingsState = vi.hoisted(() => ({
  data: undefined as unknown,
}));

const reservationState = vi.hoisted(() => ({
  isNarrow: false,
  navigate: vi.fn(),
  mutate: vi.fn(),
  locationState: null as unknown,
  rows: null as unknown[] | null,
  // What each closed select is asked to show in place of the picked option's own text.
  selectValues: [] as ReactNode[],
}));

const reservations = [
  {
    id: "reservation-1",
    version: 7,
    status: "pending_approval",
    source: "line",
    storeName: "渋谷店",
    serviceName: "全身脱毛",
    startAt: "2026-08-01T01:00:00.000Z",
    endAt: "2026-08-01T02:00:00.000Z",
    customerId: "customer-1",
    customerDisplayName: "山田 花子",
    customerDisplayNameKana: "ヤマダ ハナコ",
    phoneTailMasked: "1234",
    lineFriendStatus: null,
    googleEventId: null,
    cancellationFeeUnpaidAt: null,
  },
  {
    id: "reservation-2",
    status: "confirmed",
    source: "line",
    storeName: "新宿店",
    serviceName: "部分脱毛",
    startAt: "2026-08-02T01:00:00.000Z",
    endAt: "2026-08-02T02:00:00.000Z",
    customerId: "customer-2",
    customerDisplayName: "佐藤 太郎",
    customerDisplayNameKana: "サトウ タロウ",
    phoneTailMasked: "5678",
    lineFriendStatus: null,
    googleEventId: null,
    cancellationFeeUnpaidAt: null,
  },
];
let detailChange: ReservationMenuChange | undefined;
let detailClose: (() => void) | undefined;

vi.mock("react-router", () => ({
  useNavigate: () => reservationState.navigate,
  useLocation: () => ({ state: reservationState.locationState }),
}));

// Keep the real exports (the menu change hook reads QueryClientContext) and stub only the mutation state.
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useMutationState: () => [],
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    menuChange: authState.menuChange,
    user: {
      id: "user-1",
      role: "owner",
      storeId: authState.storeId,
    },
  }),
}));

vi.mock("@/hooks/use-settings", () => ({
  useSettings: () => ({ data: settingsState.data }),
}));
vi.mock("@/hooks/use-stores", () => ({
  useStores: () => ({
    selectedStoreId: authState.selectedStoreId === undefined ? authState.storeId : authState.selectedStoreId,
    selectStore: authState.selectStore,
    isStoreFixed: false,
  }),
}));

vi.mock("@/hooks/use-reservation-search", () => ({
  useReservationSearch: vi.fn((filter) => {
    const pendingOnly = filter?.statuses?.length === 1 && filter.statuses[0] === "pending_approval";
    const rows = reservationState.rows ?? reservations;
    return {
      data: {
        ok: true,
        from: filter?.from ?? "",
        to: filter?.to ?? "",
        reservations: pendingOnly ? [] : rows,
        truncated: false,
        totalCount: pendingOnly ? 0 : rows.length,
      },
      isPending: false,
      isError: false,
    };
  }),
}));

// Radix の Select は閉じていると選択肢が DOM に無いため、選択肢を読める素の option に置き換える。
vi.mock("@/components/ui/select", () => {
  function SelectLabel() { return null; }

  return {
    Select: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children: ReactNode }) => (
      <select value={value} onChange={(event) => onValueChange(event.target.value)}>{children}</select>
    ),
    SelectTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
    SelectValue: ({ children }: { children?: ReactNode }) => {
      if (children !== undefined) reservationState.selectValues.push(children);
      return null;
    },
    SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
    SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
    SelectLabel,
    SelectGroup: ({ children }: { children: ReactNode }) => {
      const [label, ...options] = Children.toArray(children);
      const text = isValidElement<{ children: string }>(label) && label.type === SelectLabel
        ? label.props.children
        : undefined;
      return <optgroup label={text}>{text === undefined ? children : options}</optgroup>;
    },
  };
});

vi.mock("@/hooks/use-reservations", () => ({
  useReservationAction: () => ({
    mutate: reservationState.mutate,
    isPending: false,
  }),
}));

vi.mock("@/hooks/use-media-query", () => ({
  NARROW_QUERY: "(max-width: 639px)",
  useMediaQuery: () => reservationState.isNarrow,
}));

vi.mock("@/components/schedule/pending-approvals-card", () => ({
  PendingApprovalsCard: ({ selectedStoreId, fullList, nameFilter, heldReservationId }: {
    selectedStoreId: string | null;
    fullList?: boolean;
    nameFilter?: string;
    heldReservationId?: string;
  }) => (
    <p data-held-reservation-id={heldReservationId}>全期間承認待ち: {selectedStoreId ?? "全店舗"} / {String(fullList)} / {nameFilter}</p>
  ),
}));

vi.mock("@/components/schedule/reservation-detail-panel", () => ({
  ReservationDetailPanel: ({ reservationId, menuChange, onClose }: { reservationId: string | null; menuChange?: { disabled: boolean; change: ReservationMenuChange }; onClose: () => void }) => {
    detailChange = menuChange?.change;
    detailClose = onClose;
    return reservationId ? (
      <>
        <p>予約詳細: {reservationId}</p>
        <output aria-label="メニュー変更の入口">
          {menuChange ? `${menuChange.disabled ? "disabled" : "enabled"}:${menuChange.change ? "change" : "no-change"}` : "absent"}
        </output>
      </>
    ) : null;
  },
}));

afterEach(() => {
  authState.storeId = null;
  authState.selectedStoreId = undefined;
  authState.menuChange = undefined;
  authState.selectStore.mockClear();
  reservationState.isNarrow = false;
  reservationState.navigate.mockClear();
  reservationState.mutate.mockClear();
  reservationState.locationState = null;
  reservationState.rows = null;
  reservationState.selectValues = [];
  settingsState.data = undefined;
  detailChange = undefined;
  detailClose = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(useReservationSearch).mockClear();
});

describe("ReservationsPage initial store filter", () => {
  it("ヘッダーで選択した店舗と、その後の切替を一覧へ反映する", () => {
    authState.storeId = "store-1";
    authState.selectedStoreId = "store-2";
    const { rerender } = render(<ReservationsPage />);
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ storeId: "store-2" }));
    authState.selectedStoreId = null;
    rerender(<ReservationsPage />);
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ storeId: undefined }));
  });
  it.each([
    { userStoreId: null, expectedStoreId: undefined },
    { userStoreId: "store-1", expectedStoreId: "store-1" },
  ])(
    "ログインユーザーの店舗 $userStoreId を検索条件へ反映する",
    ({ userStoreId, expectedStoreId }) => {
      authState.storeId = userStoreId;

      render(<ReservationsPage />);

      expect(screen.getByRole("heading", { name: "予約管理" })).toBeTruthy();
      expect(useReservationSearch).toHaveBeenCalledWith(
        expect.objectContaining({ storeId: expectedStoreId }),
      );
    },
  );
});

describe("ReservationsPage user flows", () => {
  it("デスクトップで顧客順へ並べ替え、予約詳細を開く", () => {
    render(<ReservationsPage />);

    fireEvent.click(screen.getByRole("button", { name: "顧客" }));

    const rows = screen.getAllByRole("row");
    expect(rows[1]?.textContent).toContain("佐藤 太郎");
    expect(rows[2]?.textContent).toContain("山田 花子");

    fireEvent.click(screen.getByLabelText("佐藤 太郎の予約詳細を開く"));

    expect(screen.getByText("予約詳細: reservation-2")).toBeTruthy();
  });

  it("メニュー変更がオンなら、予約詳細へメニュー変更の入口（menuChange）を渡す（011 T031）", () => {
    authState.menuChange = true;
    render(<ReservationsPage />);
    fireEvent.click(screen.getByLabelText("佐藤 太郎の予約詳細を開く"));
    expect(screen.getByLabelText("メニュー変更の入口").textContent).toBe("enabled:change");
  });

  it.each([false, undefined])("メニュー変更が %s（/me に無い場合を含む）なら、予約詳細へ menuChange を渡さず今と同じ", (menuChange) => {
    authState.menuChange = menuChange;
    render(<ReservationsPage />);
    fireEvent.click(screen.getByLabelText("佐藤 太郎の予約詳細を開く"));
    expect(screen.getByText("予約詳細: reservation-2")).toBeTruthy();
    expect(screen.getByLabelText("メニュー変更の入口").textContent).toBe("absent");
  });

  it("承認待ちは日付検索を停止して現在の店舗の全期間キューを開く", () => {
    authState.selectedStoreId = "store-1";
    render(<ReservationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "承認待ち" }));
    expect(screen.getByText(/全期間承認待ち: store-1 \/ true \//)).toBeTruthy();
    expect(useReservationSearch).toHaveBeenLastCalledWith(null);
    expect(screen.queryByLabelText("開始日")).toBeNull();
    expect(screen.getByText("予約日の指定なし・承認期限順")).toBeTruthy();
  });

  it("今日/今後30日/過去30日を選び、検索語を解除しても期間と店舗は保つ", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-16T05:00:00Z"));
    authState.selectedStoreId = "store-1";
    render(<ReservationsPage />);
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ from: "2026-11-16", to: "2026-12-15" }));
    fireEvent.click(screen.getByRole("button", { name: "過去30日" }));
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ from: "2026-10-18", to: "2026-11-16" }));
    fireEvent.change(screen.getByLabelText("顧客名・カナ・電話番号"), { target: { value: "架" } });
    expect(screen.queryByText("山田 花子")).toBeNull();
    expect(screen.getByText("検索中です…")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "絞り込みを解除" }));
    expect(screen.getByLabelText("顧客名・カナ・電話番号")).toHaveProperty("value", "");
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ from: "2026-10-18", to: "2026-11-16", storeId: "store-1", keyword: undefined }));
    expect(authState.selectStore).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ from: "2026-11-16", to: "2026-11-16" }));
  });

  it("同一ログインの履歴stateから条件を復元し、検索語をURLへ入れず保存する", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-16T05:00:00Z"));
    reservationState.locationState = { reservationSearch: { scope: "undefined:owner:", value: { from: "2026-10-18", to: "2026-11-16", keyword: "山田", serviceId: "__all__", statusFilter: "__all__", sortKey: "startAt", sortDir: "desc", viewMode: "history" } } };
    render(<ReservationsPage />);
    expect(screen.getByLabelText("顧客名・カナ・電話番号")).toHaveProperty("value", "山田");
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ from: "2026-10-18", to: "2026-11-16", keyword: "山田" }));
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
    expect(reservationState.navigate).toHaveBeenLastCalledWith(".", expect.objectContaining({ replace: true, state: expect.objectContaining({ reservationSearch: expect.objectContaining({ value: expect.objectContaining({ keyword: "山田" }) }) }) }));
  });

  it("「今日」は、前の日の履歴から戻っても、開いたまま日が変わっても、その日を出す", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-16T14:59:30Z"));
    reservationState.locationState = { reservationSearch: { scope: "undefined:owner:", value: { from: "2026-11-15", to: "2026-11-15", keyword: "", serviceId: "__all__", statusFilter: "__all__", sortKey: "startAt", sortDir: "asc", viewMode: "today" } } };
    render(<ReservationsPage />);
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ from: "2026-11-16", to: "2026-11-16" }));
    expect(useReservationSearch).not.toHaveBeenCalledWith(expect.objectContaining({ from: "2026-11-15" }));
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ from: "2026-11-17", to: "2026-11-17" }));
  });

  it.each(["承認", "却下"])("読み直しに失敗しても、前の結果を残して失敗を伝え、承認と却下を止める（開いていた%sの確認も）", (opened) => {
    const search = vi.mocked(useReservationSearch).getMockImplementation()!;
    const refetch = vi.fn();
    const failed = (isFetching: boolean) => vi.mocked(useReservationSearch).mockImplementation((filter) => ({ ...search(filter), isError: true, isFetching, error: new Error("offline"), refetch }) as unknown as ReturnType<typeof useReservationSearch>);
    const { rerender } = render(<ReservationsPage />);
    fireEvent.click(screen.getByRole("button", { name: opened }));
    failed(false);
    try {
      rerender(<ReservationsPage />);
      expect(screen.getByRole("button", { name: `${opened}する` })).toHaveProperty("disabled", true);
      expect(screen.getByRole("alertdialog").textContent).toContain("予約の一覧を確認できないため、再取得が完了するまで操作できません。");
      fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
      expect(screen.getByRole("alert").textContent).toBe("予約の更新に失敗しました。前回取得した一覧を表示しています。");
      expect(screen.getByText("佐藤 太郎")).toBeTruthy();
      expect(screen.getByRole("button", { name: "承認" })).toHaveProperty("disabled", true);
      expect(screen.getByRole("button", { name: "却下" })).toHaveProperty("disabled", true);
      fireEvent.click(screen.getByRole("button", { name: "予約を再読み込み" }));
      expect(refetch).toHaveBeenCalledTimes(1);
      failed(true);
      rerender(<ReservationsPage />);
      expect(screen.getByRole("button", { name: "予約を再読み込み" })).toHaveProperty("disabled", true);
    } finally {
      vi.mocked(useReservationSearch).mockImplementation(search);
    }
  });

  it("確認を開いた後に一覧が新しくなっても、確認で見た版を送る", () => {
    const search = vi.mocked(useReservationSearch).getMockImplementation()!;
    const { rerender } = render(<ReservationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    vi.mocked(useReservationSearch).mockImplementation((filter) => {
      const result = search(filter);
      return { ...result, data: { ...result.data!, reservations: result.data!.reservations.map((r) => ({ ...r, version: 9 })) } } as typeof result;
    });
    try {
      rerender(<ReservationsPage />);
      fireEvent.click(screen.getByRole("button", { name: "承認する" }));
      expect(reservationState.mutate).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 7 }));
    } finally {
      vi.mocked(useReservationSearch).mockImplementation(search);
    }
  });

  it("狭い一覧領域では画面全体の幅に関わらずカードを使う", () => {
    let onResize: ResizeObserverCallback = () => {};
    vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { onResize = callback; } observe() {} disconnect() {} });
    render(<ReservationsPage />);
    expect(screen.getByRole("table")).toBeTruthy();
    act(() => onResize([{ contentRect: { width: 800 } } as ResizeObserverEntry], {} as ResizeObserver));
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getAllByRole("button", { name: "詳細" })).toHaveLength(2);
  });

  it("モバイルで承認確認を経て予約を承認する", () => {
    reservationState.isNarrow = true;
    render(<ReservationsPage />);

    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    expect(screen.getByRole("heading", { name: "予約を承認しますか?" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "承認する" }));

    expect(reservationState.mutate).toHaveBeenCalledWith({
      reservationId: "reservation-1",
      expectedVersion: 7,
      action: "approve",
    });
    expect(screen.queryByRole("heading", { name: "予約を承認しますか?" })).toBeNull();
  });

  it("モバイルで理由を添えて予約を却下する", () => {
    reservationState.isNarrow = true;
    render(<ReservationsPage />);

    fireEvent.click(screen.getByRole("button", { name: "却下" }));
    expect(screen.getByRole("heading", { name: "予約を却下しますか?" })).toBeTruthy();
    fireEvent.change(
      screen.getByLabelText("却下理由（任意・お客様に通知されます）"),
      { target: { value: "同時間帯に別のご予約が重なったため" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "却下する" }));

    expect(reservationState.mutate).toHaveBeenCalledWith({
      reservationId: "reservation-1",
      expectedVersion: 7,
      action: "reject",
      reason: "同時間帯に別のご予約が重なったため",
    });
    expect(screen.queryByRole("heading", { name: "予約を却下しますか?" })).toBeNull();
  });
});

describe("ReservationsPage メニュー変更の保留中", () => {
  const reason = "メニューの変更を保存できたか確認するまで、承認・却下はできません。";
  const contractVersion = "reservation-menu-change-v1";

  async function holdMenuKey() {
    const { id, startAt, endAt } = reservations[0];
    const snapshot = { services: [], treatmentMinutes: 60, occupancyMinutes: 60, startAt, endAt };
    const post = vi.spyOn(api, "post")
      .mockResolvedValueOnce({
        ok: true, contractVersion, reservationId: id, version: 1, before: snapshot, after: snapshot,
        lockPlan: "unchanged", previewFingerprint: "0123456789abcdef".repeat(4),
      })
      .mockRejectedValueOnce(new ApiOutcomeUnknownError(new Error("lost")));
    await act(async () => { await detailChange?.preview({ id, version: 1 }, ["service-1"]); });
    await act(async () => { detailChange?.confirm(); });
    expect(detailChange?.state.kind).toBe("unknown");
    return post;
  }

  it.each([{ layout: "テーブル", narrow: false }, { layout: "カード", narrow: true }])(
    "$layout の検索結果では保留中の予約だけを理由付きで操作不可にする",
    async ({ narrow }) => {
      authState.menuChange = true;
      reservationState.isNarrow = narrow;
      reservationState.rows = [reservations[0], { ...reservations[1], status: "pending_approval" }];
      render(<ReservationsPage />);
      const row = (name: string) => within(screen.getByRole("button", { name: `${name}の顧客情報を開く` }).closest(narrow ? "article" : "tr")!);
      const held = row("山田 花子");
      const other = row("佐藤 太郎");
      fireEvent.click(narrow
        ? held.getByRole("button", { name: "詳細" })
        : screen.getByRole("row", { name: "山田 花子の予約詳細を開く" }));
      await holdMenuKey();

      for (const name of ["承認", "却下"]) {
        const button = held.getByRole("button", { name });
        expect(button).toHaveProperty("disabled", true);
        expect(held.getByRole("button", { name, description: reason })).toBe(button);
        expect(other.getByRole("button", { name })).toHaveProperty("disabled", false);
      }
      expect(held.getByText(reason).tagName).toBe("P");
    },
  );

  it.each(["承認", "却下"])("%sの確認を開いた予約が保留になったら送信しない", async (actionName) => {
    authState.menuChange = true;
    render(<ReservationsPage />);
    fireEvent.click(screen.getByRole("row", { name: "山田 花子の予約詳細を開く" }));
    fireEvent.click(screen.getByRole("button", { name: actionName }));
    const confirm = screen.getByRole("button", { name: `${actionName}する` });
    await holdMenuKey();

    fireEvent.click(confirm);
    expect(reservationState.mutate).not.toHaveBeenCalled();
    // The confirmation closes instead of staying open with a button that does nothing; the row says why.
    expect(screen.queryByRole("button", { name: `${actionName}する` })).toBeNull();
  });

  it("表の止めたボタンの上のクリックは、行の詳細を開かない", async () => {
    authState.menuChange = true;
    reservationState.rows = [reservations[0], { ...reservations[1], status: "pending_approval" }];
    render(<ReservationsPage />);
    fireEvent.click(screen.getByRole("row", { name: "山田 花子の予約詳細を開く" }));
    await holdMenuKey();
    act(() => detailClose?.());
    expect(screen.queryByText(/^予約詳細:/)).toBeNull();

    // A disabled button takes no pointer events (disabled:pointer-events-none), so the press lands on its wrapper.
    const held = within(screen.getByRole("row", { name: "山田 花子の予約詳細を開く" }));
    fireEvent.click(held.getByRole("button", { name: "承認" }).parentElement!);
    expect(screen.queryByText(/^予約詳細:/)).toBeNull();
  });

  it("承認待ちの一覧にはキーを保持している間だけ予約IDを渡す", async () => {
    authState.menuChange = true;
    render(<ReservationsPage />);
    fireEvent.click(screen.getByRole("row", { name: "山田 花子の予約詳細を開く" }));
    const post = await holdMenuKey();
    fireEvent.click(screen.getByRole("button", { name: "承認待ち" }));
    const card = screen.getByText(/全期間承認待ち:/);
    expect(card.dataset.heldReservationId).toBe("reservation-1");

    post.mockRejectedValueOnce(new ApiError(409, { ok: false, reason: "operation_not_applied" }));
    await act(async () => { detailChange?.check?.(); });
    expect(detailChange?.notice?.reservationId).toBe("reservation-1");
    expect(card.dataset.heldReservationId).toBeUndefined();
  });
});

describe("ReservationsPage 店舗を選んでいるときの表示", () => {
  it("店舗を選んでいると、表の店舗の列が無い", () => {
    authState.selectedStoreId = "store-1";
    render(<ReservationsPage />);

    expect(screen.queryByRole("columnheader", { name: "店舗" })).toBeNull();
    expect(screen.getAllByRole("columnheader")).toHaveLength(5);
    const rows = screen.getAllByRole("row");
    expect(rows[1]?.textContent).toContain("山田 花子");
    expect(rows[1]?.textContent).not.toContain("渋谷店");
  });

  it("全店舗なら、表の店舗の列と店舗名が出る", () => {
    authState.selectedStoreId = null;
    render(<ReservationsPage />);

    expect(screen.getByRole("columnheader", { name: "店舗" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader")).toHaveLength(6);
    expect(screen.getAllByRole("row")[1]?.textContent).toContain("渋谷店");
  });

  it("店舗を選んでいると、カード表示の並べ替えに店舗が無く、カードに店舗名が出ない", () => {
    reservationState.isNarrow = true;
    authState.selectedStoreId = "store-1";
    render(<ReservationsPage />);

    expect(screen.queryByRole("option", { name: "店舗" })).toBeNull();
    expect(screen.getByRole("option", { name: "日時" })).toBeTruthy();
    const cards = screen.getAllByRole("article");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).not.toContain("渋谷店");
  });

  it("全店舗なら、カード表示の並べ替えに店舗があり、カードに店舗名が出る", () => {
    reservationState.isNarrow = true;
    authState.selectedStoreId = null;
    render(<ReservationsPage />);

    expect(screen.getByRole("option", { name: "店舗" })).toBeTruthy();
    expect(screen.getAllByRole("article")[0]?.textContent).toContain("渋谷店");
  });

  it("店舗を選んだ状態で、店舗で並べ替えた保存値を復元すると、同じ店舗の予約が日時の降順に並ぶ", () => {
    authState.selectedStoreId = "store-1";
    reservationState.rows = [
      { ...reservations[0], id: "reservation-early", customerDisplayName: "早い予約", customerDisplayNameKana: "ハヤイ", startAt: "2026-11-01T01:00:00.000Z", endAt: "2026-11-01T02:00:00.000Z" },
      { ...reservations[0], id: "reservation-late", customerDisplayName: "遅い予約", customerDisplayNameKana: "オソイ", startAt: "2026-11-05T01:00:00.000Z", endAt: "2026-11-05T02:00:00.000Z" },
    ];
    reservationState.locationState = { reservationSearch: { scope: "undefined:owner:", value: { from: "2026-10-18", to: "2026-11-16", keyword: "", serviceId: "__all__", statusFilter: "__all__", sortKey: "storeName", sortDir: "desc", viewMode: "history" } } };
    render(<ReservationsPage />);

    expect(screen.getByRole("columnheader", { name: "日時" }).getAttribute("aria-sort")).toBe("descending");
    const rows = screen.getAllByRole("row");
    expect(rows[1]?.textContent).toContain("遅い予約");
    expect(rows[2]?.textContent).toContain("早い予約");
  });

  it("店舗の並べ替えを隠している間に日時の向きを変えても、全店舗へ戻したとき店舗の並べ替えが復活しない", () => {
    authState.selectedStoreId = null;
    const { rerender } = render(<ReservationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "店舗" }));
    expect(screen.getByRole("columnheader", { name: "店舗" }).getAttribute("aria-sort")).toBe("ascending");

    authState.selectedStoreId = "store-1";
    rerender(<ReservationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "日時" }));
    expect(screen.getByRole("columnheader", { name: "日時" }).getAttribute("aria-sort")).toBe("descending");

    authState.selectedStoreId = null;
    rerender(<ReservationsPage />);
    expect(screen.getByRole("columnheader", { name: "日時" }).getAttribute("aria-sort")).toBe("descending");
    expect(screen.getByRole("columnheader", { name: "店舗" }).getAttribute("aria-sort")).toBe("none");
    const rows = screen.getAllByRole("row");
    expect(rows[1]?.textContent).toContain("佐藤 太郎");
    expect(rows[2]?.textContent).toContain("山田 花子");
  });

  it("カード表示でも、店舗の並べ替えを隠している間に向きを変えたあと、全店舗へ戻して店舗の並べ替えが復活しない", () => {
    reservationState.isNarrow = true;
    authState.selectedStoreId = null;
    const { rerender } = render(<ReservationsPage />);
    fireEvent.change(screen.getByDisplayValue("日時"), { target: { value: "storeName" } });

    authState.selectedStoreId = "store-1";
    rerender(<ReservationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "昇順 ↑" }));
    expect(screen.getByRole("button", { name: "降順 ↓" })).toBeTruthy();

    authState.selectedStoreId = null;
    rerender(<ReservationsPage />);
    expect(screen.getByDisplayValue("日時")).toBeTruthy();
    expect(screen.getByRole("button", { name: "降順 ↓" })).toBeTruthy();
  });
});

describe("ReservationsPage 状態の選択肢", () => {
  it("状態の選択肢に「来店中」が無い", () => {
    render(<ReservationsPage />);

    expect(screen.getByRole("option", { name: "全ステータス" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "確定" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "来店中" })).toBeNull();
  });

  it("来店中の保存値で開くと、既定の絞り込みになる", () => {
    reservationState.locationState = { reservationSearch: { scope: "undefined:owner:", value: { from: "2026-10-18", to: "2026-11-16", keyword: "山田", serviceId: "__all__", statusFilter: "checked_in", sortKey: "startAt", sortDir: "desc", viewMode: "history" } } };
    render(<ReservationsPage />);

    expect(screen.getByLabelText("顧客名・カナ・電話番号")).toHaveProperty("value", "");
    expect(useReservationSearch).toHaveBeenLastCalledWith(expect.objectContaining({ statuses: undefined, keyword: undefined }));
  });
});

// spec 012 US4: メニューの絞り込みには、有効なメニューと、選んでいる無効のメニューだけを、サーバーの順のまま出す。
// 設定の応答の順は、名前の順にも ID の順にもしていない (画面側で並べ替えないことを見るため)。
describe("ReservationsPage メニューの絞り込みの選択肢 (spec 012)", () => {
  const menuService = (id: string, name: string, active: boolean) => ({
    id,
    storeId: "store-1",
    name,
    durationMinutes: 60,
    priceLabel: null,
    priceAmount: null,
    comboPriceAmount: null,
    comboWithPrefix: null,
    active,
    mensMenu: false,
  });
  const useMenuSettings = () => {
    settingsState.data = {
      ok: true,
      settings: {
        stores: [],
        services: [
          menuService("svc-c", "全身コース", true),
          menuService("svc-x", "旧脱毛", false),
          menuService("svc-b", "光フェイシャル", true),
          menuService("svc-y", "旧マッサージ", false),
          menuService("svc-a", "ジェルネイル", true),
        ],
      },
    };
  };
  const serviceFilter = () => {
    const select = screen
      .getAllByRole("combobox")
      .find((element) => within(element).queryByRole("option", { name: "全メニュー" }));
    if (!select) throw new Error("menu filter not found");
    return select as HTMLSelectElement;
  };
  const optionTexts = () => Array.from(serviceFilter().options).map((option) => option.textContent);

  it("既定では、全メニューと有効なメニューだけが、サーバーの順のまま出る", () => {
    useMenuSettings();
    render(<ReservationsPage />);

    expect(optionTexts()).toEqual(["全メニュー", "全身コース", "光フェイシャル", "ジェルネイル"]);
  });

  // 無効のメニューは、選択肢に無い限り選べない。今選んでいる状態は、履歴の state から復元して作る。
  const restoreFilter = (serviceId: string) => {
    reservationState.locationState = {
      reservationSearch: {
        scope: "undefined:owner:",
        value: {
          from: "2026-10-18",
          to: "2026-11-16",
          keyword: "",
          serviceId,
          statusFilter: "__all__",
          sortKey: "startAt",
          sortDir: "desc",
          viewMode: "history",
        },
      },
    };
  };

  it("無効のメニューで絞っているとき、そのメニューが「 (停止中)」付きで、サーバーの順の位置に出る。別の選びに変えると消える", () => {
    useMenuSettings();
    restoreFilter("svc-y");
    render(<ReservationsPage />);

    expect(optionTexts()).toEqual([
      "全メニュー",
      "全身コース",
      "光フェイシャル",
      "旧マッサージ (停止中)",
      "ジェルネイル",
    ]);

    fireEvent.change(serviceFilter(), { target: { value: "svc-b" } });
    expect(optionTexts()).toEqual(["全メニュー", "全身コース", "光フェイシャル", "ジェルネイル"]);
  });

  it("無効のメニューで絞っているとき、「全メニュー」へ戻しても、その無効のメニューは選択肢から消える", () => {
    useMenuSettings();
    restoreFilter("svc-x");
    render(<ReservationsPage />);
    expect(optionTexts()).toContain("旧脱毛 (停止中)");

    fireEvent.change(serviceFilter(), { target: { value: "__all__" } });

    expect(optionTexts()).toEqual(["全メニュー", "全身コース", "光フェイシャル", "ジェルネイル"]);
  });

  it("選択中のメニューの Badge は、無効のメニューでも名前が出る (今の動き)", () => {
    useMenuSettings();
    restoreFilter("svc-y");
    render(<ReservationsPage />);

    // 選択肢の「旧マッサージ (停止中)」とは別に、Badge が名前だけを出す。
    expect(screen.getByText("旧マッサージ")).toBeTruthy();
  });

  const firstStore = { id: "store-1", name: "案内｜店舗A" };
  const secondStore = { id: "store-2", name: "店舗B" };
  const filterServices = [
    menuService("first-shared", "脱毛｜共通コース", true),
    { ...menuService("second-shared", "脱毛｜共通コース", true), storeId: "store-2" },
    menuService("first-next", "ネイル｜追加コース", true),
    { ...menuService("second-old", "フェイシャル｜旧コース", false), storeId: "store-2" },
    menuService("first-old", "別の停止メニュー", false),
  ];
  function useStoreMenuSettings(stores = [secondStore, firstStore], services = filterServices) {
    settingsState.data = { ok: true, settings: { stores, services } };
  }

  it("全メニューの後に登場順で店舗をまとめ、同名の項目はそれぞれの ID で絞る", () => {
    useStoreMenuSettings();
    render(<ReservationsPage />);

    const select = serviceFilter();
    const first = within(select).getByRole("group", { name: "案内｜店舗A" });
    const second = within(select).getByRole("group", { name: "店舗B" });
    expect([...select.children]).toEqual([within(select).getByRole("option", { name: "全メニュー" }), first, second]);
    expect(within(first).getAllByRole("option").map((option) => option.textContent)).toEqual(["共通コース", "追加コース"]);
    expect(within(second).getAllByRole("option").map((option) => option.textContent)).toEqual(["共通コース"]);
    expect(within(select).queryByRole("option", { name: "案内｜店舗A" })).toBeNull();
    for (const [group, id] of [[first, "first-shared"], [second, "second-shared"]] as const) {
      const option = within(group).getByRole("option", { name: "共通コース" }) as HTMLOptionElement;
      fireEvent.change(select, { target: { value: option.value } });
      expect(vi.mocked(useReservationSearch).mock.lastCall?.[0]?.serviceId).toBe(id);
    }
  });

  // Same-named menus of different stores must stay apart after one is picked, in the chip and the closed select.
  it("店舗ごとにまとめた絞り込みでメニューを選ぶと、条件の表示と閉じた選択欄に店舗名を先に添える", () => {
    useStoreMenuSettings();
    render(<ReservationsPage />);
    const select = serviceFilter();
    const second = within(select).getByRole("group", { name: "店舗B" });
    fireEvent.change(select, { target: { value: (within(second).getByRole("option", { name: "共通コース" }) as HTMLOptionElement).value } });
    const applied = screen.getByRole("group", { name: "適用中の検索条件" });
    // A long store name with no spaces must still wrap inside the 343px frame.
    for (const text of ["全店舗", "店舗Bの共通コース"]) {
      expect(within(applied).getByText(text).className.split(" ")).toEqual(expect.arrayContaining(["max-w-full", "wrap-anywhere"]));
    }
    expect(reservationState.selectValues.at(-1)).toBe("店舗Bの共通コース");
  });

  it("選択肢が 1 店舗のときは平らな一覧を表示し、選んだ後も店舗名を添えない", () => {
    useStoreMenuSettings([secondStore, firstStore], [filterServices[0], filterServices[2], filterServices[3]]);
    render(<ReservationsPage />);
    const select = serviceFilter();
    expect(within(select).queryAllByRole("group")).toHaveLength(0);
    expect(optionTexts()).toEqual(["全メニュー", "共通コース", "追加コース"]);
    fireEvent.change(select, { target: { value: (within(select).getByRole("option", { name: "共通コース" }) as HTMLOptionElement).value } });
    const applied = screen.getByRole("group", { name: "適用中の検索条件" });
    expect(within(applied).getByText("共通コース")).toBeTruthy();
    expect(reservationState.selectValues.at(-1)).toBe("共通コース");
  });

  it("選択中の停止メニューだけをその店舗のグループに表示する", () => {
    useStoreMenuSettings([secondStore, firstStore], [filterServices[0], filterServices[3], filterServices[4]]);
    restoreFilter("second-old");
    render(<ReservationsPage />);
    const second = within(serviceFilter()).getByRole("group", { name: "店舗B" });
    expect(within(second).getByRole("option", { name: "旧コース (停止中)" })).toHaveProperty("selected", true);
    expect(optionTexts()).toEqual(["全メニュー", "共通コース", "旧コース (停止中)"]);
  });

  it("設定にない店舗のメニューがあれば選択肢をすべて平らに表示する", () => {
    useStoreMenuSettings([firstStore]);
    render(<ReservationsPage />);
    expect(within(serviceFilter()).queryAllByRole("group")).toHaveLength(0);
    expect(optionTexts()).toEqual(["全メニュー", "共通コース", "共通コース", "追加コース"]);
  });
});

function render(element: ReactNode) {
  return renderWithTestingLibrary(element, { wrapper: ReservationMenuChangeProvider });
}
