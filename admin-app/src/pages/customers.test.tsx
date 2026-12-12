import { ReservationMenuChangeProvider } from "@/providers/reservation-menu-change-provider";
import type { ReactNode } from "react";
import type { KeyboardEvent } from "react";
import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, render as renderWithTestingLibrary, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomerListItem, CustomerSearchItem } from "@/types/api";
import {
  CustomerListTable,
  default as CustomersPage,
  SearchResultTable,
  customerRowProps,
} from "./customers";

const customerState = vi.hoisted(() => ({
  params: new URLSearchParams(),
  setParams: vi.fn(),
  fromSchedule: false,
}));

vi.mock("react-router", () => ({
  useSearchParams: () => [customerState.params, customerState.setParams],
  useLocation: () => ({ state: customerState.fromSchedule ? { fromSchedule: true } : null }),
}));

const authState = vi.hoisted(() => ({ isPrivileged: true, storeId: null as string | null, calendarV2: false, menuChange: undefined as boolean | undefined }));
const searchState = vi.hoisted(() => ({ empty: false, error: false, noData: false, truncated: false, pending: false, refetch: vi.fn() }));
const listState = vi.hoisted(() => ({ error: false, noData: false, fetching: false, paused: false, without: null as string | null, refetch: vi.fn() }));
// The customer the mocked today column switches to.
const panelState = vi.hoisted(() => ({ switchTo: "customer-9" }));
// 既定は空 (=セクションは描画されない)。role で出し分けていることを確かめるテストだけが
// 非空にする。空のままだと `groups.length === 0 → null` で owner でも消えるので、
// 「staff には出ない」という assert が role と無関係に通ってしまう。
const mergeState = vi.hoisted(() => ({ groups: [] as Array<{ groupId: string; customers: unknown[] }> }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ isPrivileged: authState.isPrivileged, calendarV2: authState.calendarV2, menuChange: authState.menuChange, user: { storeId: authState.storeId } }),
}));

vi.mock("@/hooks/use-stores", () => ({
  useStores: () => ({
    stores: [],
    selectedStoreId: null,
    selectStore: vi.fn(),
    isStoreFixed: false,
  }),
}));

vi.mock("@/hooks/use-customers", () => ({
  useCustomerList: (offset: number, archivedOnly: boolean, _storeId: string | null) => {
    return {
    data: listState.noData ? undefined : {
      customers: (archivedOnly
        ? [{
            id: "archived-customer",
            displayName: "保管 花子",
            displayNameKana: "ホカン ハナコ",
            phoneNormalizedMasked: "090-****-9999",
            blockStatus: "active",
            visitCount: 1,
            lastVisitAt: null,
            memo: null,
          }]
        : offset === 0
          ? [{
              id: "customer-1",
              displayName: "山田 花子",
              displayNameKana: "ヤマダ ハナコ",
              phoneNormalizedMasked: "090-****-1234",
              blockStatus: "active",
              visitCount: 2,
              lastVisitAt: null,
              memo: null,
            }]
          : [{
              id: "customer-2",
              displayName: "佐藤 太郎",
              displayNameKana: "サトウ タロウ",
              phoneNormalizedMasked: "090-****-5678",
              blockStatus: "active",
              visitCount: 3,
              lastVisitAt: null,
              memo: null,
            }]).filter((c) => c.id !== listState.without),
      total: 201,
    },
    isPending: false,
    isFetching: listState.fetching,
    isPaused: listState.paused,
    isError: listState.error,
    refetch: listState.refetch,
    };
  },
  useCustomerSearch: (query: string) => ({
    data: searchState.noData ? undefined : {
      ok: true,
      truncated: searchState.truncated,
      customers: query.length > 0 && !searchState.empty
        ? [{
            id: "search-customer",
            displayName: query === "a" ? "Alice" : query === "検" ? "検証 太郎" : "検索 花子",
            displayNameKana: "ケンサク ハナコ",
            phoneNormalized: "09012345678",
            blockStatus: "active",
            memo: null,
          }]
        : [],
    },
    isPending: searchState.pending,
    isError: searchState.error,
    refetch: searchState.refetch,
  }),
  useMergeCandidates: () => ({ data: { groups: mergeState.groups }, isPending: false, isError: false }),
  useCustomerMerge: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/components/customers/customer-detail-panel", () => ({
  CustomerDetailPanel: ({ customerId, look, originReservationId, returnToSchedule, onSwitchCustomer, focusToday, onClose, menuChange }: {
    customerId: string | null;
    look?: string;
    menuChange?: { disabled: boolean; change: unknown };
    originReservationId?: string | null;
    returnToSchedule?: boolean;
    onSwitchCustomer?: (customerId: string, reservationId: string) => void;
    focusToday?: boolean;
    onClose: (options?: { leavingPage?: true }) => void;
  }) =>
    customerId ? (
      <>
        <p data-look={look} data-origin={originReservationId ?? ""} data-return={String(returnToSchedule)} data-focus-today={String(focusToday)} data-menu-change={menuChange ? `${menuChange.disabled ? "disabled" : "enabled"}:${menuChange.change ? "change" : "no-change"}` : "absent"}>顧客詳細: {customerId}</p>
        <button type="button" onClick={() => onSwitchCustomer?.(panelState.switchTo, "res-9")}>今日の予約を押す</button>
        <button type="button" onClick={() => onClose()}>カルテを閉じる</button>
        <button type="button" onClick={() => onClose({ leavingPage: true })}>次回予約で予定表へ</button>
      </>
    ) : null,
}));

