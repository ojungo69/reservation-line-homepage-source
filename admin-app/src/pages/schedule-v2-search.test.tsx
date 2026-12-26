import { mocks } from "@/test-utils/hook-mocks";
import { ReservationMenuChangeProvider } from "@/providers/reservation-menu-change-provider";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test-utils/query-client";
import { LoginChangeReset } from "@/components/shell-v2/app-shell-v2";
import { ShellV2Context, type ShellV2 } from "@/components/shell-v2/shell-context";
import { DOCKED_QUERY } from "@/hooks/use-media-query";
import type { Reservation, ReservationSearchItem } from "@/types/api";

// Spec 008 T014b: the reservation search inside the V2 calendar. The harness follows schedule-v2-month.test.tsx.
const auth = vi.hoisted(() => ({ privileged: true }));
const storeState = vi.hoisted(() => ({ selected: "s1" as string | null, stores: [] as Array<{ id: string; name: string }> }));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    isPrivileged: auth.privileged,
    user: { role: auth.privileged ? "owner" : "staff", email: "owner@example.invalid", storeId: null },
    calendarV2: true,
    calendarV2DirectManipulation: true,
  }),
}));
vi.mock("@/hooks/use-stores", () => ({
  useStores: () => ({ stores: storeState.stores, selectedStoreId: storeState.selected, selectStore: vi.fn(), isStoreFixed: false, isPending: false }),
}));
vi.mock("@/components/shell-v2/store-switch-v2", () => ({ StoreSwitchV2: () => <span>店舗の切り替え</span> }));
vi.mock("@/components/schedule/sync-attention", () => ({ ScheduleSyncAttention: () => null }));
vi.mock("@/components/schedule/reservation-detail-panel", () => ({
  CalendarRescheduleFeedback: () => null,
  ReservationDetailPanel: (props: { reservationId: string | null; onClose: () => void }) =>
    props.reservationId ? (
      <div role="dialog" aria-label="予約の詳細">
        <span data-testid="detail-id">{props.reservationId}</span>
        <button type="button" onClick={props.onClose}>詳細を閉じる</button>
      </div>
    ) : null,
}));
vi.mock("@/components/schedule/reservation-create-panel", () => ({
  ReservationCreatePanel: () => <div role="dialog" aria-label="予約を追加" />,
}));
vi.mock("@/components/schedule/pending-approvals-card", () => ({ PendingApprovalsCard: () => null }));

import ScheduleV2Page from "./schedule-v2";

// Friday 2026-11-20 10:00 JST.
const NOW = new Date("2026-11-20T01:00:00Z");
const STORES = [{ id: "s1", name: "本店" }, { id: "s2", name: "駅前店" }];
const jst = (day: string, time: string) => new Date(`${day}T${time}:00+09:00`).toISOString();

const item = (id: string, name: string, day: string, status = "confirmed", storeName = "本店"): ReservationSearchItem => ({
  version: 1,
  id, status, source: "admin", storeName, serviceName: "カット", startAt: jst(day, "10:30"), endAt: jst(day, "11:30"),
  customerId: `c-${id}`, customerDisplayName: name, customerDisplayNameKana: null, phoneTailMasked: "1234",
  lineFriendStatus: null, googleEventId: null, cancellationFeeUnpaidAt: null,
});

type Answer = ReservationSearchItem[] | "fail";
let searches: Array<{ keyword: string; storeId: string | null; from: string; to: string; signal: AbortSignal | undefined }>;
// What a keyword answers; one held until released when it is in `holdKeywords`.
let answers: Record<string, Answer>;
let holdKeywords: Set<string>;
let held: Map<string, () => void>;
let truncated: boolean;
let narrow: boolean;
let docked: boolean;

function searchResponse(parsed: URL, signal: AbortSignal | undefined) {
  const keyword = parsed.searchParams.get("keyword") ?? "";
  searches.push({
    keyword, storeId: parsed.searchParams.get("storeId"), from: parsed.searchParams.get("from") ?? "", to: parsed.searchParams.get("to") ?? "", signal,
  });
  const answer = () => {
    const rows = answers[keyword] ?? [];
    if (rows === "fail") return Promise.reject(new Error("network"));
    return Promise.resolve({ ok: true, from: "", to: "", reservations: rows, truncated, totalCount: truncated ? null : rows.length });
  };
  if (!holdKeywords.has(keyword)) return answer();
  return new Promise((resolve, reject) => {
    held.set(keyword, () => answer().then(resolve, reject));
  });
}

