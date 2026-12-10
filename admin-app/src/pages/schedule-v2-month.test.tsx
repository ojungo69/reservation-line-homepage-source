import { mocks } from "@/test-utils/hook-mocks";
import { ReservationMenuChangeProvider } from "@/providers/reservation-menu-change-provider";
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test-utils/query-client";
import { calendarReturnScope, calendarReturnState } from "@/components/calendar-v2/return-context";
import { LoginChangeReset } from "@/components/shell-v2/app-shell-v2";
import { ShellV2Context, type ShellV2 } from "@/components/shell-v2/shell-context";
import { DOCKED_QUERY } from "@/hooks/use-media-query";
import { ApiError } from "@/lib/api-client";
import { retryUnlessNotFound } from "@/lib/query-retry";
import { addDays, formatJstDate } from "@/lib/timeline";
import type { Reservation } from "@/types/api";

// Spec 008 T014: the month view of the V2 calendar. The harness follows schedule-v2.test.tsx.
const auth = vi.hoisted(() => ({ privileged: true }));
const storeState = vi.hoisted(() => ({
  selected: "s1" as string | null,
  stores: [] as Array<{ id: string; name: string }>,
  selectCalls: [] as Array<string | null>,
  select: (_id: string | null) => {},
}));
const captured = vi.hoisted(() => ({ detail: null as null | { reservationId: string | null; onClose: () => void }, create: null as null | Record<string, unknown> }));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    isPrivileged: auth.privileged,
    user: { role: auth.privileged ? "owner" : "staff", email: "owner@example.invalid", storeId: null },
    calendarV2: true,
    calendarV2DirectManipulation: true,
  }),
}));
vi.mock("@/hooks/use-stores", () => ({
  useStores: () => ({ stores: storeState.stores, selectedStoreId: storeState.selected, selectStore: storeState.select, isStoreFixed: false, isPending: false }),
}));
vi.mock("@/components/shell-v2/store-switch-v2", () => ({ StoreSwitchV2: () => <span>店舗の切り替え</span> }));
vi.mock("@/components/schedule/sync-attention", () => ({ ScheduleSyncAttention: () => null }));
vi.mock("@/components/schedule/reservation-detail-panel", () => ({
  CalendarRescheduleFeedback: () => null,
  ReservationDetailPanel: (props: { reservationId: string | null; onClose: () => void }) => {
    captured.detail = props;
    return props.reservationId ? (
      <div role="dialog" aria-label="予約の詳細">
        <span data-testid="detail-id">{props.reservationId}</span>
        <textarea aria-label="下書き" />
      </div>
    ) : null;
  },
}));
vi.mock("@/components/schedule/reservation-create-panel", () => ({
  ReservationCreatePanel: (props: Record<string, unknown>) => {
    captured.create = props;
    return <div role="dialog" aria-label="予約を追加" />;
  },
}));
vi.mock("@/components/schedule/pending-approvals-card", () => ({
  PendingApprovalsCard: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect("res-b")}>承認待ちの予約を選ぶ</button>
  ),
}));

import ScheduleV2Page from "./schedule-v2";

// Friday 2026-11-20 10:00 JST. Its month grid runs 10/26 to 12/06.
const NOW = new Date("2026-11-20T01:00:00Z");
const STORES = [{ id: "s1", name: "本店" }, { id: "s2", name: "駅前店" }];
const jst = (day: string, time: string) => new Date(`${day}T${time}:00+09:00`).toISOString();

type Counts = { count: number; byStatus: Record<string, number> };
let counts: Record<string, Counts>;
let monthRequests: string[];
// "ok", or what the month read does instead.
let monthMode: "ok" | "fail" | "disabled";
// Reads held until released, by their `from`.
let held: Map<string, () => void>;
let holdFrom: Set<string>;
let pendingStart: string;
let narrow: boolean;
let docked: boolean;

const reservation = (id: string, day: string): Reservation =>
  ({
    id, status: "pending_approval", source: "admin", storeId: "s1", storeName: "本店", serviceId: "svc", serviceName: "カット",
    resourceId: "r1", resourceName: "席", startAt: jst(day, "10:30"), endAt: jst(day, "11:30"), customerId: "c", customerDisplayName: "佐藤 一郎",
    lineFriendStatus: null, cancellationFeeUnpaidAt: null,
  }) as Reservation;

