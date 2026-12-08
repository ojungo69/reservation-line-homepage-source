import { useEffect, useLayoutEffect, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHUNK_RELOAD_FLAG } from "@/components/error-boundary";
import { createQueryWrapper, createTestQueryClient } from "@/test-utils/query-client";
import defaultTheme from "tailwindcss/defaultTheme";

const reconcile = vi.fn();
// The signed-in admin, as the next /me read gives it (UX-26).
const OWNER = { role: "owner", email: "owner@example.com", storeId: null as string | null };
const STAFF = { role: "staff", email: "owner@example.com", storeId: "store-1" };
const auth = vi.hoisted(() => ({ user: null as null | { role: string; email: string; storeId: string | null } }));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: auth.user, isPrivileged: auth.user?.role !== "staff" }),
}));
// The real useStores and StoreProvider run; only the settings fetch is stubbed.
vi.mock("@/hooks/use-settings", () => ({
  useSettingsSelect: (select: (data: unknown) => unknown) => ({
    data: select({
      ok: true,
      settings: { stores: [{ id: "store-1", name: "本店" }, { id: "store-2", name: "支店" }] },
    }),
    isPending: false,
  }),
}));
vi.mock("@/hooks/use-reservations", () => ({
  usePendingReservations: () => ({ data: { ok: true, reservations: [] } }),
}));
vi.mock("@/hooks/use-admin-push", () => ({ useAdminPushReconcile: () => reconcile() }));
// Opens and closes the way the real palette does: Cmd/Ctrl+K toggles it, and
// every close goes through onOpenChange(false).
vi.mock("@/components/command-palette", async () => {
  const React = await import("react");
  return {
    CommandPalette: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) => {
      React.useEffect(() => {
        const handler = (event: KeyboardEvent) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "k") {
            event.preventDefault();
            onOpenChange(!open);
          }
        };
        document.addEventListener("keydown", handler);
        return () => document.removeEventListener("keydown", handler);
      }, [open, onOpenChange]);
      return open ? (
        <div role="dialog" aria-label="ページ移動">
          <button type="button" onClick={() => onOpenChange(false)}>
            閉じる
          </button>
        </div>
      ) : null;
    },
  };
});

import { DOCKED_QUERY } from "@/hooks/use-media-query";
import AppShellV2 from "./app-shell-v2";
import { useShellV2 } from "./shell-context";

// A matchMedia whose docked breakpoint the test can flip, firing "change" the way
// a rotation or a window resize does. The real useMediaQuery and useTheme read it.
let wide = true;
const listeners = new Set<() => void>();
const setWide = (value: boolean) =>
  act(() => {
    wide = value;
    for (const listener of listeners) listener();
  });

// Navigates when the test fires "test:navigate", i.e. from outside the drawer.
function NavigateFromOutside() {
  const navigate = useNavigate();
  useEffect(() => {
    const go = () => navigate("/customers");
    window.addEventListener("test:navigate", go);
    return () => window.removeEventListener("test:navigate", go);
  }, [navigate]);
  return (
    <>
      <p>予定表のページ</p>
      <button type="button">予定表のボタン</button>
    </>
  );
}

const shellTree = (path = "/") => (
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route element={<AppShellV2 />}>
        <Route index element={<NavigateFromOutside />} />
        <Route path="customers" element={<p>顧客のページ</p>} />
        <Route path="*" element={<p>見つからないページ</p>} />
      </Route>
    </Routes>
  </MemoryRouter>
);
// The shell discards a login's cached reads when another one signs in.
let client: QueryClient;
const renderShell = (path = "/") => render(shellTree(path), { wrapper: createQueryWrapper(client) });
const READS = [
  ["reservations", "2026-11-20"], ["reservations", "pending"], ["external-blocks", "2026-11-20"],
  ["settings"], ["customers", "search", "山田", null], ["sync-status"], ["customer-search", "山田"],
];
const keptReads = () => READS.filter((queryKey) => client.getQueryData(queryKey) !== undefined);
const seedReads = () => {
  for (const queryKey of [...READS, ["auth", "me"]]) client.setQueryData(queryKey, { ok: true });
  expect(keptReads()).toEqual(READS);
};