function respond(url: string, options?: { signal?: AbortSignal }) {
  const parsed = new URL(url, "http://admin.test");
  if (parsed.pathname === "/api/admin/reservations/search") return searchResponse(parsed, options?.signal);
  if (parsed.pathname === "/api/admin/reservations/month-counts") return Promise.resolve({ ok: true, from: "", to: "", days: [] });
  if (parsed.pathname === "/api/admin/reservations" && parsed.searchParams.get("range") === "date") {
    return Promise.resolve({ ok: true, range: "date", startAt: "", endAt: "", reservations: [] });
  }
  if (parsed.pathname === "/api/admin/external-blocks") return Promise.resolve({ ok: true, externalBlocks: [], truncated: false });
  if (parsed.pathname === "/api/admin/settings") {
    return Promise.resolve({
      ok: true,
      calendarV2DirectManipulation: true,
      settings: {
        stores: STORES,
        resources: [{ id: "r1", storeId: "s1", name: "席", resourceType: "chair", active: true }],
        services: [], businessHours: [], closures: [],
      },
    });
  }
  if (parsed.pathname === "/api/admin/reservations/pending") return Promise.resolve({ ok: true, reservations: [] as Reservation[] });
  return Promise.reject(new Error(`unexpected request ${url}`));
}

function PagesUnderTest() {
  return (
    <Routes>
      <Route element={<><LoginChangeReset /><Outlet /></>}>
        <Route path="/" element={<ScheduleV2Page />} />
        <Route path="/reservations" element={<p>予約管理のページ</p>} />
      </Route>
    </Routes>
  );
}

const slots: HTMLElement[] = [];
function renderPage(shell?: ShellV2) {
  const client = createTestQueryClient();
  const tree = (
    <QueryClientProvider client={client}>
      <MemoryRouter><ReservationMenuChangeProvider><PagesUnderTest /></ReservationMenuChangeProvider></MemoryRouter>
    </QueryClientProvider>
  );
  return render(shell ? <ShellV2Context.Provider value={shell}>{tree}</ShellV2Context.Provider> : tree);
}
const fakeShell = (): ShellV2 & { sidebarSlots: { top: HTMLElement; end: HTMLElement } } => {
  const slot = () => {
    const element = document.createElement("div");
    document.body.append(element);
    slots.push(element);
    return element;
  };
  return {
    showMenuButton: true, menuButtonRef: { current: null }, menuOpen: false, paletteOpen: false, openMenu: vi.fn(), closeMenu: vi.fn(),
    sidebarSlots: { top: slot(), end: slot() }, openPalette: vi.fn(), setOwnTopBar: vi.fn(), setPaletteBlocked: vi.fn(),
  };
};

const heading = () => screen.getByRole("heading", { level: 1 }).textContent;
const opener = () => screen.getByRole("button", { name: /^予約を探す/ });
const sheet = () => screen.queryByRole("dialog", { name: "予約を探す" });
const field = () => screen.getByRole("searchbox", { name: "名前・カナ・電話番号" });
const press = (key: string, init: KeyboardEventInit = {}, target: Element = document.body) => fireEvent.keyDown(target, { key, ...init });
const settle = (ms = 400) => act(() => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
const ready = async () => { await screen.findByRole("button", { name: /^承認待ち/ }); };
const search = async (user: ReturnType<typeof userEvent.setup>, text: string) => {
  await user.click(opener());
  await user.type(field(), text);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  auth.privileged = true;
  storeState.selected = "s1";
  storeState.stores = STORES;
  searches = [];
  answers = {
    佐藤: [item("res-1", "佐藤 一郎", "2026-11-25"), item("res-2", "佐藤 花子", "2026-11-21", "cancelled_by_customer")],
    空: [],
    不通: "fail",
  };
  holdKeywords = new Set();
  held = new Map();
  truncated = false;
  narrow = false;
  docked = true;
  localStorage.clear();
  mocks.api.get.mockReset();
  mocks.api.get.mockImplementation(respond);
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      if (query.includes("prefers-reduced-motion")) return false;
      if (query === DOCKED_QUERY) return docked && !narrow;
      return query.includes("max-width: 639.98px") ? narrow : false;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const slotElement of slots.splice(0)) slotElement.remove();
});