function monthResponse(parsed: URL) {
  const from = parsed.searchParams.get("from") ?? "";
  const to = parsed.searchParams.get("to") ?? "";
  monthRequests.push(`${from}..${to}|${parsed.searchParams.get("storeId") ?? "all"}`);
  const answer = () => {
    if (monthMode === "disabled") return Promise.reject(new ApiError(404, { ok: false, reason: "feature_disabled" }));
    if (monthMode === "fail") return Promise.reject(new Error("network"));
    const days = [];
    for (let at = new Date(`${from}T00:00:00+09:00`); formatJstDate(at) <= to; at = addDays(at, 1)) {
      const date = formatJstDate(at);
      days.push({ date, ...(counts[date] ?? { count: 0, byStatus: {} }) });
    }
    return Promise.resolve({ ok: true, from, to, days });
  };
  if (!holdFrom.has(from)) return answer();
  return new Promise((resolve, reject) => {
    held.set(from, () => answer().then(resolve, reject));
  });
}

function respond(url: string) {
  const parsed = new URL(url, "http://admin.test");
  if (parsed.pathname === "/api/admin/reservations/month-counts") return monthResponse(parsed);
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
        services: [],
        businessHours: [],
        closures: [],
      },
    });
  }
  if (parsed.pathname === "/api/admin/reservations/pending") return Promise.resolve({ ok: true, reservations: [reservation("res-b", pendingStart)] });
  return Promise.reject(new Error(`unexpected request ${url}`));
}

let refreshPage = () => {};
// The shell's switch as the shell has it: the pick lands and the pages render again. Off (a no-op)
// except where a test turns it on, since LoginChangeReset also picks, once on mount.
const switchStores = () => {
  let resetOnMount = 1;
  storeState.select = (id) => {
    if (resetOnMount-- > 0) return;
    storeState.selectCalls.push(id);
    storeState.selected = id;
    refreshPage();
  };
};
function PagesUnderTest() {
  const [, setTick] = useState(0);
  refreshPage = () => setTick((tick) => tick + 1);
  return (
    <Routes>
      <Route element={<><LoginChangeReset /><Outlet /></>}>
        <Route path="/" element={<ScheduleV2Page />} />
      </Route>
    </Routes>
  );
}

function renderPage({ shell, state, client = createTestQueryClient() }: { shell?: ShellV2; state?: unknown; client?: QueryClient } = {}) {
  const page = <PagesUnderTest />;
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[{ pathname: "/", state }]}>
          <ReservationMenuChangeProvider>
            {shell ? <ShellV2Context.Provider value={shell}>{page}</ShellV2Context.Provider> : page}
          </ReservationMenuChangeProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

const slots: HTMLElement[] = [];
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
const shownBody = () => document.querySelector<HTMLElement>('[data-calendar-scroll] [data-period-side="0"]') as HTMLElement;
const cells = () => [...shownBody().querySelectorAll<HTMLElement>("[data-month-day]")];
const cell = (name: RegExp | string) => within(shownBody()).getByRole("button", { name });
const pressed = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-pressed");
const scroller = () => document.querySelector("[data-calendar-scroll]") as HTMLElement;
const showsMonth = async (name = "2026年11月") => {
  await waitFor(() => expect(heading()).toBe(name));
  expect(pressed("月")).toBe("true");
};
const point = (kind: "pointerDown" | "pointerMove" | "pointerUp", target: Element, x: number, y: number) =>
  fireEvent[kind](target, { pointerId: 1, pointerType: "touch", isPrimary: true, clientX: x, clientY: y });
