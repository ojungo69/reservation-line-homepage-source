import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Service } from "@/types/api";

// spec 012 US2 (T014): 本物の ServiceDetailPanel と Sheet で、閉じた後のフォーカスの行き先を確かめる。
// メニューの一覧は外のストアから読ませ、行が消える・戻るを、試験が時期を決めて起こす。
const menuStore = vi.hoisted(() => {
  let current: unknown[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: unknown[]) {
      current = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

// 選んでいる店舗。店舗の切り替え (selectStore) が起こす再描画を、試験が時期を決めて起こす。
const storeSelection = vi.hoisted(() => {
  let current: string | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: string | null) {
      current = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

const updateService = vi.fn();
const deleteService = vi.fn();

// ログインの役割。既定は owner で、店舗スタッフの試験だけが入れ替える。
const OWNER = { user: { role: "owner", storeId: null as string | null }, isPrivileged: true };
const auth = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => auth.current,
}));
vi.mock("@/hooks/use-settings", () => ({
  useSettings: () => ({ isError: false, refetch: vi.fn() }),
}));
vi.mock("@/hooks/use-stores", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useStores: () => ({
      stores: [
        { id: "store-1", name: "テスト中央店" },
        { id: "store-2", name: "テスト南店" },
      ],
      selectedStoreId: useSyncExternalStore(storeSelection.subscribe, storeSelection.get),
      selectStore: storeSelection.set,
      isStoreFixed: false,
    }),
  };
});
vi.mock("@/hooks/use-services", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useServiceList: () => ({
      serviceList: useSyncExternalStore(menuStore.subscribe, menuStore.get) as Service[],
      storeNames: new Map([["store-1", "テスト中央店"]]),
      isPending: false,
    }),
    useServiceUpdate: () => ({ mutate: updateService, isPending: false }),
    useServiceDelete: () => ({ mutate: deleteService, isPending: false }),
  };
});
vi.mock("@/components/menu/service-create-dialog", () => ({
  ServiceCreateDialog: () => null,
}));

import MenuPage from "./menu";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";

const makeService = (id: string, name: string, overrides: Partial<Service> = {}): Service => ({
  id,
  storeId: "store-1",
  name,
  durationMinutes: 60,
  priceLabel: null,
  priceAmount: null,
  comboPriceAmount: null,
  comboWithPrefix: null,
  active: true,
  mensMenu: false,
  ...overrides,
});

const initial = (): Service[] => [
  makeService("svc-a", "テスト脱毛｜全身"),
  makeService("svc-b", "テストフェイシャル｜光"),
  makeService("svc-d", "テストネイル｜旧", { active: false }),
];
const set = (next: Service[]) => act(() => menuStore.set(next));
const current = () => menuStore.get() as Service[];

// jsdom は animationName を既定で none と読み、Radix の Presence が閉じる動きを待たずに外す。
// data-state が closed の要素に、閉じる動きの名前を読ませ、animationend を試験が後から送る。
const CLOSING_ANIMATION = "test-closing";
let getComputedStyleSpy: ReturnType<typeof vi.spyOn> | null = null;