describe("予約を探すボタン", () => {
  it("開く前の検索結果に予約時のメニューを順番に表示する", async () => {
    answers.佐藤 = [{ ...item("res-1", "佐藤 一郎", "2026-11-25"), serviceName: "ヘア｜カット / メンズ｜カラー" }];
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    const row = await within(sheet() as HTMLElement).findByRole("button", { name: /佐藤 一郎/ });
    expect(row.textContent).toContain("カット / メンズ｜カラー");
    expect(row.textContent).not.toContain("ヘア｜");
  });

  it("押すと検索の画面が開き、検索欄にフォーカスがある。Esc で閉じ、ボタンへフォーカスが戻る", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await user.click(opener());
    expect(sheet()).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(field()));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(sheet()).toBeNull());
    expect(document.activeElement).toBe(opener());
    expect(searches).toHaveLength(0);
  });

  // INT-12-11: the Escape that ends an IME conversion (isComposing, or keyCode 229 when the
  // conversion ended just before that keydown) is the field's, not the sheet's close.
  it.each([
    ["変換中", { isComposing: true }],
    ["変換を終えた直後", { keyCode: 229 }],
  ] as const)("%sの Esc では検索の画面を閉じない", async (_name, ime) => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await user.click(opener());
    await waitFor(() => expect(document.activeElement).toBe(field()));
    fireEvent.keyDown(field() as HTMLElement, { key: "Escape", ...ime });
    expect(sheet()).toBeTruthy();
    // An Escape outside a conversion still closes it.
    fireEvent.keyDown(field() as HTMLElement, { key: "Escape" });
    await waitFor(() => expect(sheet()).toBeNull());
  });

  it("開いている間は予約の詳細を開かず、閉じた後は前の検索語を覚えている", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    await screen.findByRole("button", { name: /佐藤 一郎/ });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(sheet()).toBeNull());
    await user.click(opener());
    expect((field() as HTMLInputElement).value).toBe("佐藤");
    await screen.findByRole("button", { name: /佐藤 一郎/ });
    expect(document.activeElement).toBe(field());
  });

  it("/ のショートカットは、文字キーがオンのときだけ読み上げに出す", async () => {
    const first = renderPage();
    await ready();
    expect(opener().hasAttribute("aria-keyshortcuts")).toBe(false);
    first.unmount();
    localStorage.setItem("admin-calendar-letter-keys", "on");
    renderPage();
    await ready();
    expect(opener().getAttribute("aria-keyshortcuts")).toBe("/");
  });

  it("表示の切り替えのメニューにも「予約を探す」があり（幅の狭い所のため）、同じ画面を開く", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    const trigger = screen.getByRole("button", { name: /^表示を切り替え/ });
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: "予約を探す" }));
    const dialog = await screen.findByRole("dialog", { name: "予約を探す" });
    // The closing menu must not keep the focus or the page's pointer lock (adoption #3 review).
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("searchbox")));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約を探す" })).toBeNull());
    expect(document.body.style.pointerEvents).not.toBe("none");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("予約管理へのリンクを持つ（細かい条件と CSV はそこで）", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await user.click(opener());
    const link = within(sheet() as HTMLElement).getByRole("link", { name: /予約管理/ });
    expect(link.getAttribute("href")).toBe("/reservations");
    await user.click(link);
    expect(await screen.findByText("予約管理のページ")).toBeTruthy();
  });
});

describe("/ キー", () => {
  it("初めはオフで何もしない。オンにするとボタンと同じ画面を開く。サイドバーのキー一覧にある", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage(shell);
    await ready();
    press("/");
    expect(sheet()).toBeNull();
    await user.click(within(shell.sidebarSlots.end).getByRole("checkbox", { name: "文字キーで操作する" }));
    const rows = within(within(shell.sidebarSlots.end).getByRole("group", { name: "キーボードショートカット" }));
    expect(rows.getAllByRole("term").map((term) => term.textContent)).toEqual(["T", "D", "W", "M", "C", "/", "Esc"]);
    expect(rows.getByText("予約を探す")).toBeTruthy();
    press("/");
    expect(sheet()).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(field()));
  });

  it("Esc で閉じると、/ を押したときにフォーカスのあった所へ戻る", async () => {
    localStorage.setItem("admin-calendar-letter-keys", "on");
    renderPage();
    await ready();
    const heading1 = screen.getByRole("heading", { level: 1 });
    heading1.focus();
    press("/", {}, heading1);
    expect(sheet()).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(sheet()).toBeNull());
    expect(document.activeElement).toBe(heading1);
  });

  it("Shift+/（?）・入力欄の中・ダイアログの中・IME の変換中・Ctrl/Cmd/Alt・押し続けの繰り返しでは開かない", async () => {
    localStorage.setItem("admin-calendar-letter-keys", "on");
    renderPage();
    await ready();
    const input = document.body.appendChild(document.createElement("input"));
    try {
      press("?", { shiftKey: true });
      press("/", { shiftKey: true, code: "Slash" });
      press("/", {}, input);
      press("/", { ctrlKey: true });
      press("/", { metaKey: true });
      press("/", { altKey: true });
      press("/", { isComposing: true });
      press("/", { keyCode: 229 });
      press("/", { repeat: true });
      expect(sheet()).toBeNull();
    } finally {
      input.remove();
    }
  });

  it("検索の画面の中の / は何も開き直さず、検索欄にそのまま入る。ほかの画面が開いている間も開かない", async () => {
    localStorage.setItem("admin-calendar-letter-keys", "on");
    const user = userEvent.setup();
    renderPage();
    await ready();
    press("/");
    await waitFor(() => expect(document.activeElement).toBe(field()));
    await user.keyboard("/");
    expect((field() as HTMLInputElement).value).toBe("/");
    expect(screen.getAllByRole("dialog", { name: "予約を探す" })).toHaveLength(1);
  });

  it("予約を追加の画面が開いている間は開かない", async () => {
    localStorage.setItem("admin-calendar-letter-keys", "on");
    docked = false;
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "予約を追加" }));
    press("/");
    expect(sheet()).toBeNull();
  });
});