// Stands in for the calendar (T005): it draws its own top bar with the shell's
// menu button and tells the shell so, the way the calendar's bar does.
function OwnBarPage({ blockPalette = false }: Readonly<{ blockPalette?: boolean }>) {
  const shell = useShellV2();
  const setOwnTopBar = shell?.setOwnTopBar;
  useLayoutEffect(() => {
    if (!setOwnTopBar) return;
    setOwnTopBar(true);
    return () => setOwnTopBar(false);
  }, [setOwnTopBar]);
  useEffect(() => {
    shell?.setPaletteBlocked(blockPalette);
    return () => shell?.setPaletteBlocked(false);
  }, [shell, blockPalette]);
  return (
    <div role="toolbar" aria-label="予定表の上部バー">
      {shell?.showMenuButton && (
        <button ref={shell.menuButtonRef} type="button" aria-expanded={shell.menuOpen} onClick={shell.openMenu}>
          メニュー
        </button>
      )}
      {shell && (
        <button type="button" onClick={(event) => shell.openPalette(event.currentTarget)}>
          バーのページ移動
        </button>
      )}
    </div>
  );
}

const renderOwnBar = (page: ReactElement) =>
  render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route element={<AppShellV2 />}>
          <Route index element={page} />
          <Route path="customers" element={<p>顧客のページ</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
    { wrapper: createQueryWrapper(client) },
  );

const drawer = () => screen.queryByRole("dialog", { name: "メニュー" });
const palette = () => screen.queryByRole("dialog", { name: "ページ移動" });
const navs = () => screen.queryAllByRole("navigation", { name: "メインナビゲーション" });

const openDrawer = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: "メニュー" }));
  expect(drawer()).not.toBeNull();
};

const closePalette = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(within(palette() as HTMLElement).getByRole("button", { name: "閉じる" }));
  expect(palette()).toBeNull();
};

// Blur utilities on root or anything under it, variants and arbitrary values included.
const blurClasses = (root: Element) =>
  [root, ...root.querySelectorAll("*")].flatMap((el) =>
    [...el.classList].filter((token) =>
      /^!?(backdrop-|blur|glass-)/.test(token.replaceAll(/\[[^\]]*\]/g, "[]").split(":").pop() ?? ""),
    ),
  );

