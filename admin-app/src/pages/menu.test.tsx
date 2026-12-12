import { useEffect, useRef } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "@/types/api";

type AuthState = {
  user: { role: "owner" | "system_admin" | "staff"; storeId: string | null };
  isPrivileged: boolean;
};

let auth: AuthState = { user: { role: "owner", storeId: null }, isPrivileged: true };
let services: Service[] = [];
let selectedStoreId: string | null = null;

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => auth,
}));

vi.mock("@/hooks/use-settings", () => ({
  useSettings: () => ({ isError: false, refetch: vi.fn() }),
}));

vi.mock("@/hooks/use-stores", () => ({
  useStores: () => ({
    stores: [{ id: "store-1", name: "和歌山店" }],
    selectedStoreId,
    selectStore: () => {},
    isStoreFixed: auth.user.role === "staff",
  }),
}));

vi.mock("@/hooks/use-services", () => ({
  // 実物と同じく、店舗を選んだときはその店舗のメニューだけを返す (null は全店舗)。
  useServiceList: (storeId: string | null) => ({
    serviceList: storeId ? services.filter((s) => s.storeId === storeId) : services,
    storeNames: new Map([["store-1", "和歌山店"]]),
    isPending: false,
  }),
}));

// 権限導出 (canManageMenus / canEditSelected) の検証が目的なので、
// 子コンポーネントは受け取った props を可視化するだけの stub にする。
// spec 012: stub は、service が null になって消えるときに、受け取った onCloseAutoFocus を呼ぶ
// (Radix が閉じた後に呼ぶ道の代わり)。呼んだときの defaultPrevented は closeEvents に残す。
const closeEvents: boolean[] = [];

vi.mock("@/components/menu/service-detail-panel", () => ({
  ServiceDetailPanel: ({
    service,
    canEdit,
    onClose,
    onDeleted,
    onCloseAutoFocus,
  }: {
    service: Service | null;
    canEdit: boolean;
    onClose: () => void;
    onDeleted?: (id: string) => void;
    onCloseAutoFocus?: (event: Event) => void;
  }) => {
    const previous = useRef<Service | null>(null);
    useEffect(() => {
      if (previous.current && !service) {
        const event = new Event("closeautofocus", { cancelable: true });
        onCloseAutoFocus?.(event);
        closeEvents.push(event.defaultPrevented);
      }
      previous.current = service;
    }, [service, onCloseAutoFocus]);
    if (!service) return null;
    return (
      <div>
        <span>panel:{service.id}:canEdit={String(canEdit)}</span>
        <button type="button" onClick={onClose}>stub-close</button>
        <button
          type="button"
          onClick={() => {
            onDeleted?.(service.id);
            onClose();
          }}
        >
          stub-delete
        </button>
      </div>
    );
  },
}));

vi.mock("@/components/menu/service-create-dialog", () => ({
  ServiceCreateDialog: () => <div>create-dialog</div>,
}));

import MenuPage from "./menu";

const makeService = (id: string, storeId: string, overrides: Partial<Service> = {}): Service => ({
  id,
  storeId,
  name: "脱毛｜全身",
  durationMinutes: 60,
  priceLabel: null,
  priceAmount: null,
  comboPriceAmount: null,
  comboWithPrefix: null,
  active: true,
  mensMenu: false,
  ...overrides,
});

beforeEach(() => {
  auth = { user: { role: "owner", storeId: null }, isPrivileged: true };
  services = [makeService("service-1", "store-1")];
  selectedStoreId = null;
  closeEvents.length = 0;
});