function stubClosingAnimation() {
  const original = window.getComputedStyle.bind(window);
  getComputedStyleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const real = original(element, pseudo);
    if (!(element instanceof Element) || !element.hasAttribute("data-state")) return real;
    return new Proxy(real, {
      get(target, property) {
        if (property === "animationName") {
          return element.getAttribute("data-state") === "closed" ? CLOSING_ANIMATION : "none";
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
}

function animationEnd() {
  const event = new Event("animationend", { bubbles: true });
  Object.defineProperty(event, "animationName", { value: CLOSING_ANIMATION });
  return event;
}

// 閉じる動きの終わり。確認のダイアログ (200ms) が先、パネル (300ms) が後。FocusScope が閉じた後の
// フォーカスを返す setTimeout(0) まで待つ。
async function finishClosing() {
  const closed = () => Array.from(document.querySelectorAll('[data-state="closed"]'));
  const alertFirst = [
    ...closed().filter((element) => element.getAttribute("role") === "alertdialog"),
    ...closed().filter((element) => element.getAttribute("role") !== "alertdialog"),
  ];
  for (const element of alertFirst) {
    act(() => {
      element.dispatchEvent(animationEnd());
    });
    // 外れた後に FocusScope が setTimeout(0) で返す。外れる前に積んだ待ちでは足りない。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

const toggle = () => screen.getByRole("checkbox", { name: /^無効のメニューも表示（\d+件）$/ });
const rowA = () => screen.getByRole("row", { name: "テスト脱毛｜全身の詳細を開く" });

beforeEach(() => {
  auth.current = OWNER;
  menuStore.set(initial());
  storeSelection.set(null);
  updateService.mockReset();
  deleteService.mockReset();
  stubClosingAnimation();
});

afterEach(() => {
  getComputedStyleSpy?.mockRestore();
  getComputedStyleSpy = null;
});

describe("探り: Radix の閉じた後のフォーカス (jsdom)", () => {
  it("トリガーの無い Sheet は、onCloseAutoFocus が呼ばれ、何もしなければフォーカスは body に落ちる", async () => {
    const onCloseAutoFocus = vi.fn();
    function Probe({ open }: Readonly<{ open: boolean }>) {
      return (
        <>
          <button type="button">外のボタン</button>
          <Sheet open={open}>
            <SheetContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}>
              <SheetTitle>探り</SheetTitle>
              <button type="button">中のボタン</button>
            </SheetContent>
          </Sheet>
        </>
      );
    }
    const { rerender } = render(<Probe open />);
    screen.getByRole("button", { name: "外のボタン", hidden: true }).focus();
    rerender(<Probe open={false} />);
    await finishClosing();

    expect(onCloseAutoFocus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
  });

  it("onCloseAutoFocus で preventDefault して focus() すれば、その要素にフォーカスが残る", async () => {
    function Probe({ open }: Readonly<{ open: boolean }>) {
      return (
        <>
          <button type="button">戻り先</button>
          <Sheet open={open}>
            <SheetContent
              aria-describedby={undefined}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                document.getElementById("probe-target")?.focus();
              }}
            >
              <SheetTitle>探り</SheetTitle>
            </SheetContent>
          </Sheet>
          <button type="button" id="probe-target">
            行き先
          </button>
        </>
      );
    }
    const { rerender } = render(<Probe open />);
    rerender(<Probe open={false} />);
    await finishClosing();

    expect(document.activeElement).toBe(document.getElementById("probe-target"));
  });
});

describe("メニューの画面: 詳細パネルを閉じた後のフォーカス", () => {
  it("パネルが開いている間に行が一覧から外れると、パネルが閉じ、フォーカスは「無効のメニューも表示」に行く", async () => {
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());
    expect(screen.getByRole("dialog")).toBeTruthy();

    set(current().map((service) => (service.id === "svc-a" ? { ...service, active: false } : service)));
    await finishClosing();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("row", { name: "テスト脱毛｜全身の詳細を開く" })).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });

  it("利用者が Esc で閉じ、行が残るとき、フォーカスは開いた行へ戻る", async () => {
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());

    await user.keyboard("{Escape}");
    await finishClosing();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(rowA());
  });

  it("利用者が閉じるボタンで閉じ、行が残るとき、フォーカスは開いた行へ戻る", async () => {
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());

    await user.click(screen.getByRole("button", { name: "閉じる" }));
    await finishClosing();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(rowA());
  });

  it("削除の成功 (無効を出していない): 行が閉じる動きの前に消えても、フォーカスは checkbox", async () => {
    deleteService.mockImplementation((id: string, options: { onSuccess?: () => void; onSettled?: () => void }) => {
      menuStore.set(current().map((service) => (service.id === id ? { ...service, active: false } : service)));
      options.onSuccess?.();
      options.onSettled?.();
    });
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());
    await user.click(screen.getByRole("button", { name: "削除" }));
    await user.click(screen.getByRole("button", { name: "削除する" }));
    await finishClosing();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("row", { name: "テスト脱毛｜全身の詳細を開く" })).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });

  it("削除の成功 (無効を出していない): 行が閉じる動きの後まで残っていても、フォーカスは checkbox のまま", async () => {
    deleteService.mockImplementation((_id: string, options: { onSuccess?: () => void; onSettled?: () => void }) => {
      options.onSuccess?.();
      options.onSettled?.();
    });
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());
    await user.click(screen.getByRole("button", { name: "削除" }));
    await user.click(screen.getByRole("button", { name: "削除する" }));
    await finishClosing();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(rowA()).toBeTruthy();
    expect(document.activeElement).toBe(toggle());

    set(current().map((service) => (service.id === "svc-a" ? { ...service, active: false } : service)));
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(toggle());
  });

  it("削除の成功 (無効を出している): 行は無効のメニューとして残り、フォーカスはその行へ戻る", async () => {
    deleteService.mockImplementation((id: string, options: { onSuccess?: () => void; onSettled?: () => void }) => {
      menuStore.set(current().map((service) => (service.id === id ? { ...service, active: false } : service)));
      options.onSuccess?.();
      options.onSettled?.();
    });
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(toggle());
    await user.click(rowA());
    await user.click(screen.getByRole("button", { name: "削除" }));
    await user.click(screen.getByRole("button", { name: "削除する" }));
    await finishClosing();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(rowA());
  });
});