describe("検索の動き", () => {
  it("入力を間引き、300ms 止まってから 1 回だけ読む。店舗と期間を付け、検索欄が空なら読まない", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    expect(searches).toHaveLength(0);
    await screen.findByRole("button", { name: /佐藤 一郎/ });
    expect(searches).toHaveLength(1);
    expect(searches[0]).toMatchObject({ keyword: "佐藤", storeId: "s1", from: "2026-11-06", to: "2027-02-03" });
    await user.clear(field());
    await settle();
    expect(searches).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /佐藤 一郎/ })).toBeNull();
  });

  it("新しい検索語の結果が出るまで、前の検索語の結果を見せない。遅れて届いた前の結果は捨てる", async () => {
    holdKeywords = new Set(["佐藤"]);
    answers.鈴木 = [item("res-3", "鈴木 三郎", "2026-11-22")];
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    await waitFor(() => expect(held.has("佐藤")).toBe(true));
    await user.clear(field());
    await user.type(field(), "鈴木");
    await screen.findByRole("button", { name: /鈴木 三郎/ });
    expect(searches[0].signal?.aborted).toBe(true);
    await act(async () => { held.get("佐藤")?.(); });
    await settle(50);
    expect(screen.queryByRole("button", { name: /佐藤 一郎/ })).toBeNull();
    expect(screen.getByRole("button", { name: /鈴木 三郎/ })).toBeTruthy();
  });

  it("入力直後と読み込み中は「検索中」と言い、前の語の結果を残さない", async () => {
    holdKeywords = new Set(["佐藤", "鈴木"]);
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    await waitFor(() => expect(held.has("佐藤")).toBe(true));
    expect(within(sheet() as HTMLElement).getByRole("status").textContent).toContain("検索中");
    await act(async () => { held.get("佐藤")?.(); });
    await screen.findByRole("button", { name: /佐藤 一郎/ });
    await user.type(field(), "x");
    expect(screen.queryByRole("button", { name: /佐藤 一郎/ })).toBeNull();
    expect(within(sheet() as HTMLElement).getByRole("status").textContent).toContain("検索中");
  });

  it("見つからないときと失敗したときは、そう言う。失敗は再試行で直る", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "空");
    await waitFor(() => expect(within(sheet() as HTMLElement).getByRole("status").textContent).toContain("見つかりません（検索範囲: 過去14日〜今後75日）"));
    await user.clear(field());
    await user.type(field(), "不通");
    const alert = await within(sheet() as HTMLElement).findByRole("alert");
    expect(alert.textContent).toContain("検索できませんでした");
    answers.不通 = [item("res-4", "不通 太郎", "2026-11-23")];
    await user.click(within(alert).getByRole("button", { name: "再試行" }));
    await screen.findByRole("button", { name: /不通 太郎/ });
  });

  it("全件を表示しきれないときは、予約管理で絞り込むよう案内する", async () => {
    truncated = true;
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    await screen.findByRole("button", { name: /佐藤 一郎/ });
    expect(within(sheet() as HTMLElement).getByText(/表示しきれない/)).toBeTruthy();
  });

  it("店舗を選んでいるときは店舗を付け、全店舗では付けず、結果に店舗名を出す", async () => {
    storeState.selected = null;
    answers.佐藤 = [item("res-1", "佐藤 一郎", "2026-11-25", "confirmed", "駅前店")];
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    const row = await screen.findByRole("button", { name: /佐藤 一郎/ });
    expect(searches[0].storeId).toBeNull();
    expect(row.textContent).toContain("駅前店");
  });

  it("スタッフの店舗の絞り込みはサーバーに任せ、選んだ店舗をそのまま渡す。電話番号は全桁で探すよう案内する", async () => {
    auth.privileged = false;
    const user = userEvent.setup();
    renderPage();
    await ready();
    await user.click(opener());
    expect(within(sheet() as HTMLElement).getByText(/全桁/)).toBeTruthy();
    await user.type(field(), "佐藤");
    await screen.findByRole("button", { name: /佐藤 一郎/ });
    expect(searches[0].storeId).toBe("s1");
  });
});