describe("MenuPage 権限マトリクス", () => {
  it("owner は追加ボタンが見え、選択したメニューを編集できる", async () => {
    const user = userEvent.setup();
    render(<MenuPage />);

    expect(screen.getByRole("button", { name: "+ 追加" })).toBeTruthy();
    await user.click(screen.getByText("脱毛｜全身"));
    expect(screen.getByText("panel:service-1:canEdit=true")).toBeTruthy();
  });

  it("自店舗の staff は追加ボタンが見え、自店舗メニューを編集できる", async () => {
    auth = { user: { role: "staff", storeId: "store-1" }, isPrivileged: false };
    const user = userEvent.setup();
    render(<MenuPage />);

    expect(screen.getByRole("button", { name: "+ 追加" })).toBeTruthy();
    await user.click(screen.getByText("脱毛｜全身"));
    expect(screen.getByText("panel:service-1:canEdit=true")).toBeTruthy();
  });

  it("staff が他店舗のメニューを開いても編集は出ない (防御的ゲート)", async () => {
    auth = { user: { role: "staff", storeId: "store-1" }, isPrivileged: false };
    services = [makeService("service-2", "store-2")];
    const user = userEvent.setup();
    render(<MenuPage />);

    await user.click(screen.getByText("脱毛｜全身"));
    expect(screen.getByText("panel:service-2:canEdit=false")).toBeTruthy();
  });

  it("店舗未紐付けの staff には追加ボタンを出さない", () => {
    auth = { user: { role: "staff", storeId: null }, isPrivileged: false };
    render(<MenuPage />);

    expect(screen.queryByRole("button", { name: "+ 追加" })).toBeNull();
    expect(screen.queryByText("create-dialog")).toBeNull();
  });
});

// spec 012 US1: 既定では使っている (有効な) メニューだけを出し、無効のメニューは操作で出す。
// 期待値は固定の値で書く (試験の中で、画面と同じ絞り込みの計算をしない)。
const TOGGLE_NAME = /^無効のメニューも表示（\d+件）$/;

// サーバーの順 (予約画面と同じ並び) のまま渡す。無効のメニューも規則の位置に混ざる。
const mixedServices = (): Service[] => [
  makeService("svc-a", "store-1", { name: "テスト脱毛｜全身" }),
  makeService("svc-d", "store-1", { name: "テスト脱毛｜旧コース", active: false }),
  makeService("svc-b", "store-1", { name: "テストフェイシャル｜光" }),
  makeService("svc-e", "store-1", { name: "テストマッサージ｜旧", active: false }),
  makeService("svc-c", "store-1", { name: "テストネイル｜ジェル" }),
];

const rowLabels = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.getAttribute("aria-label"));