beforeEach(() => {
  auth.user = OWNER;
  client = createTestQueryClient();
  reconcile.mockClear();
  sessionStorage.clear();
  localStorage.clear();
  document.documentElement.classList.remove("dark");
  wide = true;
  listeners.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === DOCKED_QUERY ? wide : false;
    },
    addEventListener: (_type: "change", listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: "change", listener: () => void) => listeners.delete(listener),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AppShellV2 の役目", () => {
  it("本文へスキップのリンクと、本文の main を持つ", () => {
    renderShell();
    expect(screen.getByRole("link", { name: "本文へスキップ" }).getAttribute("href")).toBe("#main-content");
    const main = screen.getByRole("main");
    expect(main.id).toBe("main-content");
    expect(main.getAttribute("tabindex")).toBe("-1");
    expect(within(main).getByText("予定表のページ")).toBeTruthy();
    // The first render leaves focus alone; only a later page change moves it.
    expect(document.activeElement).toBe(document.body);
  });

  it("本文は今の色のままにし、カレンダーの色を持ち込まない", () => {
    renderShell();
    const classes = [...screen.getByRole("main").classList];
    expect(classes).toEqual(expect.arrayContaining(["bg-background", "text-foreground"]));
    expect(classes.filter((name) => /(^|:)(bg|text)-cal-/.test(name))).toEqual([]);
  });

  it("読み込み直しの印を消し、通知の購読を結び直す", () => {
    sessionStorage.setItem(CHUNK_RELOAD_FLAG, "1");
    renderShell();
    expect(sessionStorage.getItem(CHUNK_RELOAD_FLAG)).toBeNull();
    expect(reconcile).toHaveBeenCalled();
  });

  it("選んだ店舗を、画面を移っても保つ", async () => {
    const user = userEvent.setup();
    renderShell();
    await user.click(screen.getByRole("button", { name: "店舗を切り替え（現在：全店舗）" }));
    await user.click(screen.getByRole("menuitemradio", { name: "支店" }));
    await user.click(within(navs()[0]).getByRole("link", { name: "顧客" }));
    expect(screen.getByText("顧客のページ")).toBeTruthy();
    expect(screen.getByRole("button", { name: "店舗を切り替え（現在：支店）" })).toBeTruthy();
  });

  it("ログインや役割が変わると、前のログインが選んだ店舗を残さず、そのログインの店舗から始める", async () => {
    const user = userEvent.setup();
    const { rerender } = renderShell();
    await user.click(screen.getByRole("button", { name: "店舗を切り替え（現在：全店舗）" }));
    await user.click(screen.getByRole("menuitemradio", { name: "支店" }));
    await user.click(within(navs()[0]).getByRole("link", { name: "顧客" }));

    // Staff of 本店 get no switch, so a 支店 left selected would be a dead end.
    auth.user = STAFF;
    rerender(shellTree());
    expect(screen.getByText("顧客のページ")).toBeTruthy();
    expect(screen.getByTitle("本店")).toBeTruthy();
    expect(screen.queryByTitle("支店")).toBeNull();
  });

  // Seen on any page, so the calendar does not draw them on the way back from the chart.
  it("ログインや役割が変わると、どの画面で気付いても、前のログインで読んだものをログインの確認のほかはすべて捨てる", () => {
    const { rerender } = renderShell("/customers");
    seedReads();

    auth.user = STAFF;
    rerender(shellTree("/customers"));
    expect(screen.getByText("顧客のページ")).toBeTruthy();
    expect(keptReads()).toEqual([]);
    // Who is signed in is what the change was read from: it stays.
    expect(client.getQueryData(["auth", "me"])).toEqual({ ok: true });
  });

  // The sign-in error screen unmounts the shell, and 再取得 can bring it back under another login.
  it("外枠を出し直す間に別のログインに変わっても、前のログインで読んだものを捨てる", () => {
    const { unmount } = renderShell("/customers");
    seedReads();
    unmount();

    auth.user = STAFF;
    renderShell("/customers");
    expect(keptReads()).toEqual([]);
    expect(client.getQueryData(["auth", "me"])).toEqual({ ok: true });
  });

  // The switch can hand the cache to the current shell, which reads under another login, and back.
  it("今の外枠に切り替わって別のログインで読んだ後に、前と同じログインでこの外枠へ戻っても、読んだものを捨てる", () => {
    renderShell("/customers").unmount();

    auth.user = STAFF;
    seedReads();
    auth.user = OWNER;
    renderShell("/customers");
    expect(keptReads()).toEqual([]);
    expect(client.getQueryData(["auth", "me"])).toEqual({ ok: true });
  });

  // StrictMode re-runs the mount effect on the same shell, which is no new login.
  it("StrictMode で外枠の effect が二度走っても、捨てるのは一度だけ", () => {
    const reset = vi.spyOn(client, "resetQueries");
    // Above the wrapper, as in main.tsx: a StrictMode inside the newly mounted wrapper does not re-run effects.
    render(shellTree("/customers"), { wrapper: createQueryWrapper(client), reactStrictMode: true });
    expect(reset).toHaveBeenCalledTimes(1);
  });

  // The current shell keeps no record of whose rights they were read with.
  it("今の外枠で読んだものは、この外枠に切り替わったときに捨てる", () => {
    seedReads();
    renderShell("/customers");
    expect(keptReads()).toEqual([]);
    expect(client.getQueryData(["auth", "me"])).toEqual({ ok: true });
  });

  it("ページ移動を外枠から開く", async () => {
    const user = userEvent.setup();
    renderShell();
    await user.click(screen.getByRole("button", { name: "ページ移動 (Cmd/Ctrl+K)" }));
    expect(palette()).not.toBeNull();
  });
});