const swipe = (target: Element, dx: number) => {
  point("pointerDown", target, 300, 400);
  point("pointerMove", target, 300 + dx / 2, 400);
  point("pointerMove", target, 300 + dx, 400);
  point("pointerUp", target, 300 + dx, 400);
};
const wheel = (dx: number) => fireEvent.wheel(scroller(), { deltaX: dx, deltaY: 0, deltaMode: 0, cancelable: true });
const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));
// The month grid of Nov 2026 and its neighbours (Monday start, 42 days).
const NOV = "2026-10-26..2026-12-06";
const OCT = "2026-09-28..2026-11-08";
const DEC = "2026-11-30..2027-01-10";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  auth.privileged = true;
  storeState.selected = "s1";
  storeState.selectCalls = [];
  storeState.select = () => {};
  storeState.stores = STORES;
  captured.detail = null;
  captured.create = null;
  counts = {
    "2026-11-18": { count: 3, byStatus: { confirmed: 2, pending_approval: 1 } },
    "2026-11-20": { count: 2, byStatus: { confirmed: 1, checked_in: 1 } },
  };
  monthRequests = [];
  monthMode = "ok";
  held = new Map();
  holdFrom = new Set();
  pendingStart = "2026-12-05";
  narrow = false;
  docked = true;
  localStorage.clear();
  localStorage.setItem("admin-calendar-view", "month");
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
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const slot of slots.splice(0)) slot.remove();
});

describe("月表示の格子", () => {
  it("保存した月表示で開き、月曜始まりの 6 週 42 日を見出し「2026年11月」で描く", async () => {
    renderPage();
    await showsMonth();
    expect(cells()).toHaveLength(42);
    expect(cells()[0].getAttribute("aria-label")).toMatch(/^10月26日（月）/);
    expect(cells()[41].getAttribute("aria-label")).toMatch(/^12月6日（日）/);
    // Only the weekday names above it, no day or week columns.
    expect(screen.getAllByText("月").length).toBeGreaterThan(0);
    expect(shownBody().querySelector("[data-calendar-column]")).toBeNull();
  });

  it("月ボタンで月表示にし、選んだ表示として端末に保存する。日付はそのまま、その日を含む月を出す", async () => {
    localStorage.setItem("admin-calendar-view", "day");
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "月" }));
    await showsMonth();
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
    await user.click(screen.getByRole("button", { name: "日" }));
    expect(heading()).toBe("11月20日（金）");
  });

  it("日の枠は日付・予約の件数・承認待ちの件数を名前に持ち、0 件は「予約なし」。今日だけ aria-current", async () => {
    renderPage();
    await showsMonth();
    await waitFor(() => expect(cell(/^11月18日（水）、予約3件、承認待ち1件$/)).toBeTruthy());
    // The selected day (today at first) says 選択中; no other day does.
    expect(cell(/^11月20日（金）、選択中、予約2件$/).getAttribute("aria-current")).toBe("date");
    expect(cells().filter((element) => element.getAttribute("aria-label")?.includes("選択中"))).toHaveLength(1);
    expect(cell(/^11月21日（土）、予約なし$/).getAttribute("aria-current")).toBeNull();
    expect(cells().filter((element) => element.getAttribute("aria-current") === "date")).toHaveLength(1);
    // The count and the pending count are text in the cell too.
    expect(cell(/^11月18日/).textContent).toContain("3件");
    expect(cell(/^11月18日/).textContent).toContain("承認待ち1");
  });

  it("前後の月は同じ日で動き、短い月は月末に収める（1月31日 → 2月28日 → 1月28日）", async () => {
    vi.setSystemTime(new Date("2027-01-31T01:00:00Z"));
    const user = userEvent.setup();
    renderPage();
    await showsMonth("2027年1月");
    await user.click(screen.getByRole("button", { name: "次の月" }));
    await showsMonth("2027年2月");
    await user.click(screen.getByRole("button", { name: "日" }));
    expect(heading()).toBe("2月28日（日）");
    await user.click(screen.getByRole("button", { name: "月" }));
    await user.click(screen.getByRole("button", { name: "前の月" }));
    await user.click(screen.getByRole("button", { name: "日" }));
    expect(heading()).toBe("1月28日（木）");
  });

  it("今日のボタンと T キーは今日の月へ移り、月表示のまま", async () => {
    localStorage.setItem("admin-calendar-letter-keys", "on");
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await user.click(screen.getByRole("button", { name: "次の月" }));
    await user.click(screen.getByRole("button", { name: "次の月" }));
    await showsMonth("2027年1月");
    await user.click(screen.getByRole("button", { name: "今日" }));
    await showsMonth();
    await user.click(screen.getByRole("button", { name: "前の月" }));
    await showsMonth("2026年10月");
    fireEvent.keyDown(document.body, { key: "t" });
    await showsMonth();
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
  });

  it("横のフリックと横 wheel は 1 回で 1 か月動く", async () => {
    renderPage();
    await showsMonth();
    swipe(scroller(), -80);
    await showsMonth("2026年12月");
    swipe(scroller(), 80);
    swipe(scroller(), 80);
    await showsMonth("2026年10月");
    await quiet();
    wheel(100);
    await showsMonth("2026年11月");
    wheel(200);
    wheel(200);
    await showsMonth("2026年11月");
  });
});