describe("MenuPage 無効のメニューの表示 (spec 012 US1)", () => {
  it("既定では有効なメニューだけが並び、無効のメニューの表示は選ばれていない", () => {
    services = mixedServices();
    render(<MenuPage />);

    expect(rowLabels()).toEqual([
      "テスト脱毛｜全身の詳細を開く",
      "テストフェイシャル｜光の詳細を開く",
      "テストネイル｜ジェルの詳細を開く",
    ]);
    const toggle = screen.getByRole("checkbox", { name: "無効のメニューも表示（2件）" });
    expect((toggle as HTMLInputElement).checked).toBe(false);
  });

  it("選ぶと無効のメニューも「無効」の印付きで規則の位置に出て、有効な行の順は変わらず、もう一度選ぶと隠れる", async () => {
    services = mixedServices();
    const user = userEvent.setup();
    render(<MenuPage />);

    await user.click(screen.getByRole("checkbox", { name: "無効のメニューも表示（2件）" }));

    expect(rowLabels()).toEqual([
      "テスト脱毛｜全身の詳細を開く",
      "テスト脱毛｜旧コースの詳細を開く",
      "テストフェイシャル｜光の詳細を開く",
      "テストマッサージ｜旧の詳細を開く",
      "テストネイル｜ジェルの詳細を開く",
    ]);
    const inactiveRow = screen.getByRole("row", { name: "テスト脱毛｜旧コースの詳細を開く" });
    // jsdom has no CSS: the 状態 cell copy and the narrow-screen name-cell copy both exist.
    expect(within(inactiveRow).getAllByText("無効")).toHaveLength(2);
    const activeRow = screen.getByRole("row", { name: "テスト脱毛｜全身の詳細を開く" });
    expect(within(activeRow).getByText("有効")).toBeTruthy();

    await user.click(screen.getByRole("checkbox", { name: "無効のメニューも表示（2件）" }));
    expect(rowLabels()).toEqual([
      "テスト脱毛｜全身の詳細を開く",
      "テストフェイシャル｜光の詳細を開く",
      "テストネイル｜ジェルの詳細を開く",
    ]);
  });

  it("隠れている件数が 0 件でも、操作は出ていて押せる (戻り先を消さない)", () => {
    services = [makeService("svc-a", "store-1", { name: "テスト脱毛｜全身" })];
    render(<MenuPage />);

    const toggle = screen.getByRole("checkbox", { name: "無効のメニューも表示（0件）" });
    expect((toggle as HTMLInputElement).disabled).toBe(false);
  });

  it("有効なメニューが 0 件で無効が 1 件以上なら案内を出し、メニューが 1 件も無ければ今の文のまま", async () => {
    services = [makeService("svc-d", "store-1", { name: "テスト脱毛｜旧コース", active: false })];
    const user = userEvent.setup();
    const { unmount } = render(<MenuPage />);

    expect(
      screen.getByText(
        "使っているメニューがありません。無効のメニューを見るには、「無効のメニューも表示」を選んでください。",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("メニューがありません")).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: "無効のメニューも表示（1件）" }));
    expect(rowLabels()).toEqual(["テスト脱毛｜旧コースの詳細を開く"]);
    expect(screen.queryByText(/使っているメニューがありません/)).toBeNull();

    unmount();
    services = [];
    render(<MenuPage />);
    expect(screen.getByText("メニューがありません")).toBeTruthy();
    expect(screen.queryByText(/使っているメニューがありません/)).toBeNull();
  });

  it("店舗を切り替えても選びは残り、件数だけが変わる。開き直す (マウントし直す) と選ばれていない状態に戻る", async () => {
    services = [
      makeService("svc-a", "store-1", { name: "テスト脱毛｜全身" }),
      makeService("svc-d", "store-1", { name: "テスト脱毛｜旧コース", active: false }),
      makeService("svc-f", "store-2", { name: "テストネイル｜ジェル" }),
      makeService("svc-g", "store-2", { name: "テストネイル｜旧", active: false }),
      makeService("svc-h", "store-2", { name: "テストフットケア｜旧", active: false }),
    ];
    selectedStoreId = "store-1";
    const user = userEvent.setup();
    const { rerender, unmount } = render(<MenuPage />);

    await user.click(screen.getByRole("checkbox", { name: "無効のメニューも表示（1件）" }));
    selectedStoreId = "store-2";
    rerender(<MenuPage />);

    const toggle = screen.getByRole("checkbox", { name: "無効のメニューも表示（2件）" });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(rowLabels()).toEqual([
      "テストネイル｜ジェルの詳細を開く",
      "テストネイル｜旧の詳細を開く",
      "テストフットケア｜旧の詳細を開く",
    ]);

    unmount();
    render(<MenuPage />);
    const reopened = screen.getByRole("checkbox", { name: "無効のメニューも表示（2件）" });
    expect((reopened as HTMLInputElement).checked).toBe(false);
  });

  it("全店舗 (selectedStoreId が null) の件数は全店舗の無効の数で、店舗を選ぶとその店舗の数になる", () => {
    services = [
      makeService("svc-a", "store-1", { name: "テスト脱毛｜全身" }),
      makeService("svc-d", "store-1", { name: "テスト脱毛｜旧コース", active: false }),
      makeService("svc-f", "store-2", { name: "テストネイル｜ジェル" }),
      makeService("svc-g", "store-2", { name: "テストネイル｜旧", active: false }),
      makeService("svc-h", "store-2", { name: "テストフットケア｜旧", active: false }),
    ];
    const { rerender } = render(<MenuPage />);
    expect(screen.getByRole("checkbox", { name: "無効のメニューも表示（3件）" })).toBeTruthy();

    selectedStoreId = "store-1";
    rerender(<MenuPage />);
    expect(screen.getByRole("checkbox", { name: "無効のメニューも表示（1件）" })).toBeTruthy();
  });

  it("切り替えると role=status に結果が出る (件数は切り替えた時点の隠れていた件数)", async () => {
    services = mixedServices();
    const user = userEvent.setup();
    render(<MenuPage />);

    await user.click(screen.getByRole("checkbox", { name: TOGGLE_NAME }));
    expect(screen.getByRole("status").textContent).toBe("無効のメニューを 2 件表示しました");

    await user.click(screen.getByRole("checkbox", { name: TOGGLE_NAME }));
    expect(screen.getByRole("status").textContent).toBe("無効のメニューを隠しました");
  });

  it("メンズの印は有効なメニューに今どおり出る", () => {
    services = [
      makeService("svc-m", "store-1", { name: "テストメンズ｜施術", mensMenu: true }),
      makeService("svc-a", "store-1", { name: "テスト脱毛｜全身" }),
    ];
    render(<MenuPage />);

    const mensRow = screen.getByRole("row", { name: "テストメンズ｜施術の詳細を開く" });
    expect(within(mensRow).getAllByText("メンズ")).toHaveLength(2);
    const plainRow = screen.getByRole("row", { name: "テスト脱毛｜全身の詳細を開く" });
    expect(within(plainRow).queryByText("メンズ")).toBeNull();
  });

  it("狭い画面（sm 未満）では、無効の印を名前のセルに出し、状態の列を隠す", async () => {
    services = [
      makeService("svc-a", "store-1", { name: "テスト脱毛｜全身" }),
      makeService("svc-b", "store-1", { name: "テスト脱毛｜旧コース", active: false }),
      makeService("svc-m", "store-1", { name: "テストメンズ｜施術", mensMenu: true }),
    ];
    render(<MenuPage />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: /無効のメニューも表示/ }));
    const inactiveRow = screen.getByRole("row", { name: "テスト脱毛｜旧コースの詳細を開く" });
    const cells = within(inactiveRow).getAllByRole("cell");
    const mark = within(cells[0]).getByText("無効");
    expect(mark.closest(".sm\\:hidden")).not.toBeNull();
    expect(screen.getByRole("columnheader", { name: "状態" }).className).toContain("max-sm:hidden");
    expect(cells[cells.length - 1].className).toContain("max-sm:hidden");

    const activeRow = screen.getByRole("row", { name: "テスト脱毛｜全身の詳細を開く" });
    const activeFirst = within(activeRow).getAllByRole("cell")[0];
    expect(activeFirst.querySelector(".sm\\:hidden")).toBeNull();
    expect(activeFirst.textContent).toBe("テスト脱毛｜全身");

    const mensRow = screen.getByRole("row", { name: "テストメンズ｜施術の詳細を開く" });
    const mensMark = within(within(mensRow).getAllByRole("cell")[0]).getByText("メンズ");
    expect(mensMark.closest(".sm\\:hidden")).not.toBeNull();
  });

  it("隠す条件は有効かどうかだけで、ネイル・フットケアなどの種類の有効なメニューも既定の一覧に出る", () => {
    services = [
      makeService("svc-n", "store-1", { name: "テストネイル｜ジェル" }),
      makeService("svc-f", "store-1", { name: "テストフットケア｜基本" }),
      makeService("svc-u", "store-1", { name: "種類の無いメニュー" }),
    ];
    render(<MenuPage />);

    expect(rowLabels()).toEqual([
      "テストネイル｜ジェルの詳細を開く",
      "テストフットケア｜基本の詳細を開く",
      "種類の無いメニューの詳細を開く",
    ]);
  });

  // US1 の 8: どの役割でも同じ規則で隠れる・出る (見られる範囲は useServiceList が決める。ここは表示の規則だけ)。
  it.each<[string, AuthState]>([
    ["owner", { user: { role: "owner", storeId: null }, isPrivileged: true }],
    ["system_admin", { user: { role: "system_admin", storeId: null }, isPrivileged: true }],
    ["自店舗の staff", { user: { role: "staff", storeId: "store-1" }, isPrivileged: false }],
    ["店舗未紐付けの staff", { user: { role: "staff", storeId: null }, isPrivileged: false }],
  ])("%s でも、既定では有効だけが並び、「無効のメニューも表示」で無効が出る", async (_role, state) => {
    auth = state;
    services = mixedServices();
    const user = userEvent.setup();
    render(<MenuPage />);

    expect(rowLabels()).toHaveLength(3);
    await user.click(screen.getByRole("checkbox", { name: "無効のメニューも表示（2件）" }));
    expect(rowLabels()).toHaveLength(5);
  });

  // FR-015: キーボードだけで操作できる。
  it("Tab で「無効のメニューも表示」に届き、Space で切り替えられる", async () => {
    services = mixedServices();
    const user = userEvent.setup();
    render(<MenuPage />);
    const toggle = screen.getByRole("checkbox", { name: TOGGLE_NAME });

    for (let i = 0; i < 10 && document.activeElement !== toggle; i += 1) await user.tab();
    expect(document.activeElement).toBe(toggle);

    await user.keyboard(" ");
    expect(rowLabels()).toHaveLength(5);
    expect((toggle as HTMLInputElement).checked).toBe(true);
  });
});