describe("AppShellV2 のフォーカス (UX-22)", () => {
  it("ページ移動を閉じると、開いたボタンへフォーカスを戻す", async () => {
    const user = userEvent.setup();
    renderShell();
    const opener = screen.getByRole("button", { name: "ページ移動 (Cmd/Ctrl+K)" });
    await user.click(opener);
    await closePalette(user);
    expect(document.activeElement).toBe(opener);
  });

  it("Safari のように押してもボタンへフォーカスが移らなくても、閉じたら開いたボタンへ戻す", async () => {
    const user = userEvent.setup();
    renderShell();
    const opener = screen.getByRole("button", { name: "ページ移動 (Cmd/Ctrl+K)" });
    // fireEvent.click, unlike user.click, does not move focus.
    fireEvent.click(opener);
    expect(document.activeElement).toBe(document.body);
    await closePalette(user);
    expect(document.activeElement).toBe(opener);
  });

  it("ページ移動を開いた場所がフォーカスを受け取れなくなっていたら、本文へフォーカスを移す", async () => {
    const user = userEvent.setup();
    renderShell();
    const main = screen.getByRole("main");
    const pageButton = screen.getByRole<HTMLButtonElement>("button", { name: "予定表のボタン" });
    pageButton.focus();
    await user.keyboard("{Control>}k{/Control}");
    pageButton.disabled = true;
    await closePalette(user);
    expect(document.activeElement).toBe(main);
  });

  it("ページ移動で戻した場所が、続く画面の切り替えで消えたら、新しい画面の本文へフォーカスを移す", async () => {
    const user = userEvent.setup();
    renderShell();
    const main = screen.getByRole("main");
    const pageButton = screen.getByRole("button", { name: "予定表のボタン" });
    pageButton.focus();
    await user.keyboard("{Control>}k{/Control}");
    await closePalette(user);
    expect(document.activeElement).toBe(pageButton);
    act(() => {
      window.dispatchEvent(new Event("test:navigate"));
    });
    expect(screen.getByText("顧客のページ")).toBeTruthy();
    expect(document.activeElement).toBe(main);
  });

  it("常設サイドバーにフォーカスがある時に画面が狭くなったら、代わりに出たメニューのボタンへ移す", () => {
    renderShell();
    within(navs()[0]).getByRole("link", { name: "顧客" }).focus();
    setWide(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "メニュー" }));
  });

  it("メニューのボタンにフォーカスがある時に画面が広がったら、本文へ移す", () => {
    wide = false;
    renderShell();
    screen.getByRole("button", { name: "メニュー" }).focus();
    setWide(true);
    expect(document.activeElement).toBe(screen.getByRole("main"));
  });

  it("まだ何も操作していない画面では、幅が変わってもフォーカスを動かさない（最初の Tab で本文へスキップに届く）", async () => {
    const user = userEvent.setup();
    renderShell();
    setWide(false);
    expect(document.activeElement).toBe(document.body);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("link", { name: "本文へスキップ" }));
  });

  it("先にフォーカスを外していた（文字のクリックなど）時は、幅が変わってもメニューのボタンへ移さない", async () => {
    renderShell();
    const link = within(navs()[0]).getByRole("link", { name: "顧客" });
    link.focus();
    link.blur();
    // A click and a resize are separate tasks in a browser, so microtasks run between.
    await Promise.resolve();
    setWide(false);
    expect(document.activeElement).toBe(document.body);
  });

  it("取り除くときに focusout を出すブラウザーでも、取り除かれた要素からはフォーカスを戻す", async () => {
    renderShell();
    const link = within(navs()[0]).getByRole("link", { name: "顧客" });
    link.focus();
    // Chrome can fire focusout (no related target) while it removes the focused
    // element. The element is gone by the next microtask, so it stays recorded.
    link.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    link.remove();
    await Promise.resolve();
    setWide(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "メニュー" }));
  });

  it("本文にフォーカスがある時は、画面の幅が変わってもフォーカスを動かさない", () => {
    renderShell();
    const pageButton = screen.getByRole("button", { name: "予定表のボタン" });
    pageButton.focus();
    setWide(false);
    expect(document.activeElement).toBe(pageButton);
    setWide(true);
    expect(document.activeElement).toBe(pageButton);
  });

  it("キーボードで開いたページ移動を閉じると、戻る先が無いので本文へフォーカスを移す", async () => {
    const user = userEvent.setup();
    renderShell();
    const main = screen.getByRole("main");
    await user.keyboard("{Control>}k{/Control}");
    await closePalette(user);
    expect(document.activeElement).toBe(main);
  });

  it("引き出しを開くと、一番下のアカウントでなく今の画面の項目へフォーカスを置く", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell("/customers");
    await openDrawer(user);
    const current = within(drawer() as HTMLElement).getByRole("link", { name: "顧客" });
    await waitFor(() => expect(document.activeElement).toBe(current));
  });

  it("今の画面がメニューに無いときは、引き出しの最初の項目へフォーカスを置く", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell("/no-such-page");
    await openDrawer(user);
    const first = within(drawer() as HTMLElement).getByRole("link", { name: /スケジュール/ });
    await waitFor(() => expect(document.activeElement).toBe(first));
  });

  it("引き出しを Esc で閉じると、メニューのボタンへフォーカスを戻す", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    const button = screen.getByRole("button", { name: "メニュー" });
    await openDrawer(user);
    await user.keyboard("{Escape}");
    expect(drawer()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it("引き出しを開いたまま 64rem（既定の文字の大きさで 1024px）以上に広がると、隠れたメニューのボタンでなく本文へフォーカスを移す", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    const main = screen.getByRole("main");
    await openDrawer(user);
    setWide(true);
    await waitFor(() => expect(document.activeElement).toBe(main));
  });

  it("ページ移動を開くと引き出しを閉じ、モーダルを重ねない (DESIGN.md §3)", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    await openDrawer(user);
    await user.keyboard("{Control>}k{/Control}");
    await waitFor(() => expect(drawer()).toBeNull());
    expect(palette()).not.toBeNull();
  });
});