describe("日の枠を押す", () => {
  it("その日の日表示を開く。保存した表示は月のまま、フォーカスは見出しへ移り、月ボタンで月へ戻れる", async () => {
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await user.click(await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件/ }));
    expect(heading()).toBe("11月18日（水）");
    expect(pressed("日")).toBe("true");
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
    await user.click(screen.getByRole("button", { name: "月" }));
    await showsMonth();
  });

  it("店舗を選び直すと、保存した月表示に戻る", async () => {
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await user.click(await within(shownBody()).findByRole("button", { name: /^11月18日（水）、/ }));
    expect(pressed("日")).toBe("true");
    storeState.selected = "s2";
    act(() => refreshPage());
    await showsMonth();
  });

  it("予約の作成も直接操作も空き枠も、枠にはない（予約の読み込みもしない）", async () => {
    renderPage();
    await showsMonth();
    expect(document.querySelector("[data-slot-minutes], [data-calendar-handle]")).toBeNull();
    expect(mocks.api.get.mock.calls.some(([url]) => String(url).includes("range=date"))).toBe(false);
    expect(captured.create).toBeNull();
  });
});

describe("月の件数の読み込み", () => {
  it("オフラインで止まった月の件数の読み込みは、上の帯に文字で示し、通信が戻ると読み込む", async () => {
    onlineManager.setOnline(false);
    renderPage();
    await showsMonth();
    expect(await screen.findByText("オフラインのため、月の件数を読み込めません。通信が回復すると読み込みます。")).toBeTruthy();
    for (const c of cells()) expect(c.getAttribute("aria-label")).toMatch(/件数を読み込み中$/);
    act(() => onlineManager.setOnline(true));
    expect(await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件/ })).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/オフラインのため/)).toBeNull());
  });

  it("月ごとに 42 日の範囲を読み、前の月と次の月を 1 回ずつ先に読み、移った月は読み直す（店舗を付ける）", async () => {
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await waitFor(() => expect(monthRequests).toHaveLength(3));
    expect([...monthRequests].sort()).toEqual([`${DEC}|s1`, `${NOV}|s1`, `${OCT}|s1`].sort());
    // A step makes the next month the shown one: read again as it comes into view (its read
    // ahead may predate a saved change), and only the new next month is read ahead.
    await user.click(screen.getByRole("button", { name: "次の月" }));
    await showsMonth("2026年12月");
    await waitFor(() => expect(monthRequests).toHaveLength(5));
    expect(monthRequests.slice(3).sort()).toEqual([`${DEC}|s1`, "2026-12-28..2027-02-07|s1"].sort());
    await quiet();
    expect(monthRequests).toHaveLength(5);
  });

  it("全店舗では店舗を付けず合計を出す。店舗を選ぶよう促さない", async () => {
    storeState.selected = null;
    renderPage();
    await showsMonth();
    await waitFor(() => expect(monthRequests).toContain(`${NOV}|all`));
    expect(screen.queryByText(/店舗を1つ選ぶ/)).toBeNull();
    expect(await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件/ })).toBeTruthy();
  });

  it("2 分ごとに取り直す", async () => {
    const { client } = renderPage();
    await showsMonth();
    await waitFor(() => expect(monthRequests).toHaveLength(3));
    const shown = client.getQueryCache().findAll({ queryKey: ["reservations", "month-counts"] })
      .map((query) => query.observers[0]?.options.refetchInterval);
    expect(shown.filter((interval) => interval === 120_000)).toHaveLength(1);
  });

  it("読み込み中は 0 件と言わず、新しい月に前の月の結果を見せない", async () => {
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件/ });
    holdFrom = new Set(["2026-12-28"]);
    // Two steps: the second month has not been read yet and is held.
    await user.click(screen.getByRole("button", { name: "次の月" }));
    await user.click(screen.getByRole("button", { name: "次の月" }));
    await showsMonth("2027年1月");
    expect(cells().every((element) => /件数を読み込み中$/.test(element.getAttribute("aria-label") ?? ""))).toBe(true);
    expect(within(shownBody()).queryByText(/予約なし/)).toBeNull();
    for (const [, release] of held) release();
  });

  it("取得に失敗したら、理由と再読み込みを上の帯に出し、枠は取得できなかったと言う。再読み込みで直る", async () => {
    monthMode = "fail";
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("月の件数の読み込みに失敗しました");
    expect(cells().every((element) => /件数を取得できませんでした$/.test(element.getAttribute("aria-label") ?? ""))).toBe(true);
    expect(within(shownBody()).queryByText(/予約なし/)).toBeNull();
    monthMode = "ok";
    await user.click(within(alert).getByRole("button", { name: "再読み込み" }));
    expect(await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("更新に失敗しても前の件数は残し、最新でないと印と文字で示す", async () => {
    const { client } = renderPage();
    await showsMonth();
    await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件/ });
    monthMode = "fail";
    await act(() => client.invalidateQueries({ queryKey: ["reservations"] }));
    const stale = await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件、承認待ち1件、最新ではありません$/ });
    expect(stale.hasAttribute("data-stale")).toBe(true);
    expect((await screen.findByRole("alert")).textContent).toContain("前回の件数を表示しています");
  });

  // A read ahead sent before a saved change and answered after it would undo the change's
  // invalidation; the month coming into view reads again instead of trusting it (as the days do).
  it("先読みの途中で予約が変わったら、その月に移ったときに読み直し、変わる前の件数を出さない", async () => {
    const user = userEvent.setup();
    holdFrom = new Set(["2026-11-30"]);
    const { client } = renderPage();
    await showsMonth();
    await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件/ });
    await waitFor(() => expect(held.has("2026-11-30")).toBe(true));
    await act(() => client.invalidateQueries({ queryKey: ["reservations"] }));
    await act(async () => held.get("2026-11-30")?.());
    holdFrom = new Set();
    counts = { ...counts, "2026-12-10": { count: 2, byStatus: { confirmed: 2 } } };
    await user.click(screen.getByRole("button", { name: "次の月" }));
    await showsMonth("2026年12月");
    expect(await within(shownBody()).findByRole("button", { name: /^12月10日（木）、予約2件/ })).toBeTruthy();
  });

  it("切り替えがオフ（404 feature_disabled）のときは、月表示が使えないと言い、日表示へ誘う", async () => {
    monthMode = "disabled";
    renderPage();
    await showsMonth();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("月表示は今は使えません");
    expect(within(alert).queryByRole("button", { name: "再読み込み" })).toBeNull();
  });

  // The app's QueryClient retries a failed read once, but not a 404, the server's settled answer (retryUnlessNotFound).
  it("404 feature_disabled は読み直さず、1 回の読み取りで使えないと言う", async () => {
    monthMode = "disabled";
    renderPage({ client: new QueryClient({ defaultOptions: { queries: { retry: retryUnlessNotFound, retryDelay: 0 } } }) });
    await showsMonth();
    expect((await screen.findByRole("alert")).textContent).toContain("月表示は今は使えません");
    expect(monthRequests.filter((request) => request.startsWith("2026-10-26.."))).toHaveLength(1);
  });

  it("承認待ちを表示しない設定では件数から除き、隠した件数を枠に言う", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await showsMonth();
    await within(shownBody()).findByRole("button", { name: /^11月18日（水）、予約3件、承認待ち1件$/ });
    await user.click(within(shell.sidebarSlots.end).getByRole("checkbox", { name: "承認待ち" }));
    const hidden = within(shownBody()).getByRole("button", { name: /^11月18日（水）、予約2件、非表示の承認待ち1件$/ });
    expect(hidden.textContent).toContain("非表示");
    expect(within(shownBody()).getByRole("button", { name: /^11月21日（土）、予約なし$/ })).toBeTruthy();
  });
});