describe("結果を選ぶ", () => {
  const choose = async (user: ReturnType<typeof userEvent.setup>) => {
    await search(user, "佐藤");
    await user.click(await screen.findByRole("button", { name: /佐藤 一郎/ }));
  };

  it.each([
    ["day", "11月25日（水）"],
    ["list", "11月25日（水）"],
    ["week", "2026年11月"],
    ["month", "2026年11月"],
  ])("%s 表示のまま、その日へ移って予約の詳細を開く。保存した表示は変えない", async (view, expected) => {
    localStorage.setItem("admin-calendar-view", view);
    const user = userEvent.setup();
    renderPage();
    await ready();
    await choose(user);
    await waitFor(() => expect(screen.getByTestId("detail-id").textContent).toBe("res-1"));
    expect(sheet()).toBeNull();
    expect(localStorage.getItem("admin-calendar-view")).toBe(view);
    expect(heading()).toBe(expected);
    // Both weeks are headed 2026年11月: the shown pane (the read-ahead one is aria-hidden) must be the result's week.
    if (view === "week") expect(screen.getByRole("button", { name: "11月25日（水）の日表示を開く" })).toBeTruthy();
    expect(screen.getByRole("button", { name: view === "list" ? "一覧" : { day: "日", week: "週", month: "月" }[view] }).getAttribute("aria-pressed")).toBe("true");
  });

  it("月表示で別の月の予約を選ぶと、その月へ移る", async () => {
    localStorage.setItem("admin-calendar-view", "month");
    answers.佐藤 = [item("res-1", "佐藤 一郎", "2027-01-15")];
    const user = userEvent.setup();
    renderPage();
    await ready();
    await choose(user);
    await waitFor(() => expect(heading()).toBe("2027年1月"));
    expect(screen.getByTestId("detail-id").textContent).toBe("res-1");
  });

  it("狭い画面でも、保存した表示のままその日を開く", async () => {
    narrow = true;
    localStorage.setItem("admin-calendar-view", "list");
    const user = userEvent.setup();
    renderPage();
    await ready();
    await choose(user);
    await waitFor(() => expect(screen.getByTestId("detail-id").textContent).toBe("res-1"));
    expect(localStorage.getItem("admin-calendar-view")).toBe("list");
  });

  it("カレンダーに出ない状態（キャンセルなど）の予約も、詳細を開く。結果にはカレンダーに出ないと書く", async () => {
    localStorage.setItem("admin-calendar-view", "day");
    const user = userEvent.setup();
    renderPage();
    await ready();
    await search(user, "佐藤");
    const row = await screen.findByRole("button", { name: /佐藤 花子/ });
    expect(row.textContent).toContain("顧客キャンセル");
    expect(row.textContent).toContain("予定表には出ません");
    expect(screen.getByRole("button", { name: /佐藤 一郎/ }).textContent).not.toContain("予定表には出ません");
    await user.click(row);
    await waitFor(() => expect(screen.getByTestId("detail-id").textContent).toBe("res-2"));
    expect(heading()).toBe("11月21日（土）");
  });

  it("詳細を閉じると、検索を開いたボタンへフォーカスが戻る。もう一度開くと前の検索語と結果がある", async () => {
    const user = userEvent.setup();
    renderPage();
    await ready();
    await choose(user);
    await user.click(await screen.findByRole("button", { name: "詳細を閉じる" }));
    await waitFor(() => expect(document.activeElement).toBe(opener()));
    await user.click(opener());
    expect((field() as HTMLInputElement).value).toBe("佐藤");
    await screen.findByRole("button", { name: /佐藤 一郎/ });
  });
});