describe("AppShellV2 のサイドバーと引き出し", () => {
  it("広い画面では常設のサイドバーを 1 つだけ置き、引き出しを開くボタンは出さない", () => {
    renderShell();
    expect(navs()).toHaveLength(1);
    expect(drawer()).toBeNull();
    expect(screen.queryByRole("button", { name: "メニュー" })).toBeNull();
  });

  it("狭い画面では、引き出しを開いた間だけサイドバーを 1 つ置く", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    expect(navs()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "メニュー" })).toBeTruthy();
    await openDrawer(user);
    expect(navs()).toHaveLength(1);
  });

  it("引き出しは、画面が外から変わっても閉じる", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    await openDrawer(user);
    act(() => {
      window.dispatchEvent(new Event("test:navigate"));
    });
    expect(screen.getByText("顧客のページ")).toBeTruthy();
    expect(drawer()).toBeNull();
  });

  it("引き出しは、今の画面の項目を押しても閉じ、メニューのボタンへフォーカスを戻す", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    const button = screen.getByRole("button", { name: "メニュー" });
    await openDrawer(user);
    await user.click(within(drawer() as HTMLElement).getByRole("link", { name: "スケジュール" }));
    expect(drawer()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it("広い画面の判定は Tailwind の lg と同じ値にする（lg: の付いた見た目の切り替えとずれない）", () => {
    // Vitest reads CSS as empty text, so this compares with Tailwind's JS copy of
    // the default breakpoints (the same 64rem as --breakpoint-lg in theme.css).
    expect(DOCKED_QUERY).toBe(`(min-width: ${defaultTheme.screens.lg})`);
  });

  it("画面が 64rem 以上に広がると引き出しを閉じ、また狭くなっても勝手に開かない", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    await openDrawer(user);
    setWide(true);
    expect(drawer()).toBeNull();
    expect(navs()).toHaveLength(1);
    setWide(false);
    expect(drawer()).toBeNull();
    expect(navs()).toHaveLength(0);
  });

  it("保存できない環境でも、引き出しを開き直したときに選んだテーマを保つ", async () => {
    const blocked = () => {
      throw new Error("storage blocked");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    wide = false;
    const user = userEvent.setup();
    renderShell();
    const pick = async (label: string) => {
      await user.click(screen.getByRole("button", { name: "アカウントメニュー（owner）" }));
      await user.click(screen.getByRole("menuitem", { name: label }));
    };

    await openDrawer(user);
    await pick("ライトモード");
    await pick("ダークモード");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await user.keyboard("{Escape}");
    expect(drawer()).toBeNull();

    await openDrawer(user);
    await user.click(screen.getByRole("button", { name: "アカウントメニュー（owner）" }));
    expect(screen.getByRole("menuitem", { name: "システム設定" })).toBeTruthy();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("スクロールする本文・メニューと、外枠の常設部分にぼかしを置かない (research R1 / iPad の電池)", () => {
    renderShell();
    // The docked sidebar is faux glass: no blur, and no shadow either (DESIGN.md §3).
    const aside = screen.getByRole("complementary");
    expect([...aside.classList].filter((name) => /^(surface|shadow)/.test(name))).toEqual([]);
    const roots = [
      screen.getByRole("main"),
      screen.getByRole("banner"),
      screen.getByRole("complementary"),
      ...navs(),
    ];
    expect(roots.flatMap(blurClasses)).toEqual([]);
  });

  it("引き出しのガラスは外側の面だけにし、中のスクロール領域にぼかしを置かない", async () => {
    wide = false;
    const user = userEvent.setup();
    renderShell();
    await openDrawer(user);
    const panel = drawer() as HTMLElement;
    // Variant prefixes (md:, lg:) are dropped first, as in blurClasses.
    const scrolls = (el: Element) =>
      [...el.classList].some((name) => /^overflow(-[xy])?-(auto|scroll)$/.test(name.split(":").pop() ?? ""));
    expect(panel.classList.contains("glass-modal")).toBe(true);
    // The cap keeps the close button on screen on a 320px phone with a 24px default
    // font (checked in a browser build; jsdom has no layout).
    expect(panel.classList.contains("max-w-[86vw]")).toBe(true);
    expect(scrolls(panel)).toBe(false);
    const scrollers = [...panel.querySelectorAll("*")].filter(scrolls);
    expect(scrollers.length).toBeGreaterThanOrEqual(2);
    expect(scrollers.flatMap(blurClasses)).toEqual([]);
  });
});

describe("AppShellV2 と自分の上部バーを持つ画面 (T005)", () => {
  it("画面が自分の上部バーを出す間は、外枠のヘッダーを出さず、本文をスクロールさせない", () => {
    renderOwnBar(<OwnBarPage />);
    expect(screen.queryByRole("banner")).toBeNull();
    const main = screen.getByRole("main");
    // The bar's glass must not sit inside a scroller (DESIGN.md §3).
    expect(main.classList.contains("overflow-hidden")).toBe(true);
    expect(main.classList.contains("overflow-auto")).toBe(false);
    expect(screen.getByRole("toolbar", { name: "予定表の上部バー" })).toBeTruthy();
  });

  it("上部バーのメニューのボタンで引き出しを開き、閉じるとそのボタンへフォーカスを戻す", async () => {
    wide = false;
    const user = userEvent.setup();
    renderOwnBar(<OwnBarPage />);
    const button = within(screen.getByRole("toolbar")).getByRole("button", { name: "メニュー" });
    await user.click(button);
    expect(drawer()).not.toBeNull();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(drawer()).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it("常設サイドバーにフォーカスがある時に画面が狭くなったら、上部バーのメニューのボタンへ移す", () => {
    renderOwnBar(<OwnBarPage />);
    within(navs()[0]).getByRole("link", { name: "顧客" }).focus();
    setWide(false);
    expect(document.activeElement).toBe(within(screen.getByRole("toolbar")).getByRole("button", { name: "メニュー" }));
  });

  it("上部バーの無い画面へ移ると、外枠のヘッダーと本文のスクロールを戻す", async () => {
    const user = userEvent.setup();
    renderOwnBar(<OwnBarPage />);
    await user.click(within(navs()[0]).getByRole("link", { name: "顧客" }));
    expect(screen.getByText("顧客のページ")).toBeTruthy();
    expect(screen.getByRole("banner")).toBeTruthy();
    expect(screen.getByRole("main").classList.contains("overflow-auto")).toBe(true);
  });

  it("上部バーのボタンからもページ移動を開き、閉じるとそのボタンへフォーカスを戻す", async () => {
    const user = userEvent.setup();
    renderOwnBar(<OwnBarPage />);
    const button = screen.getByRole("button", { name: "バーのページ移動" });
    await user.click(button);
    expect(palette()).not.toBeNull();
    await closePalette(user);
    expect(document.activeElement).toBe(button);
  });

  it("画面が止めている間は、Cmd/Ctrl+K でもバーのボタンでもページ移動を開かない", async () => {
    const user = userEvent.setup();
    const { rerender } = renderOwnBar(<OwnBarPage blockPalette />);
    await user.keyboard("{Control>}k{/Control}");
    expect(palette()).toBeNull();
    await user.click(screen.getByRole("button", { name: "バーのページ移動" }));
    expect(palette()).toBeNull();
    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route element={<AppShellV2 />}>
            <Route index element={<OwnBarPage />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await user.keyboard("{Control>}k{/Control}");
    expect(palette()).not.toBeNull();
  });
});

// Stands in for the calendar's sidebar parts (T005): drawn into the shell's sidebar
// before and after the page links.
function SlotPage() {
  const shell = useShellV2();
  const slots = shell?.sidebarSlots;
  return (
    <>
      <OwnBarPage />
      {slots?.top && createPortal(<button type="button" onClick={() => shell?.closeMenu()}>ページの作成ボタン</button>, slots.top)}
      {slots?.end && createPortal(<p>ページの表示する予定</p>, slots.end)}
    </>
  );
}

const follows = (first: Node, second: Node) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe("AppShellV2 のページの差し込み口", () => {
  it("常に出すサイドバーでは、ページの部品をページ移動の前と後ろに描く", () => {
    renderOwnBar(<SlotPage />);
    const nav = screen.getByRole("navigation", { name: "メインナビゲーション" });
    const create = screen.getByRole("button", { name: "ページの作成ボタン" });
    const layers = screen.getByText("ページの表示する予定");
    expect(nav.closest("aside")?.contains(create)).toBe(true);
    expect(follows(create, nav)).toBe(true);
    expect(follows(nav, layers)).toBe(true);
  });

  it("引き出しでも同じ口に描き、ページから閉じられる", async () => {
    wide = false;
    const user = userEvent.setup();
    renderOwnBar(<SlotPage />);
    expect(screen.queryByRole("button", { name: "ページの作成ボタン" })).toBeNull();
    await openDrawer(user);
    const panel = drawer() as HTMLElement;
    expect(within(panel).getByText("ページの表示する予定")).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "ページの作成ボタン" }));
    await waitFor(() => expect(drawer()).toBeNull());
  });

  it("paletteOpen でページ移動パレットの開閉状態を共有する", async () => {
    function PaletteStatePage() {
      const shell = useShellV2();
      return (
        <>
          <OwnBarPage />
          <span data-testid="palette-open">{String(shell?.paletteOpen)}</span>
        </>
      );
    }
    const user = userEvent.setup();
    renderOwnBar(<PaletteStatePage />);
    expect(screen.getByTestId("palette-open").textContent).toBe("false");

    await user.keyboard("{Meta>}k{/Meta}");
    expect(palette()).not.toBeNull();
    expect(screen.getByTestId("palette-open").textContent).toBe("true");

    await user.click(within(palette() as HTMLElement).getByRole("button", { name: "閉じる" }));
    expect(palette()).toBeNull();
    expect(screen.getByTestId("palette-open").textContent).toBe("false");
  });
});