describe("表示の選択肢と保存", () => {
  it("広い画面は 一覧・日・週・月、狭い画面は 一覧・日・月", async () => {
    const wide = renderPage();
    await showsMonth();
    const names = () => within(screen.getByRole("group", { name: "表示" })).getAllByRole("button").map((button) => button.textContent);
    expect(names()).toEqual(["一覧", "日", "週", "月"]);
    wide.unmount();
    narrow = true;
    renderPage();
    await showsMonth();
    expect(names()).toEqual(["一覧", "日", "月"]);
  });

  it("狭い画面の初回は、これまでどおり一覧で開く。月を選んだ後は月で開く", async () => {
    localStorage.clear();
    narrow = true;
    const user = userEvent.setup();
    const first = renderPage();
    expect((await screen.findByRole("button", { name: "一覧" })).getAttribute("aria-pressed")).toBe("true");
    await user.click(screen.getByRole("button", { name: "月" }));
    first.unmount();
    renderPage();
    await showsMonth();
  });

  it("保存できない端末でも月表示に切り替えられる", async () => {
    localStorage.clear();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      const user = userEvent.setup();
      renderPage();
      await user.click(await screen.findByRole("button", { name: "月" }));
      await showsMonth();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("幅が変わっても月表示のまま。開いた詳細と下書きも失わない", async () => {
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await user.click(await screen.findByRole("button", { name: /^承認待ち/ }));
    await user.click(await screen.findByRole("button", { name: "承認待ちの予約を選ぶ" }));
    await showsMonth("2026年12月");
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
    await user.type(screen.getByRole("textbox", { name: "下書き" }), "メモ");
    narrow = true;
    act(() => refreshPage());
    await showsMonth("2026年12月");
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
    expect((screen.getByRole("textbox", { name: "下書き" }) as HTMLTextAreaElement).value).toBe("メモ");
    narrow = false;
    docked = false;
    act(() => refreshPage());
    await showsMonth("2026年12月");
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
  });

  it("表示を切り替えても、開いた詳細は閉じない", async () => {
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await user.click(await screen.findByRole("button", { name: /^承認待ち/ }));
    await user.click(await screen.findByRole("button", { name: "承認待ちの予約を選ぶ" }));
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
    fireEvent.click(screen.getByRole("button", { name: "日", hidden: true }));
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
    fireEvent.click(screen.getByRole("button", { name: "月", hidden: true }));
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
  });

  // UX-12: a short screen scrolls the month's grid; coming back puts it where it was.
  it("カルテから戻ると月表示のまま、日付・縦の位置・詳細を戻す", async () => {
    const scope = calendarReturnScope(JSON.stringify(["owner@example.invalid", "owner", null, null]));
    renderPage({
      state: calendarReturnState({
        scope, storeId: "s1", date: new Date("2026-11-18T03:00:00Z").toISOString(), view: "month", dayFromWeek: false, layers: { pending: true, google: true },
        reservationId: "res-b", scrollTop: 240, scrollLeft: 0,
      }),
    });
    await showsMonth();
    await waitFor(() => expect(screen.getByTestId("detail-id").textContent).toBe("res-b"));
    expect(scroller().scrollTop).toBe(240);
  });

  it("カルテで店舗を替えても、戻ると月表示のまま元の店舗を選び直し、日付・縦の位置・詳細を戻す", async () => {
    switchStores();
    const scope = calendarReturnScope(JSON.stringify(["owner@example.invalid", "owner", null, null]));
    storeState.selected = "s1";
    renderPage({
      state: calendarReturnState({
        scope, storeId: "s2", date: new Date("2026-11-18T03:00:00Z").toISOString(), view: "month", dayFromWeek: false, layers: { pending: true, google: true },
        reservationId: "res-b", scrollTop: 240, scrollLeft: 0,
      }),
    });
    await showsMonth();
    await waitFor(() => expect(screen.getByTestId("detail-id").textContent).toBe("res-b"));
    expect(storeState.selected).toBe("s2");
    expect(storeState.selectCalls).toEqual(["s2"]);
    expect(scroller().scrollTop).toBe(240);
  });

  // The month's cells may grow when their counts arrive, so the place waits for them.
  it("カルテから戻るとき、月の件数が届くまで縦の位置と詳細を戻さない", async () => {
    holdFrom = new Set(["2026-10-26"]);
    const scope = calendarReturnScope(JSON.stringify(["owner@example.invalid", "owner", null, null]));
    renderPage({
      state: calendarReturnState({
        scope, storeId: "s1", date: new Date("2026-11-18T03:00:00Z").toISOString(), view: "month", dayFromWeek: false, layers: { pending: true, google: true },
        reservationId: "res-b", scrollTop: 240, scrollLeft: 0,
      }),
    });
    await showsMonth();
    await waitFor(() => expect(held.has("2026-10-26")).toBe(true));
    expect(screen.queryByTestId("detail-id")?.textContent ?? "").not.toBe("res-b");
    expect(scroller().scrollTop).toBe(0);
    await act(async () => held.get("2026-10-26")?.());
    await waitFor(() => expect(screen.getByTestId("detail-id").textContent).toBe("res-b"));
    expect(scroller().scrollTop).toBe(240);
  });
});

describe("承認待ちの一覧", () => {
  it("月表示で承認待ちを選ぶと、その予約の月へ移り、月表示のまま詳細を開く（予約管理へのリンクは持たない）", async () => {
    const user = userEvent.setup();
    renderPage();
    await showsMonth();
    await user.click(await screen.findByRole("button", { name: /^承認待ち/ }));
    expect(screen.queryByRole("link")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "承認待ちの予約を選ぶ" }));
    await showsMonth("2026年12月");
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
  });
});