// spec 012 US2: 選んでいた行が消えたら、パネルを閉じてフォーカスを「無効のメニューも表示」へ渡す。
// 行が残るなら開いた行へ戻す。パネルは stub (service が null になると onCloseAutoFocus を呼ぶ)。
describe("MenuPage 閉じた後のフォーカス (spec 012 US2)", () => {
  const active = (): Service[] => [
    makeService("svc-a", "store-1", { name: "テスト脱毛｜全身" }),
    makeService("svc-b", "store-1", { name: "テストフェイシャル｜光" }),
    makeService("svc-d", "store-1", { name: "テストネイル｜旧", active: false }),
  ];
  const rowA = () => screen.getByRole("row", { name: "テスト脱毛｜全身の詳細を開く" });
  const toggle = () => screen.getByRole("checkbox", { name: TOGGLE_NAME });

  it("開いた行が読み込み直しで消えると、パネルが消え、onCloseAutoFocus が呼ばれ、フォーカスは checkbox に行く", async () => {
    services = active();
    const user = userEvent.setup();
    const { rerender } = render(<MenuPage />);
    await user.click(rowA());
    expect(screen.getByText("panel:svc-a:canEdit=true")).toBeTruthy();

    services = [{ ...services[0], active: false }, services[1], services[2]];
    rerender(<MenuPage />);

    expect(screen.queryByText(/^panel:/)).toBeNull();
    expect(screen.queryByRole("row", { name: "テスト脱毛｜全身の詳細を開く" })).toBeNull();
    expect(closeEvents).toEqual([true]);
    expect(document.activeElement).toBe(toggle());
  });

  it("消えた後に同じ ID のメニューが戻っても、パネルは勝手に開き直らない", async () => {
    services = active();
    const user = userEvent.setup();
    const { rerender } = render(<MenuPage />);
    await user.click(rowA());
    const original = services;

    services = [{ ...original[0], active: false }, original[1], original[2]];
    rerender(<MenuPage />);
    expect(screen.queryByText(/^panel:/)).toBeNull();

    services = original;
    rerender(<MenuPage />);
    expect(screen.queryByText(/^panel:/)).toBeNull();
    expect(toggle()).toBeTruthy();
  });

  it("利用者が閉じて行が残るときは、フォーカスが開いた行へ戻る", async () => {
    services = active();
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());

    await user.click(screen.getByRole("button", { name: "stub-close" }));

    expect(closeEvents).toEqual([true]);
    expect(document.activeElement).toBe(rowA());
  });

  it("削除の成功の後、「無効のメニューも表示」が選ばれていなければ、再取得が遅くて行が残っていても checkbox へ移す", async () => {
    services = active();
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());

    await user.click(screen.getByRole("button", { name: "stub-delete" }));

    expect(rowA()).toBeTruthy();
    expect(closeEvents).toEqual([true]);
    expect(document.activeElement).toBe(toggle());
  });

  it("削除の成功の後、「無効のメニューも表示」が選ばれていれば、フォーカスは行へ戻る", async () => {
    services = active();
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(toggle());
    await user.click(rowA());

    await user.click(screen.getByRole("button", { name: "stub-delete" }));

    expect(closeEvents).toEqual([true]);
    expect(document.activeElement).toBe(rowA());
  });

  it("「無効のメニューも表示」が選ばれているときの無効化は、行が残り、パネルは開いたまま", async () => {
    services = active();
    const user = userEvent.setup();
    const { rerender } = render(<MenuPage />);
    await user.click(toggle());
    await user.click(rowA());

    services = [{ ...services[0], active: false }, services[1], services[2]];
    rerender(<MenuPage />);

    expect(screen.getByText("panel:svc-a:canEdit=true")).toBeTruthy();
    expect(within(rowA()).getAllByText("無効")).toHaveLength(2);
    expect(closeEvents).toEqual([]);
  });

  it("選びを外して、開いている無効のメニューの行が消えるときは、パネルが閉じ、フォーカスは checkbox のまま (画面の状態から導く守り)", async () => {
    services = active();
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(toggle());
    await user.click(screen.getByRole("row", { name: "テストネイル｜旧の詳細を開く" }));
    expect(screen.getByText("panel:svc-d:canEdit=true")).toBeTruthy();

    await user.click(toggle());

    expect(screen.queryByText(/^panel:/)).toBeNull();
    expect(closeEvents).toEqual([true]);
    expect(document.activeElement).toBe(toggle());
  });

  it("フォーカスのある行が、閉じた後に消えたとき、フォーカスは checkbox へ行く", async () => {
    services = active();
    const user = userEvent.setup();
    const { rerender } = render(<MenuPage />);
    await user.click(rowA());
    await user.click(screen.getByRole("button", { name: "stub-close" }));
    expect(document.activeElement).toBe(rowA());

    services = [services[1], services[2]];
    rerender(<MenuPage />);

    await waitFor(() => expect(document.activeElement).toBe(toggle()));
  });

  it("フォーカスが行に無いときは、行が消えても動かさない", async () => {
    services = active();
    const { rerender } = render(<MenuPage />);
    const rowB = screen.getByRole("row", { name: "テストフェイシャル｜光の詳細を開く" });
    rowB.focus();
    expect(toggle()).toBeTruthy();

    services = [services[1], services[2]];
    rerender(<MenuPage />);
    await Promise.resolve();

    expect(document.activeElement).toBe(rowB);
  });

  it("フォーカスがどこにも無い (body) ときも、行が消えて checkbox へ動かさない", async () => {
    services = active();
    const { rerender } = render(<MenuPage />);
    expect(document.activeElement).toBe(document.body);

    services = [services[1], services[2]];
    rerender(<MenuPage />);
    await Promise.resolve();

    expect(document.activeElement).toBe(document.body);
    expect(toggle()).toBeTruthy();
  });

  it("同じ行の再描画 (付け替え) では、フォーカスを動かさない", async () => {
    services = active();
    const { rerender } = render(<MenuPage />);
    rowA().focus();
    expect(toggle()).toBeTruthy();

    services = [{ ...services[0], priceLabel: "¥1,000" }, services[1], services[2]];
    rerender(<MenuPage />);
    await Promise.resolve();

    expect(document.activeElement).toBe(rowA());
  });

  it("付け替えの直後にフォーカスが外れても、行が DOM に残っていれば checkbox へ動かさない", async () => {
    services = active();
    const { rerender } = render(<MenuPage />);
    rowA().focus();
    expect(toggle()).toBeTruthy();

    services = [{ ...services[0], priceLabel: "¥1,000" }, services[1], services[2]];
    rerender(<MenuPage />);
    // 付け替えで積まれた確認 (microtask) は、この同期の処理の後で走る。
    (document.activeElement as HTMLElement).blur();
    await Promise.resolve();

    expect(document.activeElement).toBe(document.body);
    expect(rowA()).toBeTruthy();
  });
});