vi.mock("@/components/customers/add-customer-dialog", () => ({
  AddCustomerDialog: ({ open, onCreated }: { open: boolean; onCreated: (id: string) => void }) =>
    open ? <button type="button" onClick={() => onCreated("customer_new")}>追加を終える</button> : null,
}));

afterEach(() => {
  customerState.params = new URLSearchParams();
  customerState.setParams.mockClear();
  customerState.fromSchedule = false;
  authState.isPrivileged = true;
  authState.storeId = null;
  authState.calendarV2 = false;
  authState.menuChange = undefined;
  searchState.empty = false;
  searchState.error = false;
  searchState.noData = false;
  searchState.truncated = false;
  searchState.pending = false;
  searchState.refetch.mockClear();
  listState.error = false;
  listState.noData = false;
  listState.fetching = false;
  listState.paused = false;
  listState.without = null;
  listState.refetch.mockClear();
  panelState.switchTo = "customer-9";
  mergeState.groups = [];
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

describe("customerRowProps", () => {
  it("クリックで顧客を選択する", () => {
    const onSelect = vi.fn();
    const props = customerRowProps(
      { id: "customer-1", displayName: "山田 花子" },
      onSelect,
    );

    props.onClick();

    expect(props.tabIndex).toBe(0);
    expect(props["aria-label"]).toBe("山田 花子の顧客詳細を開く");
    expect(props["data-customer-id"]).toBe("customer-1");
    expect(onSelect).toHaveBeenCalledWith("customer-1");
  });

  it.each(["Enter", " "])("%s キーで顧客を選択する", (key) => {
    const onSelect = vi.fn();
    const preventDefault = vi.fn();
    const props = customerRowProps(
      { id: "customer-1", displayName: "山田 花子" },
      onSelect,
    );

    props.onKeyDown({
      key,
      preventDefault,
    } as unknown as KeyboardEvent<HTMLTableRowElement>);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith("customer-1");
  });

  it("その他のキーでは選択しない", () => {
    const onSelect = vi.fn();
    const preventDefault = vi.fn();
    const props = customerRowProps(
      { id: "customer-1", displayName: "山田 花子" },
      onSelect,
    );

    props.onKeyDown({
      key: "Escape",
      preventDefault,
    } as unknown as KeyboardEvent<HTMLTableRowElement>);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe("customer tables", () => {
  it("顧客一覧の行から選択を通知する", () => {
    const onSelect = vi.fn();
    const customer = {
      id: "customer-1",
      displayName: "山田 花子",
      displayNameKana: "ヤマダ ハナコ",
      phoneNormalizedMasked: "090-****-1234",
      blockStatus: "active",
      visitCount: 2,
      lastVisitAt: null,
      memo: null,
    } as CustomerListItem;

    render(
      <CustomerListTable
        rows={[customer]}
        onSelect={onSelect}
        showArchived={false}
        isStoreFiltered={false}
      />,
    );
    fireEvent.click(
      screen.getByRole("row", { name: "山田 花子の顧客詳細を開く" }),
    );

    expect(onSelect).toHaveBeenCalledWith("customer-1");
  });

  it("検索結果の行から選択を通知する", () => {
    const onSelect = vi.fn();
    const customer = {
      id: "customer-2",
      displayName: "佐藤 太郎",
      displayNameKana: "サトウ タロウ",
      blockStatus: "active",
      memo: null,
    } as CustomerSearchItem;

    render(<SearchResultTable rows={[customer]} onSelect={onSelect} />);
    fireEvent.click(
      screen.getByRole("row", { name: "佐藤 太郎の顧客詳細を開く" }),
    );

    expect(onSelect).toHaveBeenCalledWith("customer-2");
  });
});

describe("CustomersPage", () => {
  it.each([true, false])("検索結果の切り詰め %s を名前の絞り込み案内に反映する", (truncated) => {
    vi.useFakeTimers();
    searchState.truncated = truncated;
    render(<CustomersPage />);
    fireEvent.change(screen.getByRole("textbox", { name: "顧客を検索" }), { target: { value: "検索" } });
    act(() => vi.advanceTimersByTime(300));

    expect(screen.getByText("検索 花子")).toBeTruthy();
    expect(screen.queryByText("候補が多いため一部のみ表示しています。名前をもう少し入力してください") !== null).toBe(truncated);
  });

  it.each([
    { mode: "一覧", noData: true },
    { mode: "一覧", noData: false },
    { mode: "検索", noData: true },
    { mode: "検索", noData: false },
  ])("$mode の取得失敗時はデータ有無 $noData によらず結果を隠し、その取得を再試行する", ({ mode, noData }) => {
    vi.useFakeTimers();
    const queryState = mode === "検索" ? searchState : listState;
    queryState.error = true;
    queryState.noData = noData;
    render(<CustomersPage />);
    if (mode === "検索") {
      fireEvent.change(screen.getByRole("textbox", { name: "顧客を検索" }), { target: { value: "検索" } });
      act(() => vi.advanceTimersByTime(300));
    }

    expect(screen.getByText("顧客データの取得に失敗しました。")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText("顧客がまだ登録されていません")).toBeNull();
    expect(screen.queryByText("該当する顧客が見つかりません")).toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(queryState.refetch).toHaveBeenCalledOnce();
    expect((mode === "検索" ? listState : searchState).refetch).not.toHaveBeenCalled();
  });

  it.each(["123", "1234", "1234567890"])("スタッフの短い電話検索 %s は全桁入力を案内する", (query) => {
    vi.useFakeTimers();
    authState.isPrivileged = false;
    authState.storeId = "kyoto";
    searchState.empty = true;
    render(<CustomersPage />);

    const search = screen.getByRole("textbox", { name: "顧客を検索" });
    fireEvent.change(search, { target: { value: query } });
    act(() => vi.advanceTimersByTime(300));

    expect(screen.getByText("該当する顧客が見つかりません")).toBeTruthy();
    expect(screen.getByText("電話番号は全桁で入力してください")).not.toBeNull();
    expect(search.getAttribute("placeholder")).toBe("名前・カナ・電話番号（全桁）で検索...");
  });

  it.each([
    { isPrivileged: true, query: "1234" },
    { isPrivileged: false, query: "山田" },
    { isPrivileged: false, query: "09012345678" },
  ])("$isPrivileged / $query の空検索結果には全桁入力の案内を出さない", ({ isPrivileged, query }) => {
    vi.useFakeTimers();
    authState.isPrivileged = isPrivileged;
    searchState.empty = true;
    render(<CustomersPage />);
    fireEvent.change(screen.getByRole("textbox", { name: "顧客を検索" }), { target: { value: query } });
    act(() => vi.advanceTimersByTime(300));

    expect(screen.getByText("該当する顧客が見つかりません")).toBeTruthy();
    expect(screen.queryByText("電話番号は全桁で入力してください")).toBeNull();
  });

  it("検索入力はアーカイブ表示中も顧客検索の名前で識別できる", () => {
    render(<CustomersPage />);

    const search = screen.getByRole("textbox", { name: "顧客を検索" });
    fireEvent.click(screen.getByRole("button", { name: "アーカイブ済みを表示" }));

    expect(screen.getByRole("textbox", { name: "顧客を検索" })).toBe(search);
    expect(search).toHaveProperty("disabled", true);
  });

  // 顧客の手動追加とアーカイブ済み一覧はスタッフにも開いている (2026-08-26)。
  // 統合候補セクションだけは owner+ のまま。
  it("スタッフにも顧客追加とアーカイブ表示切替を出す", () => {
    authState.isPrivileged = false;
    authState.storeId = "kyoto";
    render(<CustomersPage />);

    expect(screen.getByRole("button", { name: "顧客を追加" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "アーカイブ済みを表示" })).toBeTruthy();
  });

  // 統合はオーナー限定のまま。候補を1件返させたうえで owner に出て staff に出ないことを
  // 見る — 空のまま assert すると `groups.length === 0 → null` で role と無関係に通る。
  // (verify-tasks T017)
  it("統合候補セクションは owner に出て staff には出ない", () => {
    mergeState.groups = [
      {
        groupId: "g1",
        customers: [
          {
            id: "c1",
            displayName: "重複 太郎",
            displayNameKana: null,
            phoneNormalizedMasked: "090****5678",
            blockStatus: "active",
            lastReservationAt: null,
          },
          {
            id: "c2",
            displayName: "重複 太郎",
            displayNameKana: null,
            phoneNormalizedMasked: "090****5678",
            blockStatus: "active",
            lastReservationAt: null,
          },
        ],
      },
    ];

    const owner = render(<CustomersPage />);
    expect(screen.getByText("統合候補（重複の可能性）")).toBeTruthy();
    owner.unmount();

    authState.isPrivileged = false;
    authState.storeId = "kyoto";
    render(<CustomersPage />);
    expect(screen.queryByText("統合候補（重複の可能性）")).toBeNull();
  });

  // 店舗に紐付いていない staff はサーバー側で全部 403 になるので、押せば必ず失敗する
  // 追加ボタンを出さない。(/code-review 指摘)
  it("店舗未紐付けのスタッフには顧客追加を出さない", () => {
    authState.isPrivileged = false;
    authState.storeId = null;
    render(<CustomersPage />);

    expect(screen.queryByRole("button", { name: "顧客を追加" })).toBeNull();
  });

  it("ページを移動して選んだ顧客の詳細を開く", () => {
    render(<CustomersPage />);

    expect(screen.getByText("全201件")).toBeTruthy();
    expect(screen.getByText("1 / 2")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "次へ" }));

    expect(screen.getByText("2 / 2")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("佐藤 太郎の顧客詳細を開く"));

    expect(screen.getByText("顧客詳細: customer-2")).toBeTruthy();
  });

  it("アーカイブ表示へ切り替えると検索語を解除して入力を無効化する", () => {
    vi.useFakeTimers();
    render(<CustomersPage />);

    const search = screen.getByPlaceholderText("名前・カナ・電話番号で検索...");
    fireEvent.change(search, { target: { value: "検索" } });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText("検索 花子")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "アーカイブ済みを表示" }));

    expect(search).toHaveProperty("value", "");
    expect(search).toHaveProperty("disabled", true);
    expect(screen.getByText("アーカイブ済み201件")).toBeTruthy();
  });

  it.each([
    { query: "検", name: "検証 太郎" },
    { query: "検 ", name: "検証 太郎" },
    { query: "a", name: "Alice" },
  ])("1文字の名前検索 $query で一致した顧客を表示する", ({ query, name }) => {
    vi.useFakeTimers();
    render(<CustomersPage />);

    const search = screen.getByRole("textbox", { name: "顧客を検索" });
    fireEvent.change(search, { target: { value: query } });
    act(() => vi.advanceTimersByTime(300));

    expect(screen.getByText(name)).toBeTruthy();
    expect(screen.queryByText("山田 花子")).toBeNull();
    expect(screen.queryByText(/2 文字以上入力してください/)).toBeNull();

    fireEvent.change(search, { target: { value: "" } });
    expect(screen.queryByText(name)).toBeNull();
    expect(screen.getByText("山田 花子")).toBeTruthy();
    expect(screen.getByText("全201件")).toBeTruthy();
  });


  it.each([
    { privileged: true, hint: "電話番号は数字3桁以上で検索してください" },
    { privileged: false, hint: "電話番号は全桁で入力してください" },
  ])("短い電話入力では旧行もdisabled queryのloadingも表示せず、入力方法を案内する（owner=$privileged）", ({ privileged, hint }) => {
    vi.useFakeTimers();
    authState.isPrivileged = privileged;
    render(<CustomersPage />);
    const search = screen.getByRole("textbox", { name: "顧客を検索" });
    fireEvent.change(search, { target: { value: "検" } });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText("検証 太郎")).toBeTruthy();
    searchState.pending = true;
    fireEvent.change(search, { target: { value: "09" } });
    expect(screen.getByText(hint)).toBeTruthy();
    expect(screen.queryByText("検証 太郎")).toBeNull();
    act(() => vi.advanceTimersByTime(1000));
    expect(document.querySelector(".animate-pulse")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("2文字から1文字へ消した直後は旧結果を隠し、debounce後に新しい一致を表示する", () => {
    vi.useFakeTimers();
    render(<CustomersPage />);

    const search = screen.getByRole("textbox", { name: "顧客を検索" });
    fireEvent.change(search, { target: { value: "検索" } });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText("検索 花子")).toBeTruthy();

    fireEvent.change(search, { target: { value: "検" } });
    expect(screen.queryByText("検索 花子")).toBeNull();
    expect(screen.queryByText("山田 花子")).toBeNull();
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText("検証 太郎")).toBeTruthy();
  });

  it("スタッフはコード入力なしで顧客一覧を開く", () => {
    authState.isPrivileged = false;
    authState.storeId = "kyoto";

    render(<CustomersPage />);

    expect(screen.getByText("山田 花子")).not.toBeNull();
    expect(screen.queryByText("顧客情報の閲覧にはオーナーの確認が必要です")).toBeNull();
  });

  it("有効な customerId URL パラメータから顧客詳細を開く", () => {
    customerState.params = new URLSearchParams("customerId=customer_42");

    render(<CustomersPage />);

    expect(screen.getByText("顧客詳細: customer_42")).toBeTruthy();
  });

  it("カルテに calendar-v2 の見た目を渡すのは新しい予定表がオンのときだけ", () => {
    customerState.params = new URLSearchParams("customerId=customer_42");
    const { unmount } = render(<CustomersPage />);
    expect(screen.getByText("顧客詳細: customer_42").getAttribute("data-look")).toBeNull();
    unmount();

    authState.calendarV2 = true;
    render(<CustomersPage />);
    expect(screen.getByText("顧客詳細: customer_42").getAttribute("data-look")).toBe("calendar-v2");
  });

  it("メニュー変更がオンなら、カルテへメニュー変更の入口（menuChange）を渡す（011 T031）", () => {
    customerState.params = new URLSearchParams("customerId=customer_42");
    authState.menuChange = true;
    render(<CustomersPage />);
    expect(screen.getByText("顧客詳細: customer_42").getAttribute("data-menu-change")).toBe("enabled:change");
  });

  it.each([false, undefined])("メニュー変更が %s（/me に無い場合を含む）なら、カルテへ menuChange を渡さず今と同じ", (menuChange) => {
    customerState.params = new URLSearchParams("customerId=customer_42");
    authState.menuChange = menuChange;
    render(<CustomersPage />);
    expect(screen.getByText("顧客詳細: customer_42").getAttribute("data-menu-change")).toBe("absent");
  });

  it("今日の予約から切り替えると、顧客と起点が変わり、予定表へ戻る道は外れる（予約詳細に戻るはその場で開く）", () => {
    customerState.params = new URLSearchParams("customerId=customer_42&reservationId=res_1");
    customerState.fromSchedule = true;
    render(<CustomersPage />);
    const shown = () => screen.getByText(/顧客詳細:/);
    expect(shown().getAttribute("data-origin")).toBe("res_1");
    expect(shown().getAttribute("data-return")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "今日の予約を押す" }));

    expect(shown().textContent).toContain("customer-9");
    expect(shown().getAttribute("data-origin")).toBe("res-9");
    expect(shown().getAttribute("data-return")).toBe("false");
  });

  it("今日の予約から切り替えたカルテにだけ、今日の予約へフォーカスを戻させる（閉じたら消える）", () => {
    customerState.params = new URLSearchParams("customerId=customer_42&reservationId=res_1");
    customerState.fromSchedule = true;
    panelState.switchTo = "customer-1";
    render(<CustomersPage />);
    const shown = () => screen.getByText(/顧客詳細:/);
    expect(shown().getAttribute("data-focus-today")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "今日の予約を押す" }));
    expect(shown().textContent).toContain("customer-1");
    expect(shown().getAttribute("data-focus-today")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));
    expect(screen.queryByText(/顧客詳細:/)).toBeNull();
    // Opening that customer again from the list, on the same page, does not move focus:
    // closing the chart forgot the switch.
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    expect(shown().textContent).toContain("customer-1");
    expect(shown().getAttribute("data-focus-today")).toBe("false");
  });

  // UX-22: the list unmounts while a chart is open; closing the chart must not leave focus on <body>.
  it("一覧の行から開いたカルテを閉じると、その行へフォーカスを戻す", () => {
    render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    expect(screen.getByText("顧客詳細: customer-1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(document.activeElement).toBe(screen.getByLabelText("山田 花子の顧客詳細を開く"));
  });

  it("検索結果の行から開いたカルテを閉じると、その行へフォーカスを戻す", () => {
    vi.useFakeTimers();
    render(<CustomersPage />);
    fireEvent.change(screen.getByRole("textbox", { name: "顧客を検索" }), { target: { value: "検索" } });
    act(() => vi.advanceTimersByTime(300));
    fireEvent.click(screen.getByLabelText("検索 花子の顧客詳細を開く"));

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(document.activeElement).toBe(screen.getByLabelText("検索 花子の顧客詳細を開く"));
  });

  it("行から開いていないカルテ（リンクから）を閉じると、一覧にその顧客がいても見出しへフォーカスを移す", () => {
    customerState.params = new URLSearchParams("customerId=customer-1");
    render(<CustomersPage />);

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(screen.getByLabelText("山田 花子の顧客詳細を開く")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "顧客" }));
  });

  it("一覧の取り直しを待ち、取り直した一覧にその行が無ければ見出しへフォーカスを移す（アーカイブ・削除）", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.fetching = true;

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    // The stale row is still drawn while the list refetches: focus waits.
    expect(screen.getByLabelText("山田 花子の顧客詳細を開く")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    listState.fetching = false;
    listState.without = "customer-1";
    rerender(<CustomersPage />);
    expect(screen.queryByLabelText("山田 花子の顧客詳細を開く")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "顧客" }));
  });

  it("行から開いていないカルテは、一覧の取り直しを待たずに見出しへフォーカスを移す", () => {
    customerState.params = new URLSearchParams("customerId=customer-1");
    render(<CustomersPage />);
    listState.fetching = true;

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "顧客" }));
  });

  it("オフラインで止まった取り直し（isPaused）は待たず、古い行が見えていても見出しへ移す", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    onlineManager.setOnline(false);
    listState.paused = true;

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(screen.getByLabelText("山田 花子の顧客詳細を開く")).toBeTruthy();
    const heading = screen.getByRole("heading", { name: "顧客" });
    expect(document.activeElement).toBe(heading);
    // Back online, the refetch ends: focus stays where it went.
    onlineManager.setOnline(true);
    listState.paused = false;
    rerender(<CustomersPage />);
    expect(document.activeElement).toBe(heading);
  });

  it("オンラインのまま止まった取り直し（タブが隠れている間）は待ち、続きが終わったら行へ戻す", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.paused = true;

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(document.activeElement).toBe(document.body);
    listState.paused = false;
    rerender(<CustomersPage />);
    expect(document.activeElement).toBe(screen.getByLabelText("山田 花子の顧客詳細を開く"));
  });

  it("オンラインで止まった取り直しを待つ間に接続が切れたら、描き直しを待たずに見出しへ移す", () => {
    render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.paused = true;
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));
    expect(document.activeElement).toBe(document.body);

    act(() => onlineManager.setOnline(false));

    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "顧客" }));
  });

  it("取り直しを待つ間にリンクから別のカルテを開くと、それを閉じたときは前の行ではなく見出しへ移す", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.fetching = true;
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));
    customerState.params = new URLSearchParams("customerId=customer_42");
    rerender(<CustomersPage />);
    expect(screen.getByText("顧客詳細: customer_42")).toBeTruthy();
    listState.fetching = false;

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(screen.getByLabelText("山田 花子の顧客詳細を開く")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "顧客" }));
  });

  it("取り直しを待つ間に顧客を追加して開いたカルテを閉じると、前の行ではなく見出しへ移す", () => {
    render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.fetching = true;
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));
    fireEvent.click(screen.getByRole("button", { name: "顧客を追加" }));
    fireEvent.click(screen.getByRole("button", { name: "追加を終える" }));
    expect(screen.getByText("顧客詳細: customer_new")).toBeTruthy();
    listState.fetching = false;

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "顧客" }));
  });

  it("次回予約で予定表へ移るときは、一覧が一瞬出ても行へフォーカスを移さない", () => {
    render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));

    fireEvent.click(screen.getByRole("button", { name: "次回予約で予定表へ" }));

    expect(screen.getByLabelText("山田 花子の顧客詳細を開く")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  it.each([
    ["画面を押した", () => fireEvent.pointerDown(document.body)],
    ["画面に触れた", () => fireEvent.touchStart(document.body)],
    ["ホイールでスクロールした", () => fireEvent.wheel(document.body)],
    ["キーを押した", () => fireEvent.keyDown(document.body, { key: "PageDown" })],
    ["クリックした", () => fireEvent.click(document.body)],
  ])("取り直しを待つ間に%sら、取り直しの後も行へ動かさない（予定表の戻しと同じ入力）", (_, input) => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.fetching = true;
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    input();
    listState.fetching = false;
    rerender(<CustomersPage />);

    expect(document.activeElement).toBe(document.body);
  });

  it("押し続けたキーの繰り返しでは取りやめない（閉じるときに押したキーなど）", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.fetching = true;
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));

    fireEvent.keyDown(document.body, { key: "Enter", repeat: true });
    listState.fetching = false;
    rerender(<CustomersPage />);

    expect(document.activeElement).toBe(screen.getByLabelText("山田 花子の顧客詳細を開く"));
  });

  it("カルテが閉じる前（アーカイブの完了待ちなど）にほかへ移したフォーカスは、閉じた後も動かさない", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    listState.fetching = true;

    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));
    listState.fetching = false;
    rerender(<CustomersPage />);

    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("取り直しを待つ間にフォーカスを移して外しても（キーボードで移って空白を押すなど）、行へ戻さない", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.fetching = true;
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));
    const search = screen.getByRole("textbox", { name: "顧客を検索" });
    search.focus();
    search.blur();

    listState.fetching = false;
    rerender(<CustomersPage />);

    expect(document.activeElement).toBe(document.body);
  });

  it("取り直しを待つ間に利用者がほかへフォーカスを移したら、動かさない", () => {
    const { rerender } = render(<CustomersPage />);
    fireEvent.click(screen.getByLabelText("山田 花子の顧客詳細を開く"));
    listState.fetching = true;
    fireEvent.click(screen.getByRole("button", { name: "カルテを閉じる" }));
    const search = screen.getByRole("textbox", { name: "顧客を検索" });
    search.focus();

    listState.fetching = false;
    rerender(<CustomersPage />);

    expect(document.activeElement).toBe(search);
  });
});

function render(element: ReactNode) {
  return renderWithTestingLibrary(element, { wrapper: ReservationMenuChangeProvider });
}