describe("M キー", () => {
  const press = (key: string, init: KeyboardEventInit = {}, target: Element = document.body) => fireEvent.keyDown(target, { key, ...init });
  const intoWeek = async () => {
    localStorage.setItem("admin-calendar-view", "week");
    renderPage();
    await screen.findByRole("button", { name: "週" });
    expect(pressed("週")).toBe("true");
  };

  it("初めはオフで何もしない。オンにすると月の枠のボタンと同じく、選んだ日を含む月を保存して開く（大文字でも）", async () => {
    const shell = fakeShell();
    localStorage.setItem("admin-calendar-view", "week");
    const user = userEvent.setup();
    renderPage({ shell });
    await screen.findByRole("button", { name: "週" });
    press("m");
    expect(pressed("週")).toBe("true");
    await user.click(within(shell.sidebarSlots.end).getByRole("checkbox", { name: "文字キーで操作する" }));
    const rows = within(within(shell.sidebarSlots.end).getByRole("group", { name: "キーボードショートカット" }));
    expect(rows.getAllByRole("term").map((term) => term.textContent)).toEqual(["T", "D", "W", "M", "C", "/", "Esc"]);
    expect(rows.getByText("月表示")).toBeTruthy();
    press("M");
    await showsMonth();
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
  });

  it("入力欄の中・ダイアログの中・IME の変換中・Ctrl/Cmd/Alt・押し続けの繰り返しでは働かない", async () => {
    localStorage.setItem("admin-calendar-letter-keys", "on");
    await intoWeek();
    const field = document.body.appendChild(document.createElement("input"));
    try {
      press("m", {}, field);
      press("m", { ctrlKey: true });
      press("m", { metaKey: true });
      press("m", { altKey: true });
      press("m", { isComposing: true });
      press("m", { keyCode: 229 });
      press("m", { repeat: true });
      expect(pressed("週")).toBe("true");
    } finally {
      field.remove();
    }
  });

  it("予約を追加の画面などが開いている間は、下の予定表を動かさない", async () => {
    localStorage.setItem("admin-calendar-letter-keys", "on");
    const user = userEvent.setup();
    // Without the docked sidebar the page keeps its own ＋ button.
    docked = false;
    await intoWeek();
    await user.click(screen.getByRole("button", { name: "予約を追加" }));
    expect(captured.create).not.toBeNull();
    press("m");
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
  });
});