describe("メニューの画面: 閉じる動きの間の表示と、読み上げの案内", () => {
  it("無効化で行が一覧から外れ、パネルが閉じる動きの間も、メニューの名前を出し続け、骨組みに替えない", async () => {
    updateService.mockImplementation((payload: { id: string; active: boolean }) => {
      menuStore.set(current().map((service) => (service.id === payload.id ? { ...service, active: payload.active } : service)));
    });
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());
    await user.click(screen.getByRole("button", { name: "無効化" }));

    // 行は外れ、パネルは閉じる動きの途中 (animationend はまだ送らない)。この動きは試験の模擬で、今のビルドの Sheet は
    // 閉じる動きの CSS を持たず即座に外れる。この試験が確かめるのは、動きがあっても中身を保つ ref の働きまで。
    expect(screen.queryByRole("row", { name: "テスト脱毛｜全身の詳細を開く" })).toBeNull();
    const closing = document.querySelector('[role="dialog"][data-state="closed"]');
    expect(closing).not.toBeNull();
    expect(closing?.textContent).toContain("テスト脱毛｜全身");
    expect(closing?.querySelector(".animate-pulse")).toBeNull();

    await finishClosing();
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
  });

  it("店舗スタッフでも、無効化で行が外れて閉じる動きの間、開いていたメニューの「編集」「無効化」「削除」を出し続ける", async () => {
    auth.current = { user: { role: "staff", storeId: "store-1" }, isPrivileged: false };
    updateService.mockImplementation((payload: { id: string; active: boolean }) => {
      menuStore.set(current().map((service) => (service.id === payload.id ? { ...service, active: payload.active } : service)));
    });
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());
    await user.click(screen.getByRole("button", { name: "無効化" }));

    // owner と同じく、閉じる間のパネルは開いていたメニューのまま見せる。ボタンだけ消えると中身が途中で変わる。
    const closing = document.querySelector('[role="dialog"][data-state="closed"]');
    expect(closing).not.toBeNull();
    const names = Array.from(closing?.querySelectorAll("button") ?? []).map((button) => button.textContent);
    expect(names).toEqual(expect.arrayContaining(["編集", "無効化", "削除"]));

    await finishClosing();
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
  });

  it("閉じる動きの間に残った「削除」を押しても、確認のダイアログは開かない", async () => {
    updateService.mockImplementation((payload: { id: string; active: boolean }) => {
      menuStore.set(current().map((service) => (service.id === payload.id ? { ...service, active: payload.active } : service)));
    });
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(rowA());
    await user.click(screen.getByRole("button", { name: "無効化" }));

    const closing = document.querySelector('[role="dialog"][data-state="closed"]');
    expect(closing).not.toBeNull();
    // 閉じる動きの間も、パネルの中のボタンは残る。押されても、押す先のメニューが無いので何も起こさない。
    fireEvent.click(screen.getByRole("button", { name: "削除", hidden: true }));

    expect(screen.queryByRole("alertdialog", { hidden: true })).toBeNull();
    await finishClosing();
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
    expect(screen.queryByRole("alertdialog", { hidden: true })).toBeNull();
  });

  it("「無効のメニューも表示」の結果の案内は、店舗を切り替えたら消え、前の店舗の件数を残さない", async () => {
    const user = userEvent.setup();
    render(<MenuPage />);
    await user.click(toggle());
    expect(screen.getByRole("status").textContent).toBe("無効のメニューを 1 件表示しました");

    act(() => storeSelection.set("store-2"));

    expect(screen.getByRole("status").textContent).toBe("");
  });
});
