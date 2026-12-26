import { mocks } from "@/test-utils/hook-mocks";
import { ReservationMenuChangeProvider } from "@/providers/reservation-menu-change-provider";
import { StrictMode, use, useState, type ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider, focusManager, notifyManager, onlineManager } from "@tanstack/react-query";
import { MemoryRouter, Outlet, Route, Routes, useLocation, useNavigate, type NavigateFunction } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test-utils/query-client";
import { ApiOutcomeUnknownError } from "@/lib/api-client";
import type { ReservationMenuChange } from "@/hooks/use-reservation-menu-change";
import { FRAME_MS, frameAt } from "@/components/calendar-v2/swipe";
import { HOUR_PX, PX_PER_MINUTE } from "@/components/calendar-v2/geometry";
import { calendarReturnScope, calendarReturnState } from "@/components/calendar-v2/return-context";
import { LoginChangeReset } from "@/components/shell-v2/app-shell-v2";
import { ShellV2Context, type ShellV2 } from "@/components/shell-v2/shell-context";
import { DOCKED_QUERY } from "@/hooks/use-media-query";
import { addDays, formatJstDate } from "@/lib/timeline";
import type { CalendarMemo, ExternalBlock, Reservation } from "@/types/api";

const auth = vi.hoisted(() => ({ privileged: true, email: "owner@example.invalid", menuChange: undefined as boolean | undefined, directManipulation: true }));
const storeState = vi.hoisted(() => ({
  selected: "s1" as string | null,
  stores: [] as Array<{ id: string; name: string }>,
  // The shell's switch: it picks the store and the pages render again (see refreshPage).
  selectCalls: [] as Array<string | null>,
  select: (_id: string | null) => {},
}));
const captured = vi.hoisted(() => ({
  detail: null as null | {
    reservationId: string | null;
    onClose: () => void;
    onRebook?: ComponentProps<typeof import("@/components/schedule/reservation-detail-panel").ReservationDetailPanel>["onRebook"];
    onOpenChart?: (customerId: string, reservationId: string) => void;
    menuChange?: { disabled: boolean; change: unknown };
    layout?: string;
    look?: string;
    anchor?: { current: { getBoundingClientRect: () => DOMRect } | null };
  },
  create: null as null | Record<string, unknown>,
  createLoading: null as Promise<void> | null,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    isPrivileged: auth.privileged,
    user: { role: auth.privileged ? "owner" : "staff", email: auth.email, storeId: null },
    calendarV2: true,
    calendarV2DirectManipulation: auth.directManipulation,
    menuChange: auth.menuChange,
  }),
}));
vi.mock("@/hooks/use-stores", () => ({
  useStores: () => ({
    stores: storeState.stores,
    selectedStoreId: storeState.selected,
    selectStore: storeState.select,
    isStoreFixed: false,
    isPending: false,
  }),
}));
vi.mock("@/components/shell-v2/store-switch-v2", () => ({ StoreSwitchV2: () => <span>店舗の切り替え</span> }));
vi.mock("@/components/schedule/sync-attention", () => ({ ScheduleSyncAttention: () => null }));
vi.mock("@/components/schedule/reservation-detail-panel", () => ({
  // The page keeps it mounted for its live region; schedule-reservation-change.test.tsx covers it.
  CalendarRescheduleFeedback: () => null,
  ReservationDetailPanel: (props: { reservationId: string | null; onClose: () => void; look?: string }) => {
    captured.detail = props;
    // Holds focus like the real sheet, so closing it drops focus to <body>.
    return props.reservationId ? (
      <div role="dialog" aria-label="予約の詳細">
        <span data-testid="detail-id">{props.reservationId}</span>
        <button type="button">詳細の中のボタン</button>
      </div>
    ) : null;
  },
}));
vi.mock("@/components/schedule/reservation-create-panel", () => ({
  ReservationCreatePanel: (props: Record<string, unknown>) => {
    if (captured.createLoading) use(captured.createLoading);
    captured.create = props;
    return <div role="dialog" aria-label="予約を追加" />;
  },
}));
vi.mock("@/components/schedule/pending-approvals-card", () => ({
  PendingApprovalsCard: ({
    onSelect,
    selectedStoreId,
    listCapped,
    heldReservationId,
  }: {
    onSelect: (id: string) => void;
    selectedStoreId: string | null;
    listCapped?: boolean;
    heldReservationId?: string;
  }) => (
    <>
      <button type="button" data-list-capped={String(Boolean(listCapped))} onClick={() => onSelect("res-b")}>
        承認待ちの予約（{selectedStoreId ?? "全店舗"}）
      </button>
      <button type="button" disabled={heldReservationId === "res-b"}>承認</button>
    </>
  ),
}));

import ScheduleV2Page from "./schedule-v2";

// Friday 2026-11-20 10:00 JST. Its Monday-start week runs 11/16 to 11/22.
const NOW = new Date("2026-11-20T01:00:00Z");
const jst = (day: string, time: string) => new Date(`${day}T${time}:00+09:00`).toISOString();

const reservation = (id: string, day: string, start: string, end: string, extra: Partial<Reservation> = {}): Reservation =>
  ({
    id,
    status: "confirmed",
    source: "admin",
    storeId: "s1",
    storeName: "本店",
    serviceId: "svc",
    serviceName: "カット",
    resourceId: "r1",
    resourceName: "席",
    startAt: jst(day, start),
    endAt: jst(day, end),
    customerId: `c-${id}`,
    customerDisplayName: "山田 花子",
    lineFriendStatus: null,
    cancellationFeeUnpaidAt: null,
    ...extra,
  }) as Reservation;

const block = (id: string, extra: Partial<ExternalBlock>): ExternalBlock =>
  ({
    id,
    storeId: "s1",
    storeName: "本店",
    resourceId: "r1",
    resourceName: "席",
    source: "admin_block",
    titleSnapshot: "研修",
    startAt: jst("2026-11-20", "16:00"),
    endAt: jst("2026-11-20", "17:00"),
    status: "active",
    googleEventId: null,
    createdBy: null,
    updatedAt: jst("2026-11-20", "09:00"),
    ...extra,
  }) as ExternalBlock;

const STORES = [
  { id: "s1", name: "本店" },
  { id: "s2", name: "駅前店" },
  { id: "s3", name: "東口店" },
];

let reservationsByDay: Record<string, Reservation[]>;
let blocksByDay: Record<string, ExternalBlock[]>;
let memosByDay: Record<string, CalendarMemo[]>;
let failingDays: Set<string>;
let failingBlockDays: Set<string>;
let truncatedBlockDays: Set<string>;
let pendingRows: Reservation[] | null;
let businessHours: Array<{ id: string; storeId: string; weekday: number; opensAt: string; closesAt: string; active: boolean }>;
let settingsFail: boolean;
let closures: Array<{ id: string; storeId: string; startsAt: string; endsAt: string; reason: string | null; source: string }>;
let narrow: boolean;
// The sidebar is docked (64rem and up). A phone (narrow) never is.
let docked: boolean;
let reduceMotion: boolean;

const settings = () => ({
  stores: STORES,
  resources: [
    { id: "r1", storeId: "s1", name: "席", resourceType: "chair", active: true },
    { id: "r1-off", storeId: "s1", name: "旧席", resourceType: "chair", active: false },
    { id: "r2a", storeId: "s2", name: "席A", resourceType: "chair", active: true },
    { id: "r2b", storeId: "s2", name: "席B", resourceType: "chair", active: true },
    { id: "r3", storeId: "s3", name: "席", resourceType: "chair", active: false },
  ],
  services: [],
  businessHours,
  closures,
});

const weekOfHours = (storeId: string, opensAt: string, closesAt: string) =>
  Array.from({ length: 7 }, (_, weekday) => ({ id: `bh-${storeId}-${weekday}`, storeId, weekday, opensAt, closesAt, active: true }));

function respond(url: string) {
  const parsed = new URL(url, "http://admin.test");
  if (parsed.pathname === "/api/admin/reservations" && parsed.searchParams.get("range") === "date") {
    const day = parsed.searchParams.get("date") ?? "";
    if (failingDays.has(day)) return Promise.reject(new Error("network"));
    return Promise.resolve({ ok: true, range: "date", startAt: "", endAt: "", reservations: reservationsByDay[day] ?? [] });
  }
  if (parsed.pathname === "/api/admin/external-blocks") {
    const day = parsed.searchParams.get("from") ?? "";
    if (failingBlockDays.has(day)) return Promise.reject(new Error("network"));
    return Promise.resolve({ ok: true, externalBlocks: blocksByDay[day] ?? [], memos: memosByDay[day], truncated: truncatedBlockDays.has(day) });
  }
  if (parsed.pathname === "/api/admin/settings") {
    return settingsFail ? Promise.reject(new Error("network")) : Promise.resolve({ ok: true, calendarV2DirectManipulation: true, settings: settings() });
  }
  if (parsed.pathname === "/api/admin/reservations/pending") {
    return Promise.resolve({
      ok: true,
      reservations: pendingRows ?? [
        reservation("res-b", "2026-11-18", "10:30", "11:30", { status: "pending_approval" }),
        reservation("res-p2", "2026-11-21", "12:00", "13:00", { status: "pending_approval", storeId: "s2" }),
      ],
    });
  }
  if (parsed.pathname === "/api/admin/reservations/month-counts") {
    return Promise.resolve({ ok: true, from: parsed.searchParams.get("from") ?? "", to: parsed.searchParams.get("to") ?? "", days: [] });
  }
  return Promise.reject(new Error(`unexpected request ${url}`));
}

// Moves as the chart's buttons and the browser's back do.
let navigateTo: NavigateFunction = () => {};
function LocationProbe() {
  const location = useLocation();
  navigateTo = useNavigate();
  return (
    <>
      <output aria-label="現在の場所">{`${location.pathname}${location.search}`}</output>
      <span hidden data-testid="history-state">{JSON.stringify(location.state ?? null)}</span>
    </>
  );
}

// Renders the pages again as a store switch or a /me read does: the useStores and
// useAuth mocks are read while rendering, by the shell's reset too.
let refreshPage = () => {};
// What AppRoutes is told about a write whose key the page holds (it keeps the page while one is held).
const commitSession = vi.fn<(open: boolean) => void>();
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
  // The chart is another page: going there unmounts the calendar, as in AppRoutes.
  // Both sit in the shell, whose reset runs on whichever page sees a new login.
  return (
    <>
      <Routes>
        <Route element={<><LoginChangeReset /><Outlet /></>}>
          <Route path="/" element={<ScheduleV2Page onCommitSessionChange={commitSession} />} />
          <Route path="/customers" element={<p>顧客カルテ</p>} />
        </Route>
      </Routes>
      <LocationProbe />
    </>
  );
}

function renderPage({
  shell,
  state,
  strict = false,
  client = createTestQueryClient(),
  atChart = false,
}: { shell?: ShellV2; state?: unknown; strict?: boolean; client?: QueryClient; atChart?: boolean } = {}) {
  const page = <PagesUnderTest />;
  // atChart: on the chart, with the calendar's entry and its state one back.
  const entries = [{ pathname: "/", state }, ...(atChart ? ["/customers"] : [])];
  const tree = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={entries}>
        <ReservationMenuChangeProvider>
          {shell ? <ShellV2Context.Provider value={shell}>{page}</ShellV2Context.Provider> : page}
        </ReservationMenuChangeProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  // StrictMode as in main.tsx: effects run twice on mount.
  return { client, ...render(strict ? <StrictMode>{tree}</StrictMode> : tree) };
}

// 11/18 as read before the chart; seeded once the shell is up, as its mount discards every read but /me.
function warm(client: QueryClient) {
  client.setQueryData(["settings"], { ok: true, settings: settings() });
  client.setQueryData(["reservations", "2026-11-18"], { ok: true, range: "date", startAt: "", endAt: "", reservations: reservationsByDay["2026-11-18"] });
  client.setQueryData(["external-blocks", "2026-11-18"], { ok: true, externalBlocks: [], truncated: false });
}

// The sidebar's places for the page's parts, outside the page as in AppShellV2.
const slotElements: HTMLElement[] = [];
const sidebarSlot = () => {
  const slot = document.createElement("div");
  document.body.append(slot);
  slotElements.push(slot);
  return slot;
};

const fakeShell = (): ShellV2 & {
  calls: { ownTopBar: boolean[]; blocked: boolean[] };
  sidebarSlots: { top: HTMLElement; end: HTMLElement };
} => {
  const calls = { ownTopBar: [] as boolean[], blocked: [] as boolean[] };
  return {
    calls,
    showMenuButton: true,
    menuButtonRef: { current: null },
    menuOpen: false,
    paletteOpen: false,
    openMenu: vi.fn(),
    closeMenu: vi.fn(),
    sidebarSlots: { top: sidebarSlot(), end: sidebarSlot() },
    openPalette: vi.fn(),
    setOwnTopBar: (own) => calls.ownTopBar.push(own),
    setPaletteBlocked: (blocked) => calls.blocked.push(blocked),
  };
};

// The shown period's part of the body; the strip's neighbours are previews (PeriodStrip).
const shownBody = () => document.querySelector<HTMLElement>('[data-calendar-scroll] [data-period-side="0"]') as HTMLElement;
const column = (key: string) => shownBody().querySelector<HTMLElement>(`[data-calendar-column="${key}"]`);
const slotsIn = (key: string) => column(key)?.querySelectorAll("[data-slot-minutes]").length ?? 0;
const eventButton = (name: RegExp) => screen.findByRole("button", { name });
// A DOMRect's x, y, width and height are getters, so toEqual would call any two equal.
const xywh = (rect: DOMRect | undefined) => rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  auth.privileged = true;
  auth.email = "owner@example.invalid";
  auth.menuChange = undefined;
  commitSession.mockClear();
  mocks.api.post.mockReset();
  storeState.selected = "s1";
  storeState.stores = STORES.slice(0, 2);
  storeState.selectCalls = [];
  captured.detail = null;
  captured.create = null;
  reservationsByDay = {
    "2026-11-20": [
      reservation("res-a", "2026-11-20", "10:00", "11:00"),
      reservation("res-b", "2026-11-20", "10:30", "11:30", { status: "pending_approval", customerDisplayName: "佐藤 一郎" }),
      reservation("res-x", "2026-11-20", "12:00", "13:00", { status: "cancelled_by_admin", customerDisplayName: "取消 太郎" }),
      reservation("res-c", "2026-11-20", "13:00", "14:00", { storeId: "s2", storeName: "駅前店", customerDisplayName: "駅前 次郎" }),
    ],
    "2026-11-18": [reservation("res-d", "2026-11-18", "15:00", "16:00", { customerDisplayName: "水曜 三郎" })],
  };
  memosByDay = {};
  blocksByDay = {
    "2026-11-20": [
      block("blk-1", {}),
      block("blk-2", { source: "google_calendar", titleSnapshot: null, startAt: jst("2026-11-20", "18:00"), endAt: jst("2026-11-20", "19:00") }),
    ],
  };
  failingDays = new Set();
  failingBlockDays = new Set();
  truncatedBlockDays = new Set();
  pendingRows = null;
  // 駅前店 opens later than 本店, so the earliest opening stays 本店's 10:00.
  businessHours = [...weekOfHours("s1", "10:00", "19:00"), ...weekOfHours("s2", "11:00", "20:00")];
  settingsFail = false;
  closures = [];
  narrow = false;
  docked = true;
  reduceMotion = false;
  localStorage.clear();
  mocks.api.get.mockReset();
  mocks.api.get.mockImplementation(respond);
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      if (query.includes("prefers-reduced-motion")) return reduceMotion;
      if (query === DOCKED_QUERY) return docked && !narrow;
      return query.includes("max-width: 639.98px") ? narrow : false;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});

afterEach(() => {
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const slot of slotElements.splice(0)) slot.remove();
});

describe("ScheduleV2Page の週表示", () => {
  it("1店舗の週を月曜から7列で描き、見出しは年月にする", async () => {
    renderPage();
    expect(await screen.findByRole("button", { name: "11月16日（月）の日表示を開く" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "11月22日（日）の日表示を開く" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("2026年11月");
    expect(screen.getByRole("button", { name: "11月20日（金）の日表示を開く" }).getAttribute("aria-current")).toBe("date");
    expect(shownBody().querySelectorAll("[data-calendar-column]")).toHaveLength(7);
  });

  it("同じ時間に重なる予約は横に並べ、取消済みは出さない", async () => {
    renderPage();
    // The stored end includes 5 minutes of cleaning; the label gives the treatment's end.
    const first = await eventButton(/^山田 花子、11月20日（金）、10:00から10:55（枠の解放 11:00）、カット、確定$/);
    const second = await eventButton(/^佐藤 一郎、11月20日（金）、10:30から11:25（枠の解放 11:30）、カット、承認待ち$/);
    expect(first.style.left).toBe("calc(0% + 2px)");
    expect(second.style.left).toBe("calc(50% + 2px)");
    expect(first.style.width).toBe("calc(50% - 4px)");
    expect(screen.queryByRole("button", { name: /取消 太郎/ })).toBeNull();
    // 駅前店 is not the chosen store.
    expect(screen.queryByRole("button", { name: /駅前 次郎/ })).toBeNull();
  });

  it("承認待ちは作業面から縁の色で見分け、状態を文字でも示す", async () => {
    renderPage();
    const pending = await eventButton(/^佐藤 一郎、/);
    expect(pending.classList.contains("border-cal-outline")).toBe(true);
    expect(pending.textContent).toContain("承認待ち");
    const confirmed = await eventButton(/^山田 花子、/);
    expect(confirmed.classList.contains("bg-cal-confirmed")).toBe(true);
  });

  it("現在時刻線は今日の列にだけ、作業面の色の縁取りで描く", async () => {
    renderPage();
    await eventButton(/^山田 花子、/);
    const lines = document.querySelectorAll<HTMLElement>("[data-now-line]");
    expect(lines).toHaveLength(1);
    expect(column("2026-11-20:s1")?.contains(lines[0])).toBe(true);
    expect([...lines[0].classList]).toEqual(expect.arrayContaining(["border-y", "border-cal-surface", "bg-cal-alert"]));
    // 10:00 at 48px an hour.
    expect(lines[0].style.top).toBe("480px");
  });

  it("日付の見出しを押すと、その日の日表示を開く", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "11月18日（水）の日表示を開く" }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("11月18日（水）");
    expect(shownBody().querySelectorAll("[data-calendar-column]")).toHaveLength(1);
    expect(await eventButton(/^水曜 三郎、/)).toBeTruthy();
  });

  it("前後と今日で週を動かす", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "次の週" }));
    expect(await screen.findByRole("button", { name: "11月23日（月）の日表示を開く" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "今日" }));
    expect(await screen.findByRole("button", { name: "11月16日（月）の日表示を開く" })).toBeTruthy();
  });

  it("スクロール領域とその中にぼかしを置かず、浮かぶバーはスクロール領域の外に置く", async () => {
    renderPage();
    await eventButton(/^山田 花子、/);
    const scroller = document.querySelector<HTMLElement>("[data-calendar-scroll]") as HTMLElement;
    const blurred = [scroller, ...scroller.querySelectorAll("*")].flatMap((el) =>
      [...el.classList].filter((name) => /^!?(backdrop-|blur|glass-)/.test(name.split(":").pop() ?? "")),
    );
    expect(blurred).toEqual([]);
    const bar = document.querySelector(".glass-thick") as HTMLElement;
    expect(scroller.contains(bar)).toBe(false);
    for (let el = bar.parentElement; el; el = el.parentElement) {
      expect([...el.classList].some((name) => /^overflow(-[xy])?-(auto|scroll)$/.test(name)), el.className).toBe(false);
    }
  });
});

describe("ScheduleV2Page の店舗の扱い", () => {
  it("全店舗では日表示で店舗ごとに列を並べ、週を押すと店舗を選ぶよう案内する", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    const user = userEvent.setup();
    renderPage();
    expect(await eventButton(/^駅前 次郎、/)).toBeTruthy();
    expect(shownBody().querySelectorAll("[data-calendar-column]")).toHaveLength(3);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("11月20日（金）");
    // Not on the first visit: only once the user asks for the week.
    expect(screen.queryByText(/週表示は店舗を1つ選ぶと使えます/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "週" }));
    expect(screen.getByText("週表示は店舗を1つ選ぶと使えます。上部の店舗の切り替えで選んでください。")).toBeTruthy();
    expect(shownBody().querySelectorAll("[data-calendar-column]")).toHaveLength(3);
  });

  it("全店舗の日表示だけ、3 列に 120px ずつの幅を確保する", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    const user = userEvent.setup();
    renderPage();
    await eventButton(/^駅前 次郎、/);
    expect(column("2026-11-20:s1")?.parentElement?.style.minWidth).toBe("360px");

    storeState.selected = "s1";
    act(refreshPage);
    expect(screen.getByRole("button", { name: "週" }).getAttribute("aria-pressed")).toBe("true");
    expect(column("2026-11-20:s1")?.parentElement?.style.minWidth).toBe("");
    await user.click(screen.getByRole("button", { name: "日" }));
    expect(column("2026-11-20:s1")?.parentElement?.style.minWidth).toBe("");
  });

  it("全店舗の日表示では、外部予定をその店舗の列に出す（店舗の別の枠のものも）", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    blocksByDay["2026-11-20"] = [
      ...blocksByDay["2026-11-20"],
      block("blk-s2", { storeId: "s2", storeName: "駅前店", resourceId: "r2b", resourceName: "席B", titleSnapshot: "駅前の研修" }),
    ];
    renderPage();
    await eventButton(/^駅前の研修、/);
    expect(column("2026-11-20:s2")?.textContent).toContain("駅前の研修");
    expect(column("2026-11-20:s1")?.textContent).not.toContain("駅前の研修");
  });

  it("見られる店舗が1つだけなら、その店舗を選んだ状態として扱い、案内を出さない", async () => {
    storeState.selected = null;
    storeState.stores = STORES.slice(0, 1);
    renderPage();
    expect(await screen.findByRole("button", { name: "11月16日（月）の日表示を開く" })).toBeTruthy();
    expect(screen.queryByText(/週表示は店舗を1つ選ぶと使えます/)).toBeNull();
  });
});

describe("ScheduleV2Page の空き枠からの予約作成", () => {
  const openSlot = async (name: string) => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name }));
  };

  it("日表示では押した列の店舗と時刻を引き継ぎ、稼働中のリソースが1つならそれを選ぶ", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    await openSlot("11月20日（金） 15:00 本店に予約を追加");
    expect(captured.create).toMatchObject({ defaultStoreId: "s1", defaultResourceId: "r1", defaultMinutes: 900 });
    expect(formatJstDate(captured.create?.defaultDate as Date)).toBe("2026-11-20");
  });

  it("稼働中のリソースが2つ以上なら、作成画面で選ばせる", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    await openSlot("11月20日（金） 15:00 駅前店に予約を追加");
    expect(captured.create).toMatchObject({ defaultStoreId: "s2", defaultResourceId: null, defaultMinutes: 900 });
  });

  it("稼働中のリソースが無い店舗には空き枠を出さず、理由を示す", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    expect(await screen.findByText(/東口店には予約を受ける枠（リソース）がありません。/)).toBeTruthy();
    await waitFor(() => expect(slotsIn("2026-11-20:s1")).toBeGreaterThan(0));
    expect(slotsIn("2026-11-20:s3")).toBe(0);
  });

  it("週表示では押した日の日付を引き継ぐ", async () => {
    await openSlot("11月18日（水） 13:00 本店に予約を追加");
    expect(captured.create).toMatchObject({ defaultStoreId: "s1", defaultResourceId: "r1", defaultMinutes: 780 });
    expect(formatJstDate(captured.create?.defaultDate as Date)).toBe("2026-11-18");
  });
});

describe("ScheduleV2Page の取得失敗と件数の上限 (UX-21)", () => {
  it("予約の取得に失敗した日は文字で示し、その日に空き枠を出さない", async () => {
    failingDays.add("2026-11-18");
    const user = userEvent.setup();
    renderPage();
    expect(
      await screen.findByText(/11月18日（水）の予約の読み込みに失敗しました。/),
    ).toBeTruthy();
    await waitFor(() => expect(slotsIn("2026-11-19:s1")).toBeGreaterThan(0));
    expect(slotsIn("2026-11-18:s1")).toBe(0);
    const before = mocks.api.get.mock.calls.length;
    failingDays.clear();
    await user.click(screen.getByRole("button", { name: "再読み込み" }));
    await waitFor(() => expect(slotsIn("2026-11-18:s1")).toBeGreaterThan(0));
    expect(mocks.api.get.mock.calls.slice(before).some(([url]) => String(url).includes("date=2026-11-18"))).toBe(true);
  });

  it("200件ちょうど返った日は欠けている恐れとして扱い、空き枠を出さない", async () => {
    reservationsByDay["2026-11-19"] = Array.from({ length: 200 }, (_, index) =>
      reservation(`many-${index}`, "2026-11-19", "09:00", "09:05", { storeId: "s2" }),
    );
    renderPage();
    expect(await screen.findByText(/11月19日（木）の予定が表示できる上限の件数に達しました。/)).toBeTruthy();
    // The week's day header says it too, in words and in its name.
    expect(screen.getByRole("button", { name: "11月19日（木）の日表示を開く（上限到達）" }).textContent).toContain("上限到達");
    // Only the capped day stops offering slots.
    await waitFor(() => expect(slotsIn("2026-11-20:s1")).toBeGreaterThan(0));
    expect(slotsIn("2026-11-19:s1")).toBe(0);
  });

  it("オフラインで先読みしていない週へ移ると、読み込めないことと通信が戻ると読み込むことを文字で示し、戻ると読み込む", async () => {
    const user = userEvent.setup();
    renderPage();
    await eventButton(/^山田 花子、/);
    act(() => onlineManager.setOnline(false));
    expect(screen.queryByText(/オフラインのため/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "次の週" }));
    expect(screen.queryByText(/オフラインのため/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "次の週" }));
    const notice = await screen.findByText(
      "オフラインのため、11月30日（月）・12月1日（火）・12月2日（水）・12月3日（木）・12月4日（金）・12月5日（土）・12月6日（日）の予定を読み込めません。通信が回復すると読み込みます。",
    );
    expect(notice.closest("output")).not.toBeNull();
    expect(notice.closest('[role="alert"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "再読み込み" })).toBeNull();
    expect(screen.getByRole("button", { name: "12月4日（金）の日表示を開く（読み込み中）" })).toBeTruthy();
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(screen.queryByText(/オフラインのため/)).toBeNull());
    await waitFor(() => expect(screen.queryAllByRole("button", { name: /（読み込み中）$/ })).toHaveLength(0));
    expect(mocks.api.get.mock.calls.some(([url]) => String(url).includes("date=2026-12-04"))).toBe(true);
  });

  it("オンラインのまま止まった取得（タブが隠れている間の再試行）はオフラインと言わず、その間に接続が切れたら言う", async () => {
    failingDays.add("2026-11-20");
    focusManager.setFocused(false);
    const { client } = renderPage({ client: retryOnce() });
    await waitFor(() => expect(client.getQueryState(["reservations", "2026-11-20"])?.fetchStatus).toBe("paused"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByRole("button", { name: "11月20日（金）の日表示を開く（読み込み中）" })).toBeTruthy();
    expect(screen.queryByText(/オフラインのため/)).toBeNull();
    act(() => onlineManager.setOnline(false));
    expect(await screen.findByText("オフラインのため、11月20日（金）の予定を読み込めません。通信が回復すると読み込みます。")).toBeTruthy();
    failingDays.clear();
    act(() => {
      onlineManager.setOnline(true);
      focusManager.setFocused(undefined);
    });
  });

  it("店舗設定が読めないと、どの日にも空き枠を出さない", async () => {
    settingsFail = true;
    renderPage();
    expect(await screen.findByText(/店舗設定の読み込みに失敗しました。空き状況を表示できません。/)).toBeTruthy();
    await eventButton(/^山田 花子、/);
    expect(document.querySelectorAll("[data-slot-minutes]")).toHaveLength(0);
  });
});

describe("ScheduleV2Page の予約と外部予定", () => {
  it("予約を押すと今の詳細を開き、開いている間はページ移動を止める", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await user.click(await eventButton(/^山田 花子、/));
    expect(screen.getByTestId("detail-id").textContent).toBe("res-a");
    expect(shell.calls.blocked.at(-1)).toBe(true);
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(shell.calls.blocked.at(-1)).toBe(false));
  });

  it("止めた枠に残る予約も店の列に出し、押すと詳細を開く（UX-16）", async () => {
    reservationsByDay["2026-11-20"] = [
      ...reservationsByDay["2026-11-20"],
      reservation("res-off", "2026-11-20", "15:00", "16:00", { resourceId: "r1-off", resourceName: "旧席", customerDisplayName: "旧席 花子" }),
    ];
    const user = userEvent.setup();
    renderPage();
    const event = await eventButton(/^旧席 花子、/);
    expect(column("2026-11-20:s1")?.contains(event)).toBe(true);
    await user.click(event);
    expect(captured.detail?.reservationId).toBe("res-off");
  });

  it("詳細は予定表の見た目（look）で開く（T015a）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田/));
    expect(captured.detail?.look).toBe("calendar-v2");
  });

  it("詳細を閉じても予約の選択と操作ハンドルは残り、Escで選択を解除できる", async () => {
    const user = userEvent.setup();
    renderPage();
    const event = await eventButton(/^山田 花子、/);
    expect(event.getAttribute("aria-expanded")).toBe("false");
    expect(event.classList.contains("ring-cal-primary")).toBe(false);
    await user.click(event);
    const selected = await eventButton(/^山田 花子、/);
    const other = await eventButton(/^佐藤 一郎、/);
    expect(selected.getAttribute("aria-expanded")).toBe("true");
    expect(selected.classList.contains("ring-cal-primary")).toBe(true);
    expect(other.getAttribute("aria-expanded")).toBe("false");
    expect(other.classList.contains("ring-cal-primary")).toBe(false);
    act(() => captured.detail?.onClose());
    const closed = await eventButton(/^山田 花子、/);
    expect(closed.getAttribute("aria-expanded")).toBe("false");
    expect(closed.classList.contains("ring-cal-primary")).toBe(true);
    expect(await screen.findByRole("button", { name: "予約を移動" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "施術終了時刻を変更" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(closed.classList.contains("ring-cal-primary")).toBe(false);
    expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  });

  it("サイドバーを常に出す広い画面では、押した予約の隣に小窓で開く", async () => {
    const user = userEvent.setup();
    renderPage();
    const event = await eventButton(/^山田 花子、/);
    event.getBoundingClientRect = () => new DOMRect(300, 200, 120, 40);
    await user.click(event);
    expect(captured.detail?.layout).toBe("popover");
    expect(xywh(captured.detail?.anchor?.current?.getBoundingClientRect())).toEqual({ x: 300, y: 200, width: 120, height: 40 });
  });

  // Switching the container while open would mount a second modal over an open
  // confirmation (the discard check) and drop focus out of it.
  it("開いている間は幅が 64rem をまたいでも詳細の出し方を変えず、次に開くときに選び直す", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田 花子、/));
    expect(captured.detail?.layout).toBe("popover");
    docked = false;
    act(() => refreshPage());
    expect(captured.detail?.layout).toBe("popover");
    act(() => captured.detail?.onClose());
    await user.click(await eventButton(/^山田 花子、/));
    expect(captured.detail?.layout).toBe("bottom");
  });

  it("サイドバーが引き出しになる幅（iPad の縦など）では、下から開くシートにする", async () => {
    docked = false;
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田 花子、/));
    expect(captured.detail?.layout).toBe("bottom");
  });

  it("手作業のブロックは権限があれば取消の確認を開き、Google の予定は押せない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^研修、11月20日（金）、16:00から17:00、ブロック$/));
    expect(screen.getByRole("alertdialog", { name: "ブロックを取消しますか?" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Googleカレンダー/ })).toBeNull();
    expect(screen.getByText("外部予定、11月20日（金）、18:00から19:00、Googleカレンダー")).toBeTruthy();
  });

  it("メモを押すと題名と時刻と扱いを出し、閉じるとメモに戻る。題名だけの変更も読み直しの後に出す", async () => {
    const memo = { id: "memo-1", storeId: "s1", title: "時間の相談", startAt: jst("2026-11-20", "10:30"), endAt: jst("2026-11-20", "12:00") };
    memosByDay = { "2026-11-20": [memo] };
    auth.privileged = false;
    const user = userEvent.setup();
    const { client } = renderPage();
    const button = await eventButton(/^メモ、時間の相談、11月20日（金）、10:30から12:00、枠は押さえていません$/);
    await user.click(button);
    const dialog = screen.getByRole("dialog", { name: "時間の相談" });
    expect(dialog.textContent).toMatch(/店、11月20日（金）、10:30から12:00/);
    // Enter still held down from the press must not close it, and open it again.
    expect(fireEvent.keyDown(within(dialog).getByRole("button", { name: "閉じる" }), { key: "Enter", repeat: true })).toBe(false);
    expect(dialog.textContent).toContain("この時間の枠は押さえていません。変えるときは、Google カレンダーで直してください。");
    await user.click(within(dialog).getByRole("button", { name: "閉じる" }));
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(screen.queryByRole("dialog")).toBeNull();

    memosByDay = { "2026-11-20": [{ ...memo, title: "相談は済み" }] };
    await act(() => client.invalidateQueries({ queryKey: ["external-blocks"] }));
    expect(await eventButton(/^メモ、相談は済み、/)).toBeTruthy();
    // As an older server answers.
    memosByDay = {};
    await act(() => client.invalidateQueries({ queryKey: ["external-blocks"] }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^メモ、/ })).toBeNull());
  });

  it("開いたメモは、読み直した内容に替わり、無くなれば閉じて、戻っても開かない", async () => {
    const memo = { id: "memo-1", storeId: "s1", title: "時間の相談", startAt: jst("2026-11-20", "10:30"), endAt: jst("2026-11-20", "12:00") };
    memosByDay = { "2026-11-20": [memo] };
    const user = userEvent.setup();
    const { client } = renderPage();
    const read = (memos: CalendarMemo[]) => {
      memosByDay = { "2026-11-20": memos };
      return act(() => client.invalidateQueries({ queryKey: ["external-blocks"] }));
    };
    await user.click(await eventButton(/^メモ、時間の相談、/));
    await read([{ ...memo, title: "相談は 13 時から", endAt: jst("2026-11-20", "13:00") }]);
    expect((await screen.findByRole("dialog", { name: "相談は 13 時から" })).textContent).toContain("10:30から13:00");
    await read([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await read([memo]);
    expect(await eventButton(/^メモ、時間の相談、/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("日をまたぐメモは、押した日の内容で開く", async () => {
    const memo = { id: "memo-1", storeId: "s1", title: "前に読んだ題名", startAt: jst("2026-11-19", "23:00"), endAt: jst("2026-11-20", "10:00") };
    memosByDay = { "2026-11-19": [memo], "2026-11-20": [{ ...memo, title: "今の題名" }] };
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^メモ、今の題名、/));
    expect(screen.getByRole("dialog", { name: "今の題名" })).toBeTruthy();
  });

  it("メモの内容は、ログインや権限が変わると閉じる", async () => {
    memosByDay = { "2026-11-20": [{ id: "memo-1", storeId: "s1", title: "時間の相談", startAt: jst("2026-11-20", "10:30"), endAt: jst("2026-11-20", "12:00") }] };
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^メモ、時間の相談、/));
    expect(screen.getByRole("dialog", { name: "時間の相談" })).toBeTruthy();
    auth.privileged = false;
    act(() => refreshPage());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "時間の相談" })).toBeNull());
  });

  it("スタッフには手作業のブロックも押させない", async () => {
    auth.privileged = false;
    renderPage();
    await eventButton(/^山田 花子、/);
    expect(screen.queryByRole("button", { name: /^研修、/ })).toBeNull();
    expect(screen.getByText("研修、11月20日（金）、16:00から17:00、ブロック")).toBeTruthy();
  });
});

describe("ScheduleV2Page のメニュー変更の入口（011 T031）", () => {
  it("/me の menuChange が true なら、開いた詳細へ menuChange（disabled が false で change を持つ）を渡す", async () => {
    auth.menuChange = true;
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田 花子、/));
    expect(captured.detail?.reservationId).toBe("res-a");
    expect(captured.detail?.menuChange).toEqual({ disabled: false, change: expect.anything() });
  });

  it.each([false, undefined])("/me の menuChange が %s（欠けている場合を含む）なら、詳細へ menuChange を渡さず今と同じ", async (menuChange) => {
    auth.menuChange = menuChange;
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田 花子、/));
    expect(captured.detail?.reservationId).toBe("res-a");
    expect(captured.detail?.menuChange).toBeUndefined();
  });
});

describe("ScheduleV2Page: メニュー変更の保存が済んでいない間（011 PR-B review）", () => {
  const CONTRACT = "reservation-menu-change-v1";
  const snapshot = { services: [], treatmentMinutes: 55, occupancyMinutes: 60, startAt: jst("2026-11-20", "10:00"), endAt: jst("2026-11-20", "11:00") };
  const menu = () => (captured.detail?.menuChange as { change: ReservationMenuChange }).change;
  let finishCommit: (response: unknown) => void;

  async function holdMenuKey(outcome: "committing" | "unknown", target = { id: "res-a", name: /^山田 花子、/ }) {
    auth.menuChange = true;
    mocks.api.post.mockImplementation(async (path: string) => {
      if (path === `/api/admin/reservations/${target.id}/menu-change/preview`) {
        return { ok: true, contractVersion: CONTRACT, reservationId: target.id, version: 3, before: snapshot, after: snapshot, lockPlan: "unchanged", previewFingerprint: "0123456789abcdef".repeat(4) };
      }
      if (outcome === "unknown") throw new ApiOutcomeUnknownError(new Error("lost"));
      return new Promise((resolve) => { finishCommit = resolve; });
    });
    const user = userEvent.setup();
    const shell = fakeShell();
    const view = renderPage({ shell });
    await user.click(await eventButton(target.name));
    await act(async () => { await menu().preview({ id: target.id, version: 3 }, ["svc"]); });
    await act(async () => { menu().confirm(); });
    await waitFor(() => expect(menu().state.kind).toBe(outcome));
    return { view, shell };
  }

  it.each(["committing", "unknown"] as const)("%s の間は詳細の次回予約から作成画面を開かない", async (outcome) => {
    await holdMenuKey(outcome);
    const user = userEvent.setup();
    await user.click(await eventButton(/^佐藤 一郎、/));
    expect(captured.detail?.reservationId).toBe("res-b");
    expect(captured.detail?.onRebook).toBeDefined();
    act(() => captured.detail?.onRebook?.({ customerName: "佐藤 一郎", serviceIds: ["svc"] }));
    expect(screen.queryByRole("dialog", { name: "予約を追加" })).toBeNull();
  });

  it("承認待ちのシートでメニュー変更が保留中の予約の承認を無効にする", async () => {
    const user = userEvent.setup();
    await holdMenuKey("unknown", { id: "res-b", name: /^佐藤 一郎、/ });
    act(() => captured.detail?.onClose());
    await user.click(await screen.findByRole("button", { name: "承認待ち 1件" }));

    const sheet = within(screen.getByRole("dialog", { name: "承認待ち" }));
    expect(sheet.getByRole("button", { name: "承認" })).toHaveProperty("disabled", true);
  });

  it.each(["committing", "unknown"] as const)("%s の間は、詳細を閉じても、予約を動かす操作（ハンドル）とパレットを止めたままにする", async (outcome) => {
    const { shell } = await holdMenuKey(outcome);
    act(() => captured.detail?.onClose());
    await eventButton(/^山田 花子、/);
    expect(shell.calls.blocked.at(-1)).toBe(true);
    expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
    expect(screen.queryByRole("button", { name: "施術終了時刻を変更" })).toBeNull();
  });

  it.each(["committing", "unknown"] as const)("%s の間は、予定表を表示している画面の保持を AppRoutes に知らせ、終わったら離す", async (outcome) => {
    await holdMenuKey(outcome);
    expect(commitSession).toHaveBeenLastCalledWith(true);
    if (outcome === "committing") {
      await act(async () => { finishCommit({ ok: true, contractVersion: CONTRACT, replayed: false }); });
    } else {
      // A check that finds it saved ends the hold as well.
      mocks.api.post.mockImplementation(async () => ({ ok: true, contractVersion: CONTRACT, replayed: true }));
      await act(async () => { menu().check?.(); });
    }
    await waitFor(() => expect(menu().state.kind).toBe("idle"));
    // The open detail still shows "メニューを変更しました": the screen stays until it is left.
    expect(menu().notice?.text).toBe("メニューを変更しました");
    expect(commitSession).toHaveBeenLastCalledWith(true);
    act(() => captured.detail?.onClose());
    expect(commitSession).toHaveBeenLastCalledWith(false);
  });

  it("メニューの確認画面が開いている間（保存の前）も、保持を AppRoutes に知らせ、詳細を閉じたら離す", async () => {
    auth.menuChange = true;
    mocks.api.post.mockImplementation(async () => (
      { ok: true, contractVersion: CONTRACT, reservationId: "res-a", version: 3, before: snapshot, after: snapshot, lockPlan: "unchanged", previewFingerprint: "0123456789abcdef".repeat(4) }
    ));
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田 花子、/));
    await act(async () => { await menu().preview({ id: "res-a", version: 3 }, ["svc"]); });
    expect(menu().state.kind).toBe("confirming");
    expect(commitSession).toHaveBeenLastCalledWith(true);
    act(() => captured.detail?.onClose());
    expect(commitSession).toHaveBeenLastCalledWith(false);
  });

  it("結果不明のまま詳細を閉じたら、鍵を持っていても、フォーカスを開いた予約へ戻す", async () => {
    await holdMenuKey("unknown");
    const opener = await eventButton(/^山田 花子、/);
    // Whatever a closing dialog left behind: focus is on <body>, not on the booking.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).not.toBe(opener);
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("画面を離れるときも、保持を離す", async () => {
    const { view } = await holdMenuKey("unknown");
    expect(commitSession).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(commitSession).toHaveBeenLastCalledWith(false);
  });

  it("メニュー変更の保持がないときは、AppRoutes に何も知らせない", async () => {
    auth.menuChange = true;
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田 花子、/));
    expect(commitSession).not.toHaveBeenCalledWith(true);
  });
});

describe("ScheduleV2Page の作成の入口", () => {
  it("Enter を押し続けても読み込み中の予約作成シートを閉じない", async () => {
    let finishLoading!: () => void;
    captured.createLoading = new Promise<void>((resolve) => { finishLoading = resolve; });
    const user = userEvent.setup();
    const shell = fakeShell();
    try {
      renderPage({ shell });
      const create = await within(shell.sidebarSlots.top).findByRole("button", { name: "予約を追加" });
      create.focus();

      await user.keyboard("{Enter>}");
      const loadingSheet = await screen.findByRole("dialog", { name: "予約を作成" });
      expect(within(loadingSheet).getByText("読み込み中…")).toBeTruthy();
      const close = within(loadingSheet).getByRole("button", { name: "閉じる" });
      expect(document.activeElement).toBe(close);
      // jsdom doesn't perform the button's default click for a dispatched keydown.
      expect(fireEvent.keyDown(close, { key: "Enter", repeat: true })).toBe(false);
      expect(screen.queryByRole("dialog", { name: "予約を作成" })).toBe(loadingSheet);

      await user.keyboard("{/Enter}{Enter}");
      expect(screen.queryByRole("dialog", { name: "予約を作成" })).toBeNull();
    } finally {
      captured.createLoading = null;
      await act(async () => { finishLoading(); });
    }
  });

  it("サイドバーの「予約を追加」は、表示中の店舗と日で作成画面を開き、閉じたらそのボタンへ戻る", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    const create = await within(shell.sidebarSlots.top).findByRole("button", { name: "予約を追加" });
    await user.click(create);
    // Opened from the drawer, the drawer shuts first (one modal at a time).
    expect(shell.closeMenu).toHaveBeenCalled();
    expect(captured.create).toMatchObject({ defaultStoreId: "s1", defaultResourceId: null, defaultMinutes: null });
    expect(formatJstDate(captured.create?.defaultDate as Date)).toBe("2026-11-20");
    act(() => (captured.create?.onClose as () => void)());
    await waitFor(() => expect(document.activeElement).toBe(create));
    // Focus comes back to the button that opened a sheet: the Enter that closed it, still held, must not open it again.
    for (const opener of [create, ...[/^ページ移動/, "予約を探す", /^承認待ち/].map((name) => screen.getByRole("button", { name }))]) {
      expect(fireEvent.keyDown(opener, { key: "Enter", repeat: true })).toBe(false);
      expect(fireEvent.keyDown(opener, { key: "Enter" })).toBe(true);
    }
  });

  // The body's strip keeps room below for it, so the grid's last hour scrolls clear of it.
  const PLUS_ROOM = "pb-[calc(6rem+env(safe-area-inset-bottom))]";
  const bodyStrip = () => document.querySelector("[data-calendar-scroll] > [data-swipe-pane]");

  it("＋ボタンはサイドバーが引き出しのときに出し、同じ作成画面を開く", async () => {
    docked = false;
    const user = userEvent.setup();
    renderPage();
    const plus = await screen.findByRole("button", { name: "予約を追加" });
    expect(fireEvent.keyDown(plus, { key: "Enter", repeat: true })).toBe(false);
    await user.click(plus);
    expect(captured.create).toMatchObject({ defaultStoreId: "s1", defaultResourceId: null, defaultMinutes: null });
    expect(bodyStrip()?.classList.contains(PLUS_ROOM)).toBe(true);
  });

  it("サイドバーを常に出す幅では＋ボタンを出さない", async () => {
    renderPage();
    await eventButton(/^山田 花子、/);
    expect(screen.queryByRole("button", { name: "予約を追加" })).toBeNull();
    expect(bodyStrip()?.classList.contains(PLUS_ROOM)).toBe(false);
  });
});

describe("ScheduleV2Page の表示する予定", () => {
  // Through the named group, so the boxes must stay under 表示する予定.
  const layer = (shell: ReturnType<typeof fakeShell>, name: string) =>
    within(within(shell.sidebarSlots.end).getByRole("group", { name: "表示する予定" })).getByRole("checkbox", { name });

  it("承認待ちを外すと承認待ちの予約だけを隠し、空き枠の数は変えない", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await eventButton(/^佐藤 一郎、/);
    const slots = slotsIn("2026-11-20:s1");
    await user.click(layer(shell, "承認待ち"));
    expect(screen.queryByRole("button", { name: /^佐藤 一郎、/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^山田 花子、/ })).toBeTruthy();
    expect(slotsIn("2026-11-20:s1")).toBe(slots);
    // Its time does not look free: a plain band covers the slots there (10:30-11:30),
    // as the booking did.
    const bands = column("2026-11-20:s1")?.querySelectorAll<HTMLElement>("[data-hidden-item]") ?? [];
    expect([...bands].map((band) => [band.textContent, band.style.top, band.style.height])).toEqual([
      ["非表示の予定", `${630 * PX_PER_MINUTE}px`, `${60 * PX_PER_MINUTE}px`],
    ]);
    // The band itself is a plain box at the event's time, which takes the presses;
    // its look is inside and takes none. The edge is the outline color, which
    // test/admin-calendar-tokens.test.ts keeps 3:1 on the surface.
    expect(bands[0]?.className).toBe("absolute inset-x-0 z-10 overflow-hidden");
    const look = bands[0]?.firstElementChild;
    expect(["pointer-events-none", "border-cal-outline"].map((name) => look?.classList.contains(name))).toEqual([true, true]);
    // The band is not read out: the slots it covers say so, and only those.
    const covered = "11月20日（金） 10:30 本店に予約を追加（この時間には非表示の予定があります）";
    expect(screen.getByRole("button", { name: covered })).toBeTruthy();
    expect(screen.getByRole("button", { name: "11月20日（金） 11:15 本店に予約を追加（この時間には非表示の予定があります）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "11月20日（金） 10:15 本店に予約を追加" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "11月20日（金） 11:30 本店に予約を追加" })).toBeTruthy();
    await user.click(layer(shell, "承認待ち"));
    expect(screen.getByRole("button", { name: /^佐藤 一郎、/ })).toBeTruthy();
    expect(column("2026-11-20:s1")?.querySelectorAll("[data-hidden-item]")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "11月20日（金） 10:30 本店に予約を追加" })).toBeTruthy();
  });

  it("Googleカレンダーの予定を外すと Google の予定だけを隠し、店のブロックは残す", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    expect(await screen.findByText("外部予定、11月20日（金）、18:00から19:00、Googleカレンダー")).toBeTruthy();
    const slots = slotsIn("2026-11-20:s1");
    await user.click(layer(shell, "Googleカレンダーの予定"));
    expect(screen.queryByText("外部予定、11月20日（金）、18:00から19:00、Googleカレンダー")).toBeNull();
    expect(screen.getByRole("button", { name: /^研修、/ })).toBeTruthy();
    expect(slotsIn("2026-11-20:s1")).toBe(slots);
    expect(screen.getByRole("button", { name: "11月20日（金） 18:00 本店に予約を追加（この時間には非表示の予定があります）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "11月20日（金） 17:45 本店に予約を追加" })).toBeTruthy();
  });

  // The band is at the event's own time, not stretched like a short booking: what it
  // takes presses on is what the slots' names say (10:10-10:15 leaves 10:15 free).
  it("短い Google の予定を外すと、帯はその時間だけに描き、直後の空き枠はふさがない", async () => {
    blocksByDay["2026-11-20"] = [
      ...blocksByDay["2026-11-20"],
      block("blk-short", { source: "google_calendar", titleSnapshot: "電話", startAt: jst("2026-11-20", "10:10"), endAt: jst("2026-11-20", "10:15") }),
    ];
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await screen.findByText("電話、11月20日（金）、10:10から10:15、Googleカレンダー");
    await user.click(layer(shell, "Googleカレンダーの予定"));
    const bands = [...(column("2026-11-20:s1")?.querySelectorAll<HTMLElement>("[data-hidden-item]") ?? [])];
    const short = bands.find((band) => band.style.top === `${610 * PX_PER_MINUTE}px`);
    expect([short?.style.height, short?.textContent]).toEqual([`${5 * PX_PER_MINUTE}px`, ""]);
    expect(screen.getByRole("button", { name: "11月20日（金） 10:00 本店に予約を追加（この時間には非表示の予定があります）" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "11月20日（金） 10:15 本店に予約を追加" })).toBeTruthy();
  });

  it("Googleカレンダーの予定を外しても Google 以外の外部のブロックは残し、Google の印も付けない", async () => {
    blocksByDay["2026-11-20"] = [
      ...blocksByDay["2026-11-20"],
      block("blk-sys", { source: "system_revert", titleSnapshot: "戻した枠", startAt: jst("2026-11-20", "08:00"), endAt: jst("2026-11-20", "09:00") }),
    ];
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    expect(await screen.findByText("戻した枠、11月20日（金）、08:00から09:00、ブロック")).toBeTruthy();
    await user.click(layer(shell, "Googleカレンダーの予定"));
    expect(screen.getByText("戻した枠、11月20日（金）、08:00から09:00、ブロック")).toBeTruthy();
  });

  it("一覧でも承認待ちを隠し、その日を「予約はありません」とは言わずに隠した件数を伝える", async () => {
    narrow = true;
    reservationsByDay["2026-11-20"] = [
      reservation("res-b", "2026-11-20", "10:30", "11:30", { status: "pending_approval", customerDisplayName: "佐藤 一郎" }),
    ];
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    expect(await within(shownBody()).findByText("佐藤 一郎")).toBeTruthy();
    await user.click(layer(shell, "承認待ち"));
    expect(within(shownBody()).queryByText("佐藤 一郎")).toBeNull();
    expect(within(shownBody()).queryByText("この日の予約はありません")).toBeNull();
    expect(within(shownBody()).getByText("承認待ちの予約1件を「表示する予定」で隠しています。")).toBeTruthy();
  });

  // 2026-11-22 owner decision: remembered per device, like the view.
  it.each([
    ["承認待ち", [false, true], [false, true]],
    ["Googleカレンダーの予定", [true, false], [true, false]],
  ])("表示する予定の%sを端末に覚え、開き直しても外したまま開く", async (name, boxes, shown) => {
    const user = userEvent.setup();
    const shell = fakeShell();
    const first = renderPage({ shell });
    await eventButton(/^佐藤 一郎、/);
    await user.click(layer(shell, name));
    first.unmount();
    const again = fakeShell();
    renderPage({ shell: again });
    await eventButton(/^山田 花子、/);
    // The store's block comes in the same answer as the Google event, so the
    // Google event is judged only once that answer is in.
    await eventButton(/^研修、/);
    expect([layer(again, "承認待ち"), layer(again, "Googleカレンダーの予定")].map((box) => (box as HTMLInputElement).checked)).toEqual(boxes);
    expect([
      screen.queryByRole("button", { name: /^佐藤 一郎、/ }) !== null,
      screen.queryByText("外部予定、11月20日（金）、18:00から19:00、Googleカレンダー") !== null,
    ]).toEqual(shown);
  });

  it.each([
    // 0 would hide pending bookings if it were read as a choice.
    ["読めない値", () => localStorage.setItem("admin-calendar-layers", "{\"pending\":0,\"google\":true}")],
    ["使えない保存", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("blocked");
      });
    }],
  ])("%sのときは、すべて表示で開いて切り替えられる", async (_, arrange) => {
    arrange();
    try {
      const user = userEvent.setup();
      const shell = fakeShell();
      renderPage({ shell });
      await eventButton(/^佐藤 一郎、/);
      expect([layer(shell, "承認待ち"), layer(shell, "Googleカレンダーの予定")].map((box) => (box as HTMLInputElement).checked)).toEqual([true, true]);
      await user.click(layer(shell, "承認待ち"));
      expect(screen.queryByRole("button", { name: /^佐藤 一郎、/ })).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("ScheduleV2Page の上部バー", () => {
  it("外枠に自分のバーを知らせ、外枠のメニューのボタンを持つ", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    expect(shell.calls.ownTopBar).toEqual([true]);
    await user.click(screen.getByRole("button", { name: "メニュー" }));
    expect(shell.openMenu).toHaveBeenCalled();
  });

  it("承認待ちの件数は選んでいる店舗の分を出し、一覧から選ぶとその日へ移って詳細を開く", async () => {
    // Next week's Thursday, so moving there changes the shown columns; the other
    // store's one is not counted for 本店.
    pendingRows = [
      reservation("res-b", "2026-11-26", "10:30", "11:30", { status: "pending_approval" }),
      reservation("res-p2", "2026-11-21", "12:00", "13:00", { status: "pending_approval", storeId: "s2" }),
    ];
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "承認待ち 1件" }));
    await user.click(screen.getByRole("button", { name: "承認待ちの予約（s1）" }));
    expect(screen.getByTestId("detail-id").textContent).toBe("res-b");
    await waitFor(() => expect(column("2026-11-26:s1")).toBeTruthy());
    expect(column("2026-11-20:s1")).toBeFalsy();
    expect(captured.detail?.reservationId).toBe("res-b");
  });

  it("承認待ちの一覧から開いた詳細は、承認待ちのボタンの隣に開く", async () => {
    const user = userEvent.setup();
    renderPage();
    const pending = await screen.findByRole("button", { name: "承認待ち 1件" });
    pending.getBoundingClientRect = () => new DOMRect(900, 10, 80, 40);
    await user.click(pending);
    await user.click(screen.getByRole("button", { name: "承認待ちの予約（s1）" }));
    expect(xywh(captured.detail?.anchor?.current?.getBoundingClientRect())).toEqual({ x: 900, y: 10, width: 80, height: 40 });
  });

  it("カルテの次回予約から来ると、その顧客で作成画面を開く", async () => {
    renderPage({ state: { rebook: { id: "c-9", displayName: "鈴木 次回" } } });
    await waitFor(() => expect(captured.create).not.toBeNull());
    expect(captured.create?.defaultCustomer).toEqual({ id: "c-9", displayName: "鈴木 次回" });
  });
});

describe("ScheduleV2Page の狭い画面", () => {
  it("通常予約の下に当日・選択店舗のミニモ予約だけを時刻順に一度ずつ表示し、操作は付けない", async () => {
    narrow = true;
    const day = "2026-11-20";
    const menu = "カット・カラー・ヘッドスパ".repeat(6);
    const imported = block("minimo-1", {
      source: "minimo", titleSnapshot: "非表示の予定名", googleEventId: "linked", minimoLabel: { name: "予約 サンプル", menu },
    });
    blocksByDay[day].push(
      imported,
      block("minimo-2", { source: "minimo", startAt: jst(day, "09:00"), endAt: jst(day, "09:30"), minimoLabel: { menu: "眉カット" } }),
      imported,
      block("other", { source: "minimo", storeId: "s2" }),
      block("cancelled", { source: "minimo", status: "cancelled", minimoLabel: { name: "非表示の氏名" } }),
      block("outside", { source: "minimo", startAt: jst("2026-11-19", "23:00"), endAt: jst(day, "00:00") }),
      block("manual", { source: "google_calendar", titleSnapshot: "ミニモ予約", minimoLabel: { name: "非表示の氏名" } }),
    );
    renderPage();
    const list = within(await screen.findByRole("region", { name: "選択日の予約" }));
    const minimo = await list.findByRole("list", { name: "ミニモ予約" });
    expect(list.getAllByRole("list")[1]).toBe(minimo);
    expect(list.getByRole("heading", { level: 2, name: "ミニモ予約（2件）" }).nextElementSibling).toBe(minimo);
    expect(list.getAllByRole("button", { name: "詳細" })).toHaveLength(2);
    const items = within(minimo).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("09:00–09:30");
    expect(items[0].textContent).toContain("眉カット");
    expect(items[1].textContent).toContain("16:00–17:00");
    expect(items[1].textContent).toContain("予約 サンプル");
    expect(items[1].textContent).toContain(menu);
    expect(minimo.textContent).not.toContain("非表示の氏名");
    expect(minimo.textContent).toContain("ミニモ予約");
    expect(minimo.textContent).toContain("本店");
    expect(minimo.textContent).not.toContain("非表示の予定名");
    expect(within(minimo).queryByRole("button")).toBeNull();
  });

  it("ミニモ予約だけの日を空と表示せず、日をまたぐ予定は当日の範囲と実際の日時を伝える", async () => {
    narrow = true;
    reservationsByDay["2026-11-20"] = [];
    blocksByDay["2026-11-20"] = [block("minimo-night", {
      source: "minimo", startAt: jst("2026-11-19", "23:00"), endAt: jst("2026-11-20", "01:00"),
    })];
    renderPage();
    const list = within(await screen.findByRole("region", { name: "選択日の予約" }));
    const minimo = await list.findByRole("list", { name: "ミニモ予約" });
    expect(minimo.textContent).toContain("00:00–01:00");
    expect(minimo.textContent).toContain("11月19日（木）、23:00から11月20日（金）01:00");
    expect(list.queryByText("この日の予約はありません")).toBeNull();
  });

  it("予定一覧から始め、週のボタンを出さず、予約を時刻順に並べる", async () => {
    narrow = true;
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    const list = await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(3));
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent?.match(/山田|佐藤|駅前/)?.[0])).toEqual([
      "山田",
      "佐藤",
      "駅前",
    ]);
    expect(screen.queryByRole("button", { name: "週" })).toBeNull();
    expect(screen.getByRole("button", { name: "一覧" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("一覧の予約は予定表の見た目（look）のカードで出す（T015a）", async () => {
    narrow = true;
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    const list = await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(within(list).getAllByRole("article")).toHaveLength(3));
    for (const card of within(list).getAllByRole("article")) expect(card.dataset.look).toBe("calendar-v2");
  });
});

describe("ScheduleV2Page の描き方の細部", () => {
  it("開く位置は営業開始の30分前にし、9時より遅く開く店舗でも9時で止めない", async () => {
    renderPage();
    await eventButton(/^山田 花子、/);
    // 10:00 opening, at 48px an hour.
    expect((document.querySelector("[data-calendar-scroll]") as HTMLElement).scrollTop).toBe(456);
  });

  it("24時の直前の予定も最小の高さで描き、上へ寄せる", async () => {
    blocksByDay["2026-11-20"].push(
      block("blk-late", { titleSnapshot: "片付け", startAt: jst("2026-11-20", "23:55"), endAt: jst("2026-11-21", "00:00") }),
    );
    renderPage();
    const late = await eventButton(/^片付け、/);
    expect(late.style.height).toBe("18px");
    expect(late.style.top).toBe(`${24 * 48 - 18}px`);
  });

  it("外部の予定は色だけでなく、管理元を文字で示す", async () => {
    renderPage();
    await eventButton(/^山田 花子、/);
    const google = screen.getByText("外部予定、11月20日（金）、18:00から19:00、Googleカレンダー").parentElement as HTMLElement;
    expect(google.textContent).toContain("Google");
    // 16:00-17:00 is 48px: the marker and the title share one line.
    expect((await eventButton(/^研修、/)).textContent).toBe("ブロック・研修16:00–17:00");
  });

  it("選んでいる表示は塗りの色に加えて印で示す", async () => {
    renderPage();
    const chosen = await screen.findByRole("button", { name: "週", pressed: true });
    expect(chosen.querySelector("[data-chosen-mark]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "日", pressed: false }).querySelector("[data-chosen-mark]")).toBeNull();
  });

  it("今日の分は30秒ごと、ほかの日は2分ごとに取り直す", async () => {
    const { client } = renderPage();
    await eventButton(/^山田 花子、/);
    const interval = (day: string) =>
      client.getQueryCache().find({ queryKey: ["reservations", day] })?.observers[0]?.options.refetchInterval;
    expect(interval("2026-11-20")).toBe(30_000);
    expect(interval("2026-11-18")).toBe(120_000);
    const blockInterval = client.getQueryCache().find({ queryKey: ["external-blocks", "2026-11-18"] })?.observers[0]?.options.refetchInterval;
    expect(blockInterval).toBe(120_000);
  });
});

describe("ScheduleV2Page のフォーカス (UX-22)", () => {
  it("詳細を閉じると、開いた予約へフォーカスを戻す", async () => {
    const user = userEvent.setup();
    renderPage();
    const event = await eventButton(/^山田 花子、/);
    await user.click(event);
    screen.getByRole("button", { name: "詳細の中のボタン" }).focus();
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(document.activeElement).toBe(event));
  });

  it("開いた空き枠が消えていたら、予定表へフォーカスを移す", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "11月18日（水） 13:00 本店に予約を追加" }));
    // The mocked form leaves the page usable: moving to the next week removes the slot.
    await user.click(screen.getByRole("button", { name: "次の週" }));
    act(() => (captured.create?.onClose as () => void)());
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-calendar-scroll]")));
  });

  it("週の日付の見出しで日表示を開くと、その日の見出しへフォーカスを移す", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "11月18日（水）の日表示を開く" }));
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
  });

  it("再読み込みを押すと、消えるボタンの代わりに見出しへフォーカスを移す", async () => {
    failingDays.add("2026-11-18");
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "再読み込み" }));
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
  });

  it("矢印で動いた空き枠が、次に Tab で戻る入口になる", async () => {
    const user = userEvent.setup();
    renderPage();
    const entry = await screen.findByRole("button", { name: "11月19日（木） 10:00 本店に予約を追加" });
    expect(entry.tabIndex).toBe(0);
    // An Enter still held from the form that just closed does not open it again.
    expect(fireEvent.keyDown(entry, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(entry, { key: "Enter" })).toBe(true);
    entry.focus();
    await user.keyboard("{ArrowDown}");
    const next = screen.getByRole("button", { name: "11月19日（木） 10:15 本店に予約を追加" });
    expect(document.activeElement).toBe(next);
    expect(next.tabIndex).toBe(0);
    expect(entry.tabIndex).toBe(-1);
  });

  it("上部バーのページ移動は外枠に開かせ、押したボタンを渡す", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    const button = screen.getByRole("button", { name: "ページ移動 (Cmd/Ctrl+K)" });
    await user.click(button);
    expect(shell.openPalette).toHaveBeenCalledWith(button);
  });
});

describe("ScheduleV2Page の日付の追従", () => {
  const wake = (iso: string) => {
    vi.setSystemTime(new Date(iso));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };

  it("今日を開いたままJSTの午前0時を越えると、次の日へ進む", async () => {
    vi.setSystemTime(new Date("2026-11-20T14:59:50Z"));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("11月20日（金）");
    wake("2026-11-20T15:00:10Z");
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("11月21日（土）"));
  });

  // The day before is still held for a swipe, but no longer read again.
  it("開いたメモは、午前0時を越えてその日が画面から外れると閉じる", async () => {
    vi.setSystemTime(new Date("2026-11-20T14:59:50Z"));
    memosByDay = { "2026-11-20": [{ id: "memo-1", storeId: "s1", title: "時間の相談", startAt: jst("2026-11-20", "10:30"), endAt: jst("2026-11-20", "12:00") }] };
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    await user.click(await eventButton(/^メモ、時間の相談、/));
    expect(screen.getByRole("dialog", { name: "時間の相談" })).toBeTruthy();
    wake("2026-11-20T15:00:10Z");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("手で選んだ日は、午前0時を越えても動かさない", async () => {
    vi.setSystemTime(new Date("2026-11-20T14:59:50Z"));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    await user.click(screen.getByRole("button", { name: "次の日" }));
    await user.click(screen.getByRole("button", { name: "次の日" }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("11月22日（日）");
    wake("2026-11-20T15:00:10Z");
    // Give the effect a chance to run before asserting nothing moved.
    await act(async () => Promise.resolve());
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("11月22日（日）");
  });
});

describe("ScheduleV2Page の空き枠と予約の描き方 (Codex の指摘)", () => {
  const slotNames = (key: string) =>
    [...(column(key)?.querySelectorAll<HTMLElement>("[data-slot-minutes]") ?? [])].map((slot) => Number(slot.dataset.slotMinutes));

  it("描いた営業時間外には空き枠を出さず、予約のある時間の判断は作成画面に任せる", async () => {
    renderPage();
    await waitFor(() => expect(slotNames("2026-11-20:s1").length).toBeGreaterThan(0));
    const open = slotNames("2026-11-20:s1");
    // Opening hours are 10:00 to 19:00. A booked time is still offered: another
    // resource or a shorter menu may fit, and the form lists the server's times.
    expect(open[0]).toBe(600);
    expect(open).not.toContain(585);
    expect(open).toContain(960);
    expect(open).toContain(1080);
    expect(open.at(-1)).toBe(1125);
  });

  it("休業の時間には空き枠を出さず、休業と示す", async () => {
    closures = [{ id: "cl-1", storeId: "s1", startsAt: jst("2026-11-19", "00:00"), endsAt: jst("2026-11-20", "00:00"), reason: "研修日", source: "admin" }];
    renderPage();
    await waitFor(() => expect(slotNames("2026-11-20:s1").length).toBeGreaterThan(0));
    expect(slotNames("2026-11-19:s1")).toEqual([]);
    // Written at the opening time: at 0:00 it would sit above the part of the day the calendar opens on.
    expect(within(column("2026-11-19:s1") as HTMLElement).getByText("休業（研修日）").style.top).toBe(`${10 * HOUR_PX}px`);
  });

  it("重なる休業は 1 つの帯にまとめて理由を並べ、続くだけの休業は分ける", async () => {
    const closure = (id: string, start: string, end: string, reason: string | null) =>
      ({ id, storeId: "s1", startsAt: jst("2026-11-19", start), endsAt: jst("2026-11-19", end), reason, source: "admin" });
    // Out of order, with a repeated reason and one without. cl-3 overlaps cl-2 but not cl-1; cl-4 only touches.
    closures = [
      closure("cl-4", "15:00", "16:00", "撮影"),
      closure("cl-2", "12:00", "15:00", "棚卸し"),
      closure("cl-1", "11:00", "14:00", "研修"),
      closure("cl-3", "14:30", "14:45", "研修"),
      closure("cl-5", "12:30", "13:00", null),
    ];
    renderPage();
    await waitFor(() => expect(slotNames("2026-11-20:s1").length).toBeGreaterThan(0));
    const bands = [...(column("2026-11-19:s1") as HTMLElement).querySelectorAll<HTMLElement>("[data-closure]")];
    expect(bands.map((band) => band.textContent?.trim())).toEqual(["休業（研修・棚卸し）", "休業（撮影）"]);
    expect(bands.map((band) => [Number.parseFloat(band.style.top), Number.parseFloat(band.style.height)])).toEqual([
      [11 * 48, 4 * 48],
      [15 * 48, 48],
    ]);
    expect(bands.map((band) => (band.firstElementChild as HTMLElement).style.top)).toEqual(["0px", "0px"]);
    const open = slotNames("2026-11-19:s1");
    expect(open).toContain(645);
    expect(open.filter((minute) => minute >= 660 && minute < 960)).toEqual([]);
    expect(open).toContain(960);
  });

  it("休業の一覧が上限に届いた店舗は、どの日も空き枠を止めて理由を示す", async () => {
    // All before the shown week: a cut-off older closure could still be long
    // enough to reach it, so the newest starts do not tell which days are safe.
    closures = Array.from({ length: 200 }, (_, index) => ({
      id: `cl-${index}`,
      storeId: "s1",
      startsAt: new Date(Date.parse(jst("2026-01-01", "00:00")) + index * 86_400_000).toISOString(),
      endsAt: new Date(Date.parse(jst("2026-01-01", "01:00")) + index * 86_400_000).toISOString(),
      reason: null,
      source: "google_external_block",
    }));
    renderPage();
    expect(await screen.findByText(/本店の休業が読み込める上限の件数に達しました。/)).toBeTruthy();
    expect(document.querySelectorAll("[data-slot-minutes]")).toHaveLength(0);
  });

  it("来店中と完了は、色だけでなく文字でも示す", async () => {
    reservationsByDay["2026-11-21"] = [
      reservation("res-in", "2026-11-21", "13:00", "14:05", { status: "checked_in", customerDisplayName: "来店 花子" }),
      reservation("res-done", "2026-11-21", "15:00", "16:05", { status: "completed", customerDisplayName: "完了 一郎" }),
    ];
    renderPage();
    expect((await eventButton(/^来店 花子、/)).textContent).toContain("来店中");
    expect((await eventButton(/^完了 一郎、/)).textContent).toContain("完了");
  });

  it("清掃の時間を予約の中で別の帯として描く", async () => {
    renderPage();
    const booking = await eventButton(/^山田 花子、/);
    const band = booking.querySelector<HTMLElement>("[data-cleaning]");
    // 10:00 to 11:00 stored: 55 minutes of treatment, then 5 of cleaning.
    expect(band?.style.top).toBe("44px");
    expect(band?.style.height).toBe("4px");
    // The time shown on the block is the treatment's, not the slot's release.
    expect(booking.textContent).toContain("10:00–10:55");
    expect(booking.textContent).not.toContain("11:00");
  });

  it("短い予約にも清掃の帯を描き、占有5分の旧予約は施術0分として示す", async () => {
    reservationsByDay["2026-11-21"] = [
      reservation("res-short", "2026-11-21", "13:00", "13:20", { customerDisplayName: "短い 花子" }),
      reservation("res-old", "2026-11-21", "15:00", "15:05", { customerDisplayName: "旧 一郎" }),
    ];
    renderPage();
    const short = await eventButton(/^短い 花子、11月21日（土）、13:00から13:15（枠の解放 13:20）/);
    // 15 minutes of treatment, then 5 of cleaning, in a block drawn 18px tall.
    expect(short.querySelector<HTMLElement>("[data-cleaning]")?.style.top).toBe("12px");
    expect(short.querySelector<HTMLElement>("[data-cleaning]")?.style.height).toBe("4px");
    const old = await eventButton(/^旧 一郎、11月21日（土）、15:00から15:00（枠の解放 15:05）/);
    expect(old.querySelector<HTMLElement>("[data-cleaning]")?.style.top).toBe("0px");
  });

  it("DOM ではバーが予定表より先で、フォーカス中の空き枠は前に出ない（重なりの構造。当たり判定はブラウザで確認）", async () => {
    renderPage();
    await eventButton(/^山田 花子、/);
    // The slot under a booking keeps its place under it; only its ring (::after)
    // is raised, on a layer clicks pass through, so the booking takes its clicks.
    const slot = await screen.findByRole("button", { name: "11月20日（金） 10:00 本店に予約を追加" });
    expect(slot.className).not.toMatch(/(^|\s)focus-visible:z-/);
    expect(slot.className).toContain("focus-visible:after:pointer-events-none");
    // Two tones, and an outline that forced colors keep.
    expect(slot.className).toContain("focus-visible:after:outline-cal-surface");
    const bar = document.querySelector(".glass-thick") as HTMLElement;
    const scroller = document.querySelector("[data-calendar-scroll]") as HTMLElement;
    expect(bar.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Its own stacking context, so a focused slot (z-40) never draws over the bar
    // (checked in a browser: a slot scrolled under the bar no longer takes its clicks).
    expect(scroller.classList.contains("isolate")).toBe(true);
  });

  it("お知らせが増えても、高さを抑えてその中でスクロールさせる", async () => {
    failingDays.add("2026-11-18");
    renderPage();
    const alert = await screen.findByText(/11月18日（水）の予約の読み込みに失敗しました/);
    const strip = alert.closest(".overflow-y-auto") as HTMLElement;
    expect(strip.classList.contains("max-h-[40dvh]")).toBe(true);
  });
});

describe("ScheduleV2Page の一覧 (CodeRabbit の指摘)", () => {
  it("外部予定が取れない日は、通常予約だけが0件と読み上げ、ミニモを含む空日とは断定しない", async () => {
    narrow = true;
    reservationsByDay["2026-11-20"] = [];
    failingBlockDays.add("2026-11-20");
    renderPage();
    const empty = await within(shownBody()).findByText("通常の予約はありません");
    expect(within(shownBody()).queryByText("この日の予約はありません")).toBeNull();
    expect(within(shownBody()).queryByRole("heading", { name: /ミニモ予約/ })).toBeNull();
    expect(empty.closest("output")).not.toBeNull();
  });

  it("見られる店舗が無いときは、読み込みが済んだ後に「表示できる店舗がありません」と示す", async () => {
    storeState.selected = null;
    storeState.stores = [];
    const { client } = renderPage();
    // Only after the settings arrive: until then it says it is loading.
    await waitFor(() => expect(client.getQueryState(["settings"])?.status).toBe("success"));
    expect(within(shownBody()).getByText("表示できる店舗がありません。")).toBeTruthy();
    expect(screen.queryByText("予定を読み込み中…")).toBeNull();
  });

  it("上限のお知らせは、前から置いてある読み上げの領域の中身として入る", async () => {
    const { client } = renderPage();
    await eventButton(/^山田 花子、/);
    const region = document.querySelector("[data-calendar-notices] > output") as HTMLElement;
    expect(region.textContent).toBe("");
    truncatedBlockDays.add("2026-11-19");
    await act(() => client.invalidateQueries({ queryKey: ["external-blocks"] }));
    await waitFor(() => expect(region.textContent).toContain("11月19日（木）の予定が表示できる上限の件数に達しました。"));
    expect(region.isConnected).toBe(true);
  });

  it("上限のお知らせは、読み上げに割り込む alert にしない", async () => {
    truncatedBlockDays.add("2026-11-19");
    renderPage();
    const notice = await screen.findByText(/11月19日（木）の予定が表示できる上限の件数に達しました。/);
    expect(notice.closest('[role="alert"]')).toBeNull();
    expect(notice.closest("output")).not.toBeNull();
  });
});

describe("ScheduleV2Page の一覧 (Codex の指摘)", () => {
  it("件数の上限に届いた日は、選んだ店舗の予約が無くても「予約はありません」と言わない", async () => {
    narrow = true;
    reservationsByDay["2026-11-20"] = Array.from({ length: 200 }, (_, index) =>
      reservation(`many-${index}`, "2026-11-20", "09:00", "09:05", { storeId: "s2" }),
    );
    renderPage();
    expect(await screen.findByText(/11月20日（金）の予定が表示できる上限の件数に達しました。/)).toBeTruthy();
    const list = within(screen.getByRole("region", { name: "選択日の予約" }));
    expect(list.queryByText("この日の予約はありません")).toBeNull();
  });

  it("フォーカスが移らない押し方でも、詳細を閉じると押した「詳細」へ戻す", async () => {
    narrow = true;
    renderPage();
    const list = await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(within(list).getAllByRole("button", { name: "詳細" }).length).toBeGreaterThan(0));
    const details = within(list).getAllByRole("button", { name: "詳細" })[0];
    // Safari does not focus a button on click; fireEvent leaves focus where it was.
    fireEvent.click(details);
    screen.getByRole("button", { name: "詳細の中のボタン" }).focus();
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(document.activeElement).toBe(details));
  });
});

describe("ScheduleV2Page の一覧と時間軸の状態 (UX-21)", () => {
  it("一覧で予約の初回取得に失敗した日は、エラーを示し予約ゼロとは表示しない", async () => {
    narrow = true;
    failingDays.add("2026-11-20");
    renderPage();

    const failure = await screen.findByText("11月20日（金）の予約の読み込みに失敗しました。");
    expect(failure.closest('[role="alert"]')).not.toBeNull();
    const list = within(screen.getByRole("region", { name: "選択日の予約" }));
    expect(list.queryByText("この日の予約はありません")).toBeNull();
    expect(list.queryByRole("button", { name: "詳細" })).toBeNull();
  });

  it("外部予定の更新に失敗した一覧には前回のミニモの氏名・メニューを出さず時刻とエラーを残す", async () => {
    narrow = true;
    const date = "2026-11-20";
    const row = block("auto", { source: "minimo" });
    blocksByDay[date] = [row];
    const labels = blocksUrl(date) + "&minimoLabels=1";
    mocks.api.get.mockImplementation((url: string) => url === labels
      ? Promise.resolve({ ok: true, externalBlocks: [{ ...row, minimoLabel: { name: "試験 五郎", menu: "眉ケア" } }] })
      : respond(url));
    const { client } = renderPage();
    const list = () => within(shownBody()).getByRole("list", { name: "ミニモ予約" });
    await waitFor(() => expect(list().textContent).toContain("試験 五郎"));
    failingBlockDays.add(date);
    await act(() => client.invalidateQueries({ queryKey: ["external-blocks", date] }));
    expect(await screen.findByText("11月20日（金）のブロックの更新に失敗しました。")).toBeTruthy();
    expect(list().textContent).toContain("16:00–17:00");
    expect(list().textContent).not.toMatch(/試験 五郎|眉ケア/);
  });

  it("予約の更新に失敗すると、時間軸と一覧に前の予約と更新エラーを表示し、空き枠は出さない", async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await eventButton(/^山田 花子、/);
    await waitFor(() => expect(slotsIn("2026-11-20:s1")).toBeGreaterThan(0));

    failingDays.add("2026-11-20");
    await act(() => client.invalidateQueries({ queryKey: ["reservations", "2026-11-20"], exact: true }));
    const failure = "11月20日（金）の予約の更新に失敗しました。";
    expect(await screen.findByText(failure)).toBeTruthy();
    expect(screen.queryByText("11月20日（金）の予約の読み込みに失敗しました。")).toBeNull();
    expect(within(shownBody()).getByRole("button", { name: /^山田 花子、/ })).toBeTruthy();
    expect(slotsIn("2026-11-20:s1")).toBe(0);

    await user.click(screen.getByRole("button", { name: "一覧" }));
    const list = within(screen.getByRole("region", { name: "選択日の予約" }));
    expect(list.getByText(/山田 花子/)).toBeTruthy();
    expect(screen.getByText(failure)).toBeTruthy();
    expect(list.queryByText("この日の予約はありません")).toBeNull();
  });

  it("取得できた予約ゼロの日は、一覧では予約なしと示し、時間軸では空き枠を出す", async () => {
    narrow = true;
    reservationsByDay["2026-11-20"] = [];
    const user = userEvent.setup();
    renderPage();

    const list = within(screen.getByRole("region", { name: "選択日の予約" }));
    expect(await list.findByText("この日の予約はありません")).toBeTruthy();
    expect(list.queryByRole("heading", { name: /ミニモ予約/ })).toBeNull();
    expect(list.queryByRole("button", { name: "詳細" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "日" }));
    const timeline = within(shownBody());
    expect(await timeline.findByRole("button", { name: "11月20日（金） 10:00 本店に予約を追加" })).toBeTruthy();
    expect(timeline.getByRole("button", { name: /^研修、/ })).toBeTruthy();
    expect(timeline.queryByRole("button", { name: /^山田 花子、|^佐藤 一郎、/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/の予定が表示できる上限の件数に達しました/)).toBeNull();
  });
});

describe("ScheduleV2Page の最終レビュー (Codex の指摘)", () => {
  const nightBlock = (id: string, extra: Partial<ExternalBlock>) => {
    const row = block(id, { startAt: jst("2026-11-19", "22:00"), endAt: jst("2026-11-20", "02:00"), ...extra });
    // Listed by overlap, so the block comes with both days.
    blocksByDay["2026-11-19"] = [row];
    blocksByDay["2026-11-20"] = [...blocksByDay["2026-11-20"], row];
  };

  it("日をまたぐ外部予定は、各列で描いた区間を示し、読み上げは本当の日付と時刻で伝える", async () => {
    nightBlock("blk-night", { source: "google_calendar", titleSnapshot: "夜間" });
    renderPage();
    const label = "夜間、11月19日（木）、22:00から11月20日（金）02:00、Googleカレンダー";
    const friday = await waitFor(() => within(column("2026-11-20:s1") as HTMLElement).getByText(label).parentElement as HTMLElement);
    expect(friday.textContent).toContain("00:00–02:00");
    const thursday = within(column("2026-11-19:s1") as HTMLElement).getByText(label).parentElement as HTMLElement;
    expect(thursday.textContent).toContain("22:00–24:00");
  });

  it("日をまたぐブロックの取消の確認は、本当の日付と時刻を示す", async () => {
    nightBlock("blk-late", { titleSnapshot: "棚卸し", endAt: jst("2026-11-20", "01:00") });
    const user = userEvent.setup();
    renderPage();
    const buttons = await waitFor(() => {
      const found = within(column("2026-11-20:s1") as HTMLElement).getAllByRole("button", { name: /^棚卸し、/ });
      expect(found).toHaveLength(1);
      return found;
    });
    await user.click(buttons[0]);
    expect(screen.getByRole("alertdialog", { name: "ブロックを取消しますか?" }).textContent).toContain(
      "棚卸し（11月19日（木）、22:00から11月20日（金）01:00）を取消します。",
    );
  });

  it("承認待ちの一覧が上限に届いたら、店舗の件数を「以上」として示す", async () => {
    pendingRows = Array.from({ length: 200 }, (_, index) =>
      reservation(`p-${index}`, "2026-11-21", "12:00", "13:00", { status: "pending_approval", storeId: "s2" }),
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "承認待ち 0件以上" }));
    // The shared card is told too, so it does not call the store's list empty.
    expect(screen.getByRole("button", { name: /^承認待ちの予約（s1）$/ }).dataset.listCapped).toBe("true");
  });

  it("営業時間が未設定の店舗には空き枠を出さず、設定と同じく予約を受け付けていないと示す", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    businessHours = weekOfHours("s1", "10:00", "19:00");
    renderPage();
    // 東口店 has no hours in the fixture either.
    expect(await screen.findByText(/駅前店・東口店は営業時間が未設定のため、予約を受け付けていません。/)).toBeTruthy();
    await waitFor(() => expect(slotsIn("2026-11-20:s1")).toBeGreaterThan(0));
    expect(slotsIn("2026-11-20:s2")).toBe(0);
  });

  it("終日休みの日があっても、開く位置は営業する日の開店に合わせる", async () => {
    businessHours = weekOfHours("s1", "13:00", "19:00").map((row) => (row.weekday === 0 ? { ...row, active: false } : row));
    renderPage();
    await eventButton(/^山田 花子、/);
    // 13:00 opening less 30 minutes, at 48px an hour; Sunday's closed day does not pull it to 09:00.
    expect((document.querySelector("[data-calendar-scroll]") as HTMLElement).scrollTop).toBe(600);
  });

  it("カルテの次回予約から開いた作成画面を閉じると、予定表へフォーカスを移す（StrictMode でも）", async () => {
    renderPage({ state: { rebook: { id: "c-9", displayName: "鈴木 次回" } }, strict: true });
    await waitFor(() => expect(captured.create).not.toBeNull());
    // The real form holds focus; leave it on <body> as closing that form would.
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    act(() => (captured.create?.onClose as () => void)());
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-calendar-scroll]")));
  });

  it("空き枠の高さは位置と同じく px で決め、文字の大きさで隣へはみ出さない", async () => {
    renderPage();
    const slot = await screen.findByRole("button", { name: "11月19日（木） 10:00 本店に予約を追加" });
    expect(slot.style.height).toBe("12px");
  });

  it("日と取得元が違う失敗は、別々の文で示す", async () => {
    failingDays.add("2026-11-16");
    failingBlockDays.add("2026-11-17");
    renderPage();
    expect(await screen.findByText("11月16日（月）の予約の読み込みに失敗しました。")).toBeTruthy();
    expect(await screen.findByText("11月17日（火）のブロックの読み込みに失敗しました。")).toBeTruthy();
  });

  it("同じ日でも、取得元ごとに初回の読み込みと更新を分けて示す", async () => {
    failingBlockDays.add("2026-11-18");
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText("11月18日（水）のブロックの読み込みに失敗しました。")).toBeTruthy();
    // The bookings were shown once; now their refresh fails too.
    failingDays.add("2026-11-18");
    await user.click(screen.getByRole("button", { name: "再読み込み" }));
    expect(await screen.findByText("11月18日（水）の予約の更新・ブロックの読み込みに失敗しました。")).toBeTruthy();
  });

  it("外部予定の取得に失敗した日と、件数の上限に届いた日だけ空き枠を止める", async () => {
    failingBlockDays.add("2026-11-18");
    truncatedBlockDays.add("2026-11-19");
    renderPage();
    expect(await screen.findByText(/11月19日（木）の予定が表示できる上限の件数に達しました。/)).toBeTruthy();
    await waitFor(() => expect(slotsIn("2026-11-20:s1")).toBeGreaterThan(0));
    expect(slotsIn("2026-11-18:s1")).toBe(0);
    expect(slotsIn("2026-11-19:s1")).toBe(0);
  });
});

type PointerInit = { id?: number; type?: string; primary?: boolean };
const point = (kind: "pointerDown" | "pointerMove" | "pointerUp", target: Element, x: number, y: number, init: PointerInit = {}) =>
  fireEvent[kind](target, { pointerId: init.id ?? 1, pointerType: init.type ?? "touch", isPrimary: init.primary ?? true, clientX: x, clientY: y });
/** One finger from (x, 400) moved by (dx, dy) in two steps, then lifted. */
const swipe = (target: Element, dx: number, dy = 0, init: PointerInit & { x?: number } = {}) => {
  const x = init.x ?? 300;
  point("pointerDown", target, x, 400, init);
  point("pointerMove", target, x + dx / 2, 400 + dy / 2, init);
  point("pointerMove", target, x + dx, 400 + dy, init);
  point("pointerUp", target, x + dx, 400 + dy, init);
};
const scroller = () => document.querySelector("[data-calendar-scroll]") as HTMLElement;
const heading = () => screen.getByRole("heading", { level: 1 }).textContent;
const storeColumnsViewport = () => {
  const viewport = shownBody().querySelector<HTMLElement>("[data-calendar-columns-scroll]");
  if (!viewport) throw new Error("Store columns scroll viewport was not rendered");
  return viewport;
};

it("全店舗の列があふれるときは、列の端に着いても本文のタッチと wheel で日付を送らない", async () => {
  storeState.selected = null;
  storeState.stores = STORES;
  renderPage();
  const card = await eventButton(/^駅前 次郎、/);
  const viewport = storeColumnsViewport();
  Object.defineProperties(viewport, { clientWidth: { value: 280 }, scrollWidth: { value: 360 } });

  swipe(card, -150);
  expect(heading()).toBe("11月20日（金）");
  expect(fireEvent.wheel(viewport, { deltaX: 100 })).toBe(true);

  // jsdom does not perform the native scroll: place the columns at their right edge.
  viewport.scrollLeft = 80;
  fireEvent.scroll(viewport);
  const header = [...document.querySelectorAll<HTMLElement>('[data-period-side="0"] [data-calendar-columns-scroll]')]
    .find((element) => !scroller().contains(element));
  expect(header?.scrollLeft).toBe(80);
  expect(fireEvent.wheel(viewport, { deltaX: 120 })).toBe(true);
  swipe(viewport, -150);
  expect(heading()).toBe("11月20日（金）");
});

it("列があふれてもヘッダーの帯を触って日を送り、ボタンのタップと払いを区別する", async () => {
  storeState.selected = null;
  storeState.stores = STORES;
  const user = userEvent.setup();
  renderPage();
  await eventButton(/^駅前 次郎、/);
  Object.defineProperties(storeColumnsViewport(), { clientWidth: { value: 280 }, scrollWidth: { value: 360 } });
  const band = screen.getByRole("group", { name: "日付の移動" });
  const prev = within(band).getByRole("button", { name: "前の日" });
  const next = within(band).getByRole("button", { name: "次の日" });

  swipe(band, -150);
  expect(heading()).toBe("11月21日（土）");
  await user.click(prev);
  expect(heading()).toBe("11月20日（金）");
  point("pointerDown", next, 300, 50);
  point("pointerUp", next, 300, 50);
  fireEvent.click(next, { detail: 1 });
  expect(heading()).toBe("11月21日（土）");

  swipe(prev, -150);
  fireEvent.click(prev, { detail: 1 });
  expect(heading()).toBe("11月22日（日）");
  swipe(band, -150, 0, { type: "mouse" });
  swipe(band, -150, 0, { type: "pen" });
  expect(heading()).toBe("11月22日（日）");
  // A fast flick can lift before any move decides its axis; its click is still no press.
  point("pointerDown", next, 300, 50);
  point("pointerUp", next, 150, 50);
  fireEvent.click(next, { detail: 1 });
  expect(heading()).toBe("11月23日（月）");

  await user.click(within(band).getByRole("button", { name: "11月23日（月）" }));
  expect(screen.getByRole("dialog", { name: "日付選択" })).toBeTruthy();
});

it("列があふれていても、ヘッダーの帯の上の横 wheel で日を送り、ブラウザの戻る・進むに渡さない（INT-03-07、INT-05-02）", async () => {
  storeState.selected = null;
  storeState.stores = STORES;
  renderPage();
  await eventButton(/^駅前 次郎、/);
  Object.defineProperties(storeColumnsViewport(), { clientWidth: { value: 280 }, scrollWidth: { value: 360 } });
  const band = screen.getByRole("group", { name: "日付の移動" });

  // A vertical gesture over the bar is left to the browser.
  expect(fireEvent.wheel(band, { deltaY: 120 })).toBe(true);
  expect(heading()).toBe("11月20日（金）");
  await quiet();
  expect(fireEvent.wheel(within(band).getByRole("button", { name: "次の日" }), { deltaX: 50 })).toBe(false);
  expect(fireEvent.wheel(band, { deltaX: 40 })).toBe(false);
  expect(heading()).toBe("11月21日（土）");
  await quiet();
  // The body's overflowing columns (the new day's) still keep their own sideways scroll.
  Object.defineProperties(storeColumnsViewport(), { clientWidth: { value: 280 }, scrollWidth: { value: 360 } });
  expect(fireEvent.wheel(storeColumnsViewport(), { deltaX: 100 })).toBe(true);
  expect(heading()).toBe("11月21日（土）");
});

it("操作の途中で列が収まっても担当は変わらず、次の操作から本文で日付を送れる", async () => {
  const resized: ResizeObserverCallback[] = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resized.push(callback); }
    observe() {}
    disconnect() {}
  });
  storeState.selected = null;
  storeState.stores = STORES;
  renderPage();
  await eventButton(/^駅前 次郎、/);
  const viewport = storeColumnsViewport();
  let width = 280;
  Object.defineProperties(viewport, { clientWidth: { get: () => width }, scrollWidth: { value: 360 } });
  const resize = () => act(() => {
    for (const callback of resized) callback([], {} as ResizeObserver);
  });
  resize();
  expect(viewport.classList.contains("touch-pan-y")).toBe(false);

  point("pointerDown", viewport, 300, 400);
  expect(fireEvent.wheel(viewport, { deltaX: 100 })).toBe(true);
  width = 360;
  resize();
  expect(viewport.classList.contains("touch-pan-y")).toBe(true);
  point("pointerMove", viewport, 150, 400);
  point("pointerUp", viewport, 150, 400);
  expect(fireEvent.wheel(viewport, { deltaX: 120 })).toBe(true);
  expect(heading()).toBe("11月20日（金）");

  await quiet();
  expect(fireEvent.wheel(viewport, { deltaX: 100 })).toBe(false);
  expect(heading()).toBe("11月21日（土）");
  swipe(storeColumnsViewport(), -150);
  expect(heading()).toBe("11月22日（日）");
  swipe(screen.getByRole("group", { name: "日付の移動" }), 150);
  expect(heading()).toBe("11月21日（土）");
});

describe("ScheduleV2Page のフリック（T006）", () => {
  it("日表示で内容を左へ送ると次の日、右へ送ると前の日へ動く", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    swipe(scroller(), -80);
    expect(heading()).toBe("11月21日（土）");
    swipe(scroller(), 80);
    swipe(scroller(), 80);
    expect(heading()).toBe("11月19日（木）");
  });

  it("週表示では 1 週ずつ動く", async () => {
    renderPage();
    await screen.findByRole("button", { name: "11月16日（月）の日表示を開く" });
    swipe(scroller(), -80);
    expect(screen.getByRole("button", { name: /^11月23日（月）の日表示を開く/ })).toBeTruthy();
    swipe(scroller(), 80);
    swipe(scroller(), 80);
    expect(screen.getByRole("button", { name: /^11月9日（月）の日表示を開く/ })).toBeTruthy();
  });

  it("年をまたいでも JST の日付で 1 日ずつ動く", async () => {
    // 00:30 on 1 January in JST, still 31 December in UTC.
    vi.setSystemTime(new Date("2026-12-31T15:30:00Z"));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    expect(heading()).toBe("1月1日（金）");
    swipe(scroller(), 80);
    expect(heading()).toBe("12月31日（木）");
    expect(screen.getByText("2026年12月31日 (木)").getAttribute("aria-live")).toBe("polite");
    swipe(scroller(), -80);
    swipe(scroller(), -80);
    expect(heading()).toBe("1月2日（土）");
  });

  it("短い横の動き、縦や斜めの動きでは日付を変えない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    swipe(scroller(), -50);
    swipe(scroller(), 30, 80);
    swipe(scroller(), 0, -120);
    expect(heading()).toBe("11月20日（金）");
  });

  it("マウスのドラッグ、画面の端から始めた操作、2本目の指が触れた操作では日付を変えない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    swipe(scroller(), -120, 0, { type: "mouse" });
    swipe(scroller(), 120, 0, { x: 10 });
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 260, 400);
    point("pointerDown", scroller(), 500, 400, { id: 2, primary: false });
    point("pointerMove", scroller(), 200, 400);
    point("pointerUp", scroller(), 200, 400);
    expect(heading()).toBe("11月20日（金）");
  });

  it("予約の上で横に動かして離したあとは、その予約を開かない。次に触れたときは開く", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const card = await eventButton(/^山田 花子、/);
    swipe(card, -30);
    // The click a touch produces carries its click count.
    fireEvent.click(card, { detail: 1 });
    expect(screen.queryByRole("dialog", { name: "予約の詳細" })).toBeNull();
    // A swipe whose touch produced no click: the next touch clears the guard.
    swipe(card, -30);
    point("pointerDown", card, 300, 400);
    point("pointerUp", card, 300, 400);
    fireEvent.click(card, { detail: 1 });
    expect(screen.getByRole("dialog", { name: "予約の詳細" })).toBeTruthy();
  });

  it("横に動かした直後でも、キーボードでのクリック（Enter）は予約を開く", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const card = await eventButton(/^山田 花子、/);
    swipe(card, -30);
    fireEvent.click(card, { detail: 0 });
    expect(screen.getByRole("dialog", { name: "予約の詳細" })).toBeTruthy();
  });

  it("本文の外に2本目の指が触れても、そのフリックは止める", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const title = screen.getByRole("heading", { level: 1 });
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 200, 400);
    point("pointerDown", title, 100, 40, { id: 2, primary: false });
    point("pointerUp", title, 100, 40, { id: 2, primary: false });
    point("pointerUp", scroller(), 200, 400);
    expect(heading()).toBe("11月20日（金）");
  });

  it("確定は指を離した位置の距離で決める", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 215, 400);
    point("pointerUp", scroller(), 240, 400);
    expect(heading()).toBe("11月20日（金）");
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 240, 400);
    point("pointerUp", scroller(), 215, 400);
    expect(heading()).toBe("11月21日（土）");
  });

  it("向きが決まる前に指を離しても、離した位置で向きと距離を決める", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 294, 400);
    point("pointerUp", scroller(), 215, 400);
    expect(heading()).toBe("11月21日（土）");
  });

  it("横の動きが止まってから縦にだけ動いて離した指は、止めたものとする", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    point("pointerDown", scroller(), 300, 400);
    vi.setSystemTime(Date.now() + 20);
    point("pointerMove", scroller(), 230, 400);
    vi.setSystemTime(Date.now() + 51);
    point("pointerMove", scroller(), 230, 420);
    vi.setSystemTime(Date.now() + 1);
    // 70px, under 20% of 375px, and still sideways for 52ms: no flick.
    point("pointerUp", scroller(), 230, 420);
    expect(heading()).toBe("11月20日（金）");
  });

  it("止めてから短く速く払った指は、払った速さで決める", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    point("pointerDown", scroller(), 300, 400);
    vi.setSystemTime(Date.now() + 130);
    point("pointerMove", scroller(), 300, 404);
    vi.setSystemTime(Date.now() + 20);
    point("pointerMove", scroller(), 270, 404);
    vi.setSystemTime(Date.now() + 10);
    // 30px in 20ms after holding still: a flick.
    point("pointerUp", scroller(), 270, 404);
    expect(heading()).toBe("11月21日（土）");
  });

  it("最後の動きから離れた位置で指を離したときは、その分も速さに入れる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    point("pointerDown", scroller(), 300, 400);
    vi.setSystemTime(Date.now() + 50);
    point("pointerMove", scroller(), 295, 400);
    vi.setSystemTime(Date.now() + 10);
    // 45px in 60ms: a flick, though the last move alone was slow.
    point("pointerUp", scroller(), 255, 400);
    expect(heading()).toBe("11月21日（土）");
  });

  it("掴んでいた予約が描き直しで消えて捕捉を失ったら中止し、元の日のまま戻す（INT-10-02）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const lost = () => fireEvent(document, new PointerEvent("lostpointercapture", { pointerId: 1, bubbles: true }));
    const card = await eventButton(/^山田 花子、/);
    const title = screen.getByRole("heading", { level: 1 });
    point("pointerDown", card, 300, 400);
    point("pointerMove", card, 215, 400);
    card.remove();
    lost();
    point("pointerUp", title, 215, 400);
    expect(heading()).toBe("11月20日（金）");
    expect([...document.querySelectorAll<HTMLElement>("[data-swipe-pane]")].map((pane) => pane.style.transform)).toEqual(["", ""]);
    // After a normal lift the browser also releases the capture: nothing more happens.
    swipe(scroller(), -80);
    lost();
    expect(heading()).toBe("11月21日（土）");
  });

  it("画面の大きさが変わる・ウィンドウを離れる・画面が隠れると中止し、遅れて指を離しても動かさない（INT-10-04・05）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const panes = () => [...document.querySelectorAll<HTMLElement>("[data-swipe-pane]")].map((pane) => pane.style.transform);
    const interruptions: Array<[string, () => void]> = [
      ["resize", () => fireEvent(window, new Event("resize"))],
      ["blur", () => fireEvent(window, new Event("blur"))],
      [
        "hidden",
        () => {
          vi.spyOn(document, "hidden", "get").mockReturnValue(true);
          fireEvent(document, new Event("visibilitychange"));
        },
      ],
    ];
    for (const [name, interrupt] of interruptions) {
      point("pointerDown", scroller(), 300, 400);
      point("pointerMove", scroller(), 200, 400);
      interrupt();
      expect(panes(), name).toEqual(["", ""]);
      point("pointerUp", scroller(), 200, 400);
      expect(heading(), name).toBe("11月20日（金）");
      vi.restoreAllMocks();
    }
  });

  it("フリックの途中で本文の大きさが変わったら中止し、指を離しても動かさない（INT-10-04）", async () => {
    const resized: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resized.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const panes = () => [...document.querySelectorAll<HTMLElement>("[data-swipe-pane]")].map((pane) => pane.style.transform);
    const report = () =>
      act(() => {
        for (const callback of resized) callback([], {} as ResizeObserver);
      });
    let width = 375;
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => width });
    // A report with the same width (the first report, a change of height only) keeps the swipe.
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 200, 400);
    report();
    expect(panes()).toEqual(["translateX(-100px)", "translateX(-100px)"]);
    point("pointerUp", scroller(), 200, 400);
    expect(heading()).toBe("11月21日（土）");
    // A changed width seen while the finger is held still ends the swipe at once.
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 200, 400);
    width = 360;
    report();
    expect(panes()).toEqual(["", ""]);
    width = 375;
    point("pointerUp", scroller(), 200, 400);
    expect(heading()).toBe("11月21日（土）");
    // A width that differs where the finger lifts, before any observer has run.
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 200, 400);
    width = 360;
    point("pointerUp", scroller(), 200, 400);
    expect(heading()).toBe("11月21日（土）");
  });

  it("狭い画面の一覧でもフリックで日を送る", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    expect(heading()).toBe("11/20（金）");
    swipe(scroller(), -80);
    expect(heading()).toBe("11/21（土）");
  });

  it("指に合わせて中身と日付の行が動き、離すと戻る。動きを減らす設定では動かさない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const panes = () => [...document.querySelectorAll<HTMLElement>("[data-swipe-pane]")];
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 260, 400);
    expect(panes().map((pane) => pane.style.transform)).toEqual(["translateX(-40px)", "translateX(-40px)"]);
    point("pointerUp", scroller(), 260, 400);
    expect(panes().map((pane) => pane.style.transform)).toEqual(["", ""]);

    reduceMotion = true;
    point("pointerDown", scroller(), 300, 400, { id: 3 });
    point("pointerMove", scroller(), 200, 400, { id: 3 });
    expect(panes().map((pane) => pane.style.transform)).toEqual(["", ""]);
    point("pointerUp", scroller(), 200, 400, { id: 3 });
    expect(heading()).toBe("11月21日（土）");
  });

  it("設定が届くのと同じ描画で週を送っても、営業開始の位置で開く", async () => {
    // The settings never arrive by fetch here; they land in the cache in the
    // same render as the step, which is the order that once skipped the opening.
    mocks.api.get.mockImplementation((url: string) => (url.startsWith("/api/admin/settings") ? new Promise(() => {}) : respond(url)));
    const { client } = renderPage();
    await screen.findByRole("button", { name: "次の週" });
    notifyManager.setScheduler((callback) => callback());
    try {
      act(() => {
        client.setQueryData(["settings"], { ok: true, settings: settings() });
        fireEvent.click(screen.getByRole("button", { name: "次の週" }));
      });
    } finally {
      notifyManager.setScheduler((callback) => setTimeout(callback, 0));
    }
    await screen.findByRole("button", { name: /^11月23日（月）の日表示を開く/ });
    // 10:00 opening less 30 minutes, at 48px an hour.
    expect(scroller().scrollTop).toBe(456);
  });

  it("前後のボタンやフリックで期間を移っても、見ていた時間帯の位置を保つ（INT-01-05）", async () => {
    const user = userEvent.setup();
    renderPage();
    await eventButton(/^山田 花子、/);
    scroller().scrollTop = 700;
    await user.click(screen.getByRole("button", { name: "次の週" }));
    expect(scroller().scrollTop).toBe(700);
    swipe(scroller(), -80);
    expect(scroller().scrollTop).toBe(700);
  });
});

// jsdom has no Web Animations: a stand-in keeps each animation, so a test reads
// its keyframes, moves its clock and lets it finish.
type Glide = {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  currentTime: number;
  onfinish: (() => void) | null;
  cancelled: boolean;
  cancel: () => void;
  finish: () => void;
};
let glides: Glide[] = [];
const flights = () => glides.filter((glide) => glide.options.fill === "forwards" && !glide.cancelled);
const xOf = (keyframe: Keyframe | undefined) => Number(/translateX\((-?[\d.e-]+)px\)/.exec(String(keyframe?.transform))?.[1]);
const paneTransforms = () => [...document.querySelectorAll<HTMLElement>("[data-swipe-pane]")].map((pane) => pane.style.transform);
// jsdom 31 rounds CSS numbers when it serializes a style, so compare fractional offsets as numbers.
const paneOffsets = () => paneTransforms().map((transform) => xOf({ transform }));
const wide = () => Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
/** One finger moved by dx over ms in two steps, then lifted where it stopped. */
const flick = (dx: number, ms: number) => {
  point("pointerDown", scroller(), 300, 400);
  vi.setSystemTime(Date.now() + ms / 2);
  point("pointerMove", scroller(), 300 + dx / 2, 400);
  vi.setSystemTime(Date.now() + ms / 2);
  point("pointerMove", scroller(), 300 + dx, 400);
  point("pointerUp", scroller(), 300 + dx, 400);
};
const reservationReads = (date: string) =>
  mocks.api.get.mock.calls.filter(([url]) => url === `/api/admin/reservations?range=date&date=${date}`).length;
const blocksUrl = (date: string) => `/api/admin/external-blocks?from=${date}&to=${date}&status=active`;
const blockReads = (date: string) => mocks.api.get.mock.calls.filter(([url]) => url === blocksUrl(date)).length;

describe("ScheduleV2Page の期間取得の応答順序 (INT-11)", () => {
  function holdResponses(...urls: string[]) {
    const held = new Set(urls);
    const answers: Array<() => void> = [];
    mocks.api.get.mockImplementation((url: string) => {
      if (!held.delete(url)) return respond(url);
      const old = respond(url);
      return new Promise((resolve) => answers.push(() => resolve(old)));
    });
    return answers;
  }

  async function deliverLateAnswers(answers: readonly (() => void)[]) {
    // Flush query notifications inside act before checking what is still shown.
    notifyManager.setScheduler((callback) => callback());
    try {
      await act(async () => {
        for (const answer of answers) answer();
      });
    } finally {
      notifyManager.setScheduler((callback) => setTimeout(callback, 0));
    }
  }

  it("前の日の予約とブロックが後から届いても、移動先の予定だけを表示する", async () => {
    storeState.selected = null;
    reservationsByDay["2026-11-21"] = [
      reservation("res-next", "2026-11-21", "10:00", "11:00", { customerDisplayName: "土曜 五郎" }),
    ];
    blocksByDay["2026-11-20"] = [block("blk-old", {
      titleSnapshot: "前の日の夜間作業",
      startAt: jst("2026-11-20", "23:00"),
      endAt: jst("2026-11-21", "01:00"),
    })];
    blocksByDay["2026-11-21"] = [block("blk-next", {
      titleSnapshot: "土曜の研修",
      startAt: jst("2026-11-21", "15:00"),
      endAt: jst("2026-11-21", "16:00"),
    })];
    const answers = holdResponses("/api/admin/reservations?range=date&date=2026-11-20", blocksUrl("2026-11-20"));
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(answers).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "次の日" }));
    await eventButton(/^土曜 五郎、/);
    await eventButton(/^土曜の研修、/);

    await deliverLateAnswers(answers);

    expect(heading()).toBe("11月21日（土）");
    const current = within(shownBody());
    expect(current.getByRole("button", { name: /^土曜 五郎、/ })).toBeTruthy();
    expect(current.getByRole("button", { name: /^土曜の研修、/ })).toBeTruthy();
    expect(current.queryByRole("button", { name: /^山田 花子、|^前の日の夜間作業、/ })).toBeNull();
  });

  it("前の日で送った店舗設定の更新が後から届いても、移動先では新しい営業時間を使う", async () => {
    storeState.selected = null;
    const user = userEvent.setup();
    const { client } = renderPage();
    await screen.findByRole("button", { name: "11月20日（金） 10:00 本店に予約を追加" });

    // The settings endpoint is shared across days. Hold one refresh from Friday
    // while another refresh from Saturday returns the changed hours first.
    businessHours = weekOfHours("s1", "12:00", "13:00");
    const answers = holdResponses("/api/admin/settings");
    act(() => {
      void client.refetchQueries({ queryKey: ["settings"] });
    });
    await waitFor(() => expect(answers).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "次の日" }));
    businessHours = weekOfHours("s1", "14:00", "15:00");
    await act(() => client.refetchQueries({ queryKey: ["settings"] }));
    const latestSlot = "11月21日（土） 14:00 本店に予約を追加";
    await screen.findByRole("button", { name: latestSlot });

    await deliverLateAnswers(answers);

    expect(heading()).toBe("11月21日（土）");
    const current = within(shownBody());
    expect(current.getByRole("button", { name: latestSlot })).toBeTruthy();
    expect(current.queryByRole("button", { name: "11月21日（土） 12:00 本店に予約を追加" })).toBeNull();
  });
});

// The production client tries a failed read once more (lib/query-client.ts); here at once.
const retryOnce = () => new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 }, mutations: { retry: false } } });

describe("ScheduleV2Page のすべるフリック（T006 の 3 つ目）", () => {
  beforeEach(() => {
    glides = [];
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
        const glide: Glide = {
          keyframes,
          options,
          currentTime: 0,
          onfinish: null,
          cancelled: false,
          cancel: () => {
            glide.cancelled = true;
          },
          finish: () => {
            glide.currentTime = Number(options.duration);
            glide.onfinish?.();
          },
        };
        glides.push(glide);
        return glide;
      },
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "animate");
  });

  it("前後の日は左右に並べて見せるだけにし、読み上げ・フォーカス・押下の対象から外す", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const side = (at: string) => document.querySelector<HTMLElement>(`[data-calendar-scroll] [data-period-side="${at}"]`) as HTMLElement;
    expect(side("-1").querySelector('[data-calendar-column="2026-11-19:s1"]')).not.toBeNull();
    expect(side("1").querySelector('[data-calendar-column="2026-11-21:s1"]')).not.toBeNull();
    for (const at of ["-1", "1"]) {
      expect(side(at).getAttribute("aria-hidden")).toBe("true");
      expect(side(at).hasAttribute("inert")).toBe(true);
    }
    expect(side("0").hasAttribute("inert")).toBe(false);
    // The bar's names come in with them: a strip of three there too.
    expect(document.querySelectorAll("[data-swipe-pane] > [data-period-side]")).toHaveLength(6);
    expect(screen.queryAllByRole("button", { name: /11月21日/ })).toHaveLength(0);
  });

  it("離すと指の速さのまま隣の日まですべり、着いたところで日付を変える", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    const incoming = document.querySelector('[data-calendar-scroll] [data-period-side="1"]');
    flick(-100, 80);
    // The step waits for the landing, so its render never stalls the glide.
    expect(heading()).toBe("11月20日（金）");
    expect(flights()).toHaveLength(2);
    const [glide] = flights();
    // Its first frame is already a frame on from the lift, at the finger's 1.25px/ms or faster, short of the day.
    expect(-100 - xOf(glide.keyframes[0])).toBeGreaterThanOrEqual(1.25 * FRAME_MS);
    expect(xOf(glide.keyframes[0])).toBeGreaterThan(-200);
    expect(xOf(glide.keyframes.at(-1))).toBe(-375);
    act(() => glide.finish());
    expect(heading()).toBe("11月21日（土）");
    // The day that came in is the same element, now the shown one.
    expect(shownBody()).toBe(incoming);
    expect(paneTransforms()).toEqual(["", ""]);
    expect(flights()).toHaveLength(0);
  });

  it("短くても速く払えば隣の日へ、ゆっくり短く動かして止めてから離せば元の日へすべる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-40, 50);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(-375);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月21日（土）");
    flick(-40, 400);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月21日（土）");
    // Quick, then held still for more than 40ms before the lift.
    point("pointerDown", scroller(), 300, 400);
    vi.setSystemTime(Date.now() + 25);
    point("pointerMove", scroller(), 280, 400);
    vi.setSystemTime(Date.now() + 25);
    point("pointerMove", scroller(), 260, 400);
    vi.setSystemTime(Date.now() + 50);
    point("pointerUp", scroller(), 260, 400);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月21日（土）");
  });

  it("確定の距離を越えても、戻す向きに動かしながら離すと元の日へすべる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    point("pointerDown", scroller(), 300, 400);
    // A move a frame: out to 200, then back 2.5px a frame (about 0.15px/ms).
    for (const x of [280, 260, 240, 220, 200, 202.5, 205, 207.5, 210, 212.5, 215]) {
      vi.setSystemTime(Date.now() + 16);
      point("pointerMove", scroller(), x, 400);
    }
    point("pointerUp", scroller(), 215, 400);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月20日（金）");
  });

  it("指を止めて 160ms 後に戻して離しても、止める前の記録から戻す速さを求め、元の日へすべる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    point("pointerDown", scroller(), 300, 400);
    vi.setSystemTime(Date.now() + 60);
    point("pointerMove", scroller(), 150, 400);
    vi.setSystemTime(Date.now() + 160);
    point("pointerMove", scroller(), 168, 400);
    vi.setSystemTime(Date.now() + 5);
    point("pointerUp", scroller(), 168, 400);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
  });

  it("止めて戻したあと、同じ横の位置のまま縦にだけ動いてから離しても、元の日へすべる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    point("pointerDown", scroller(), 300, 400);
    vi.setSystemTime(Date.now() + 60);
    point("pointerMove", scroller(), 150, 400);
    vi.setSystemTime(Date.now() + 160);
    point("pointerMove", scroller(), 168, 400);
    for (const y of [410, 420]) {
      vi.setSystemTime(Date.now() + 10);
      point("pointerMove", scroller(), 168, y);
    }
    vi.setSystemTime(Date.now() + 5);
    point("pointerUp", scroller(), 168, 420);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
  });

  it("すべっている途中で触れると、その日に変わって指がその位置で掴み、触れただけでは何も押さない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    const [glide] = flights();
    glide.currentTime = FRAME_MS * 3;
    const held = frameAt(glide.keyframes.map(xOf), FRAME_MS * 3) + 375;
    point("pointerDown", scroller(), 200, 400);
    expect(heading()).toBe("11月21日（土）");
    expect(paneOffsets()).toEqual([expect.closeTo(held, 2), expect.closeTo(held, 2)]);
    point("pointerUp", scroller(), 200, 400);
    // Let go without moving: the strip goes back to the day now shown.
    expect(xOf(flights()[0].keyframes[0])).toBeLessThan(held);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    const slot = within(shownBody()).getAllByRole("button", { name: /に予約を追加$/ })[0];
    fireEvent.click(slot, { detail: 1 });
    expect(captured.create).toBeNull();
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月21日（土）");
  });

  it("すべっている途中で掴んだ指が縦に動くか、ブラウザに引き取られたら、掴んだ日のまま帯を戻す", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    const interruptions: Array<[string, () => void]> = [
      ["vertical", () => point("pointerMove", scroller(), 200, 440)],
      ["cancel", () => fireEvent.pointerCancel(scroller(), { pointerId: 1 })],
    ];
    for (const [index, [name, interrupt]] of interruptions.entries()) {
      flick(-100, 80);
      flights()[0].currentTime = FRAME_MS * 3;
      point("pointerDown", scroller(), 200, 400);
      interrupt();
      expect(xOf(flights()[0]?.keyframes.at(-1)), name).toBe(0);
      act(() => flights()[0].finish());
      point("pointerUp", scroller(), 200, 440);
      expect(paneTransforms(), name).toEqual(["", ""]);
      expect(heading(), name).toBe(index === 0 ? "11月21日（土）" : "11月22日（日）");
    }
  });

  it("掴んだ後は、掴んだ指の動いた量と速さで決め、引き継いだずれは出だしの位置にだけ使う", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    flights()[0].currentTime = FRAME_MS * 3;
    const held = frameAt(flights()[0].keyframes.map(xOf), FRAME_MS * 3) + 375;
    point("pointerDown", scroller(), 200, 400);
    point("pointerMove", scroller(), 187, 400);
    point("pointerUp", scroller(), 187, 400);
    // 13px is no swipe: the caught day stays, from where the strip was.
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    expect(xOf(flights()[0].keyframes[0])).toBeLessThan(held - 13);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月21日（土）");
  });

  it("指を置いたまま前後のボタンで期間が変わったら、その指を離しても動かさない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 200, 400);
    fireEvent.click(screen.getByRole("button", { name: "次の日" }));
    expect(heading()).toBe("11月21日（土）");
    expect(paneTransforms()).toEqual(["", ""]);
    point("pointerUp", scroller(), 200, 400);
    expect(flights()).toHaveLength(0);
    expect(heading()).toBe("11月21日（土）");
  });

  it("すべっている途中で画面の大きさが変わったら、すぐに着地させる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    fireEvent(window, new Event("resize"));
    expect(heading()).toBe("11月21日（土）");
    expect(flights()).toHaveLength(0);
    expect(paneTransforms()).toEqual(["", ""]);
  });

  it("指で帯を動かしたまま本文の幅だけが変わったら、すべらせずにすぐ元へ戻す（INT-10-04）", async () => {
    const resized: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resized.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    let width = 375;
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => width });
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 200, 400);
    width = 345;
    act(() => {
      for (const callback of resized) callback([], {} as ResizeObserver);
    });
    expect(flights()).toHaveLength(0);
    expect(paneTransforms()).toEqual(["", ""]);
    point("pointerUp", scroller(), 200, 400);
    expect(heading()).toBe("11月20日（金）");
  });

  it("横 wheel の 1 回の操作は、慣性がすべりをまたいでも 1 期間しか動かさない（INT-13-06）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    fireEvent.wheel(scroller(), { deltaX: 100 });
    expect(heading()).toBe("11月21日（土）");
    // Its momentum goes on, never 250ms apart, while a touch glides to the next day.
    flick(-100, 80);
    for (let i = 0; i < 4; i++) {
      await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
      fireEvent.wheel(scroller(), { deltaX: 100 });
    }
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月22日（日）");
    fireEvent.wheel(scroller(), { deltaX: 100 });
    expect(heading()).toBe("11月22日（日）");
  });

  it("すべりの間に始まった縦の wheel は、その操作の向きを縦に決め、着いたあとの横の入力でも期間を動かさない（INT-03-08）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    expect(fireEvent.wheel(scroller(), { deltaY: 120 })).toBe(false);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月21日（土）");
    // The same gesture, with no 250ms gap, turns sideways after the landing.
    fireEvent.wheel(scroller(), { deltaX: 200 });
    expect(heading()).toBe("11月21日（土）");
  });

  it("すべっている間と、指で帯を動かしている間は、wheel を受け付けず、元の位置にあるときは受け付ける", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    expect(fireEvent.wheel(scroller(), { deltaY: 120 })).toBe(false);
    expect(fireEvent.wheel(scroller(), { deltaX: 200 })).toBe(false);
    // INT-05-04: ctrl + wheel is the browser's zoom, also while it glides.
    expect(fireEvent.wheel(scroller(), { deltaY: 120, ctrlKey: true })).toBe(true);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11月21日（土）");
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 250, 400);
    expect(fireEvent.wheel(scroller(), { deltaY: 120 })).toBe(false);
    expect(fireEvent.wheel(scroller(), { deltaY: 120, ctrlKey: true })).toBe(true);
    point("pointerUp", scroller(), 250, 400);
    act(() => flights()[0]?.finish());
    expect(fireEvent.wheel(scroller(), { deltaY: 120 })).toBe(true);
    // A finger only resting on the body leaves the wheel to scroll.
    point("pointerDown", scroller(), 300, 400);
    expect(fireEvent.wheel(scroller(), { deltaY: 120 })).toBe(true);
    point("pointerUp", scroller(), 300, 400);
  });

  it("すべっている途中に本文の幅だけが変わっても、すぐに着地させる", async () => {
    const resized: ResizeObserverCallback[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          resized.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    let width = 375;
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => width });
    flick(-100, 80);
    width = 345;
    act(() => {
      for (const callback of resized) callback([], {} as ResizeObserver);
    });
    expect(heading()).toBe("11月21日（土）");
    expect(flights()).toHaveLength(0);
  });

  it("掴み直して大きく引いても、帯は隣の期間より外へは出さない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    flights()[0].currentTime = FRAME_MS * 3;
    point("pointerDown", scroller(), 50, 400);
    point("pointerMove", scroller(), 450, 400);
    expect(paneTransforms()).toEqual(["translateX(375px)", "translateX(375px)"]);
    point("pointerUp", scroller(), 450, 400);
    expect(Math.max(...flights()[0].keyframes.map(xOf))).toBeLessThanOrEqual(375);
  });

  it("向きが決まる前に離した速いフリックでも、スクロールした一覧の隣の日は上から見せてすべる", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
    scroller().scrollTop = 300;
    point("pointerDown", scroller(), 300, 400);
    vi.setSystemTime(Date.now() + 40);
    point("pointerUp", scroller(), 250, 400);
    const contents = [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(-375);
    expect(contents.map((content) => content.style.transform)).toEqual(["translateY(300px)", "", "translateY(300px)"]);
    act(() => flights()[0].finish());
    const now = [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(now.map((content) => content.style.transform)).toEqual(["", "", ""]);
    // The next day, drawn from its top, lands at the top.
    expect(scroller().scrollTop).toBe(0);
  });

  it("隣のまま残る日は、変更の後に期間を移っても読み直さない", async () => {
    const user = userEvent.setup();
    const { client } = renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    await waitFor(() => expect(reservationReads("2026-11-21")).toBe(1));
    await act(() => client.invalidateQueries({ queryKey: ["reservations"] }));
    await user.click(screen.getByRole("button", { name: "11月20日（金）" }));
    const calendar = await screen.findByRole("group", { name: "日付選択カレンダー" });
    await user.click(within(calendar).getByRole("button", { name: "2026年11月22日 (日)" }));
    expect(heading()).toBe("11月22日（日）");
    await waitFor(() => expect(reservationReads("2026-11-22")).toBe(2));
    expect(reservationReads("2026-11-21")).toBe(1);
  });

  it("戻る向きと逆に速く折り返して離しても、すべりは隣の期間より外へ出ない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    point("pointerDown", scroller(), 220, 400);
    vi.setSystemTime(Date.now() + 50);
    point("pointerMove", scroller(), 115, 400);
    vi.setSystemTime(Date.now() + 8);
    point("pointerMove", scroller(), 215, 400);
    point("pointerUp", scroller(), 215, 400);
    const [glide] = flights();
    expect(xOf(glide.keyframes.at(-1))).toBe(0);
    expect(Math.max(...glide.keyframes.map(xOf))).toBeLessThanOrEqual(375);
  });

  it("行き先の期間が見える前に掴んだすべりは、その期間に切り替えずに掴む", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    // Caught at once: the next day is in view, so it is shown; the old day sits to the left.
    point("pointerDown", scroller(), 300, 400);
    expect(heading()).toBe("11月21日（土）");
    vi.setSystemTime(Date.now() + 10);
    point("pointerMove", scroller(), 277, 400);
    vi.setSystemTime(Date.now() + 10);
    point("pointerMove", scroller(), 254, 400);
    point("pointerUp", scroller(), 254, 400);
    // Flicked on toward the day after: caught again before that day comes into view.
    const [glide] = flights();
    expect(xOf(glide.keyframes.at(-1))).toBe(-375);
    const held = xOf(glide.keyframes[0]);
    expect(held).toBeGreaterThan(0);
    point("pointerDown", scroller(), 300, 400);
    expect(heading()).toBe("11月21日（土）");
    expect(paneOffsets()).toEqual([expect.closeTo(held, 2), expect.closeTo(held, 2)]);
  });

  it("スクロールした一覧で離したときに初めて横と決まり、戻るときも、隣の日は上から見せる", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
    scroller().scrollTop = 300;
    point("pointerDown", scroller(), 300, 400);
    point("pointerUp", scroller(), 280, 400);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    const contents = [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(contents.map((content) => content.style.transform)).toEqual(["translateY(300px)", "", "translateY(300px)"]);
    act(() => flights()[0].finish());
    expect(contents.map((content) => content.style.transform)).toEqual(["", "", ""]);
  });

  it("すべりを掴んだ押下は、その間に画面の大きさが変わって操作が終わっても、離したあと何も押さない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    swipe(scroller(), -40);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    const slot = within(shownBody()).getAllByRole("button", { name: /に予約を追加$/ })[0];
    point("pointerDown", slot, 300, 400);
    fireEvent(window, new Event("resize"));
    point("pointerUp", slot, 300, 400);
    fireEvent.click(slot, { detail: 1 });
    expect(captured.create).toBeNull();
  });

  it("すべっている途中でウィンドウを離れるか画面が隠れたら、すぐに着地させる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    const leaves: Array<[string, () => void]> = [
      ["blur", () => fireEvent(window, new Event("blur"))],
      [
        "hidden",
        () => {
          vi.spyOn(document, "hidden", "get").mockReturnValue(true);
          fireEvent(document, new Event("visibilitychange"));
        },
      ],
    ];
    for (const [index, [name, leave]] of leaves.entries()) {
      flick(-100, 80);
      leave();
      vi.restoreAllMocks();
      expect(flights(), name).toHaveLength(0);
      expect(paneTransforms(), name).toEqual(["", ""]);
      expect(heading(), name).toBe(index === 0 ? "11月21日（土）" : "11月22日（日）");
    }
  });

  it("すべっている途中に前後のボタンや今日で期間が変わると、そのすべりの分は動かさない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    // Enter on 次の日 clicks it with no pointer.
    fireEvent.click(screen.getByRole("button", { name: "次の日" }));
    expect(heading()).toBe("11月21日（土）");
    expect(flights()).toHaveLength(0);
    expect(paneTransforms()).toEqual(["", ""]);
    flick(100, 80);
    fireEvent.click(screen.getByRole("button", { name: "今日" }));
    expect(heading()).toBe("11月20日（金）");
    // A dropped glide that still reports its end changes nothing.
    act(() => {
      for (const each of glides) each.onfinish?.();
    });
    expect(heading()).toBe("11月20日（金）");
  });

  it("ヘッダーの払いも隣の期間を見せ、すべっている途中のボタンのタップはボタンの動きにする", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    await eventButton(/^駅前 次郎、/);
    wide();
    Object.defineProperties(storeColumnsViewport(), { clientWidth: { value: 280 }, scrollWidth: { value: 360 } });
    const band = screen.getByRole("group", { name: "日付の移動" });
    point("pointerDown", band, 300, 50);
    point("pointerMove", band, 200, 50);
    expect(paneTransforms()).toEqual(["translateX(-100px)", "translateX(-100px)"]);
    point("pointerUp", band, 200, 50);
    expect(flights()).toHaveLength(2);
    expect(heading()).toBe("11月20日（金）");

    const prev = within(band).getByRole("button", { name: "前の日" });
    point("pointerDown", prev, 200, 50);
    point("pointerUp", prev, 200, 50);
    fireEvent.click(prev, { detail: 1 });
    expect(heading()).toBe("11月19日（木）");
    expect(flights()).toHaveLength(0);
  });

  it("すべっている途中で画面を離れると、すべりを止める", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    expect(flights()).toHaveLength(2);
    unmount();
    expect(flights()).toHaveLength(0);
  });

  it("動きを減らす設定では、すべらせずにすぐ切り替える", async () => {
    reduceMotion = true;
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wide();
    flick(-100, 80);
    expect(heading()).toBe("11月21日（土）");
    expect(glides.filter((glide) => glide.options.fill === "forwards")).toHaveLength(0);
  });

  it("一覧を下へスクロールしていても、隣の日は上から見せ、離すと戻す", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    scroller().scrollTop = 300;
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 260, 400);
    // The content moves inside its clipped pane, so the scroll height stays.
    const contents = [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(contents.map((content) => content.style.transform)).toEqual(["translateY(300px)", "", "translateY(300px)"]);
    expect(contents.map((content) => content.parentElement?.style.transform)).toEqual(["", "", ""]);
    point("pointerUp", scroller(), 260, 400);
    act(() => flights()[0]?.finish());
    expect(contents.map((content) => content.style.transform)).toEqual(["", "", ""]);
    // Brought back to where it started and taken over by the browser: still put back.
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 260, 400);
    point("pointerMove", scroller(), 300, 400);
    fireEvent.pointerCancel(scroller(), { pointerId: 1 });
    expect(contents.map((content) => content.style.transform)).toEqual(["", "", ""]);
  });

  it("スクロールした一覧で戻り途中の帯を掴んでも、隣の日は上から見せたままにする", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
    scroller().scrollTop = 300;
    swipe(scroller(), -40);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(0);
    point("pointerDown", scroller(), 300, 400);
    expect(heading()).toBe("11/20（金）");
    const contents = [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(contents.map((content) => content.style.transform)).toEqual(["translateY(300px)", "", "translateY(300px)"]);
    point("pointerUp", scroller(), 300, 400);
    act(() => flights()[0].finish());
    expect(contents.map((content) => content.style.transform)).toEqual(["", "", ""]);
  });

  it("スクロールした一覧ですべりを掴むと、まだ見えている元の日はそのスクロールのまま描き、戻して着いたらそのスクロールに戻す", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
    scroller().scrollTop = 300;
    flick(-100, 80);
    flights()[0].currentTime = FRAME_MS * 3;
    point("pointerDown", scroller(), 100, 400);
    // The next day is shown from its top; the day leaving is drawn where it was.
    expect(heading()).toBe("11/21（土）");
    expect(scroller().scrollTop).toBe(0);
    const contents = () => [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(contents().map((content) => content.style.transform)).toEqual(["translateY(-300px)", "", ""]);
    // Dragged back and let go: the day it lands on is at the scroll it was drawn at.
    point("pointerMove", scroller(), 300, 400);
    point("pointerUp", scroller(), 300, 400);
    expect(xOf(flights()[0].keyframes.at(-1))).toBe(375);
    act(() => flights()[0].finish());
    expect(heading()).toBe("11/20（金）");
    expect(scroller().scrollTop).toBe(300);
    expect(contents().map((content) => content.style.transform)).toEqual(["", "", ""]);
  });

  it("隣として先に読んだ日も、表示に入ったら 1 回読み直す（変更の前に読んだ古い中身を見せたままにしない）", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(reservationReads("2026-11-21")).toBe(1));
    swipe(scroller(), -80);
    act(() => flights()[0]?.finish());
    expect(heading()).toBe("11/21（土）");
    await waitFor(() => expect(reservationReads("2026-11-21")).toBe(2));
  });

  it("スクロールした一覧で、進むすべりと戻るすべりを続けて掴んでから離すと、元の日はそのスクロールで止まる", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
    scroller().scrollTop = 300;
    flick(-100, 80);
    flights()[0].currentTime = FRAME_MS * 3;
    point("pointerDown", scroller(), 100, 400);
    expect(heading()).toBe("11/21（土）");
    point("pointerMove", scroller(), 300, 400);
    point("pointerUp", scroller(), 300, 400);
    // Gliding back to the day before: caught again once it is in view, then let go.
    flights()[0].currentTime = FRAME_MS * 3;
    point("pointerDown", scroller(), 300, 400);
    expect(heading()).toBe("11/20（金）");
    point("pointerUp", scroller(), 300, 400);
    act(() => flights()[0]?.finish());
    expect(scroller().scrollTop).toBe(300);
    const contents = [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(contents.map((content) => content.style.transform)).toEqual(["", "", ""]);
  });

  it("スクロールした一覧ですべりを掴んで縦に動かし、戻るすべりの途中で取り消されても、元の日は着地までそのスクロールで描く", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
    scroller().scrollTop = 300;
    flick(-100, 80);
    flights()[0].currentTime = FRAME_MS * 3;
    point("pointerDown", scroller(), 100, 400);
    point("pointerMove", scroller(), 100, 440);
    fireEvent.pointerCancel(scroller(), { pointerId: 1 });
    const contents = () => [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(contents()[0].style.transform).toBe("translateY(-300px)");
    act(() => flights()[0].finish());
    expect(contents().map((content) => content.style.transform)).toEqual(["", "", ""]);
    expect(scroller().scrollTop).toBe(0);
  });

  it("隣の日は先読みでミニモを照会せず、表示したときにだけ氏名とメニューを読む", async () => {
    narrow = true;
    const date = "2026-11-21";
    const row = block("auto", { source: "minimo", startAt: jst(date, "15:00"), endAt: jst(date, "16:00") });
    blocksByDay[date] = [row];
    const labels = blocksUrl(date) + "&minimoLabels=1";
    const reads = () => mocks.api.get.mock.calls.filter(([url]) => url === labels).length;
    mocks.api.get.mockImplementation((url: string) => url === labels
      ? Promise.resolve({ ok: true, externalBlocks: [{ ...row, minimoLabel: { name: "試験 五郎", menu: "眉ケア" } }] })
      : respond(url));
    const { client } = renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(client.getQueryData(["external-blocks", date])).toBeDefined());
    expect(reads()).toBe(0);
    swipe(scroller(), -80);
    act(() => flights()[0].finish());
    await waitFor(() => expect(shownBody().textContent).toContain("試験 五郎"));
    expect(shownBody().textContent).toContain("眉ケア");
    expect(reads()).toBe(1);
  });

  it("先読みの応答が変更の後に届いても、表示に入った日は予約もブロックも新しく読み、変更を見せる", async () => {
    narrow = true;
    // The next day's reads ahead are sent before the change and answer after it.
    const held = new Set(["/api/admin/reservations?range=date&date=2026-11-21", blocksUrl("2026-11-21")]);
    const answers: Array<() => void> = [];
    mocks.api.get.mockImplementation((url: string) => {
      if (!held.delete(url)) return respond(url);
      const old = respond(url);
      return new Promise((resolve) => answers.push(() => resolve(old)));
    });
    const { client } = renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(answers).toHaveLength(2));
    reservationsByDay["2026-11-21"] = [reservation("res-m", "2026-11-21", "10:00", "11:00", { customerDisplayName: "移動 四郎" })];
    blocksByDay["2026-11-21"] = [block("blk-m", { startAt: jst("2026-11-21", "15:00"), endAt: jst("2026-11-21", "16:00") })];
    await act(() => client.invalidateQueries({ queryKey: ["reservations"] }));
    swipe(scroller(), -80);
    act(() => flights()[0]?.finish());
    expect(heading()).toBe("11/21（土）");
    await waitFor(() => expect([reservationReads("2026-11-21"), blockReads("2026-11-21")]).toEqual([2, 2]));
    expect(await within(shownBody()).findByText(/移動 四郎/)).toBeTruthy();
    const blocksShown = () => client.getQueryData<{ externalBlocks: { id: string }[] }>(["external-blocks", "2026-11-21"])?.externalBlocks.map((row) => row.id);
    await waitFor(() => expect(blocksShown()).toEqual(["blk-m"]));
    // The old answers arrive last and change nothing.
    await act(async () => {
      for (const answer of answers) answer();
    });
    expect(within(shownBody()).getByText(/移動 四郎/)).toBeTruthy();
    expect(blocksShown()).toEqual(["blk-m"]);
  });

  it("本番と同じ再試行 1 回では、隣のままの日の先読みは失敗しても 1 回だけ読み直し、表示に入ったら表示として読んで失敗を知らせる", async () => {
    narrow = true;
    failingDays.add("2026-11-21");
    renderPage({ client: retryOnce() });
    await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(reservationReads("2026-11-21")).toBe(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(reservationReads("2026-11-21")).toBe(2);
    swipe(scroller(), -80);
    act(() => flights()[0]?.finish());
    expect(heading()).toBe("11/21（土）");
    expect(await screen.findByText(/11月21日（土）の予約の読み込みに失敗しました/)).toBeTruthy();
    expect(reservationReads("2026-11-21")).toBe(4);
  });

  it("本番と同じ再試行 1 回で、先読みが届く前に移った日は、表示の読み込みが 1 回失敗しても再試行で中身を見せる", async () => {
    narrow = true;
    reservationsByDay["2026-11-21"] = [reservation("res-n", "2026-11-21", "10:00", "11:00", { customerDisplayName: "土曜 五郎" })];
    let answerAhead: (() => void) | null = null;
    let shownFails = 1;
    mocks.api.get.mockImplementation((url: string) => {
      if (url !== "/api/admin/reservations?range=date&date=2026-11-21") return respond(url);
      if (!answerAhead) {
        const ahead = respond(url);
        return new Promise((resolve) => {
          answerAhead = () => resolve(ahead);
        });
      }
      if (shownFails-- > 0) return Promise.reject(new Error("network"));
      return respond(url);
    });
    renderPage({ client: retryOnce() });
    await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(reservationReads("2026-11-21")).toBe(1));
    swipe(scroller(), -80);
    act(() => flights()[0]?.finish());
    expect(heading()).toBe("11/21（土）");
    expect(await within(shownBody()).findByText(/土曜 五郎/)).toBeTruthy();
    expect(reservationReads("2026-11-21")).toBe(3);
    await act(async () => answerAhead?.());
  });

  it("スクロールした一覧ですべりを掴んで離し、着く前に前の日を押すと、その日はページの決めた先頭から開く", async () => {
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    Object.defineProperty(scroller(), "clientWidth", { configurable: true, get: () => 375 });
    scroller().scrollTop = 300;
    flick(-100, 80);
    flights()[0].currentTime = FRAME_MS * 3;
    point("pointerDown", scroller(), 100, 400);
    expect(heading()).toBe("11/21（土）");
    point("pointerUp", scroller(), 100, 400);
    expect(flights()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "前の日" }));
    expect(heading()).toBe("11/20（金）");
    expect(scroller().scrollTop).toBe(0);
    const contents = [...document.querySelectorAll<HTMLElement>("[data-swipe-from-top] > [data-period-side] > *")];
    expect(contents.map((content) => content.style.transform)).toEqual(["", "", ""]);
  });

  it("前後の日は先に 1 回だけ読み、繰り返し取りに行かない（INT-11-06）", async () => {
    narrow = true;
    const { client } = renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(reservationReads("2026-11-21")).toBe(1));
    expect(["2026-11-19", "2026-11-20"].map(reservationReads)).toEqual([1, 1]);
    const options = (key: unknown[]) => client.getQueryCache().find({ queryKey: key })?.observers[0]?.options;
    // Watched only: nothing of theirs polls, refetches on focus or on an invalidation.
    for (const key of [["reservations", "2026-11-21"], ["external-blocks", "2026-11-19"]]) {
      expect(options(key)?.enabled, key.join()).toBe(false);
    }
    // The shown day keeps its own polling.
    expect(options(["reservations", "2026-11-20"])?.refetchInterval).toBe(30_000);
    await act(() => client.invalidateQueries({ queryKey: ["reservations"] }));
    await waitFor(() => expect(reservationReads("2026-11-20")).toBe(2));
    expect(["2026-11-19", "2026-11-21"].map(reservationReads)).toEqual([1, 1]);
    // A step reads the one new neighbour; the day it shows was invalidated, so it is read again.
    swipe(scroller(), -80);
    act(() => flights()[0]?.finish());
    await waitFor(() => expect(reservationReads("2026-11-22")).toBe(1));
    await waitFor(() => expect(reservationReads("2026-11-21")).toBe(2));
    expect(["2026-11-19", "2026-11-20"].map(reservationReads)).toEqual([1, 2]);
  });

  it("週表示では今の週と前後の週を 1 日 1 回ずつ読み、1 週送ると、新しく隣になった週を先に読み、表示に入った週を 1 回読み直す", async () => {
    renderPage();
    await screen.findByRole("button", { name: "11月16日（月）の日表示を開く" });
    const days = (from: string, count: number) => Array.from({ length: count }, (_, index) => formatJstDate(addDays(new Date(`${from}T00:00:00+09:00`), index)));
    await waitFor(() => expect(days("2026-11-09", 21).map(reservationReads)).toEqual(Array(21).fill(1)));
    swipe(scroller(), -80);
    act(() => flights()[0]?.finish());
    // The new neighbour week is read ahead; the week now shown is read again once.
    await waitFor(() => expect(days("2026-11-30", 7).map(reservationReads)).toEqual(Array(7).fill(1)));
    await waitFor(() => expect(days("2026-11-23", 7).map(reservationReads)).toEqual(Array(7).fill(2)));
    expect(days("2026-11-09", 14).map(reservationReads)).toEqual(Array(14).fill(1));
  });

  it("前後の日の読み込みに失敗しても、今の日の注意には出さず、その日へ移ると出す（INT-11-06）", async () => {
    narrow = true;
    failingDays.add("2026-11-21");
    const { client } = renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(client.getQueryState(["reservations", "2026-11-21"])?.status).toBe("error"));
    const notices = () => document.querySelector("[data-calendar-notices]")?.textContent ?? "";
    expect(notices()).not.toContain("11/21");
    expect(notices()).not.toContain("11月21日");
    swipe(scroller(), -80);
    act(() => flights()[0]?.finish());
    await waitFor(() => expect(notices()).toContain("11月21日"));
  });
});

const wheel = (dx: number, dy = 0, init: { deltaMode?: number; ctrlKey?: boolean; cancelable?: boolean } = {}) =>
  fireEvent.wheel(scroller(), { deltaX: dx, deltaY: dy, deltaMode: init.deltaMode ?? 0, ctrlKey: init.ctrlKey ?? false, cancelable: init.cancelable ?? true });
const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));
// A Mac trackpad flick as the browser reports it, one event per 16ms frame: the
// finger speeds up, then the lifted finger's momentum fades by a tenth a frame
// (about 0.6s). [ms after the first flick, deltaX, deltaY].
type WheelSample = [number, number, number];
const trackpadFlick = (at: number, sign = 1, axis: "x" | "y" = "x"): WheelSample[] => {
  const amounts = [4, 12, 24, 36, 30];
  for (let amount = 28; amount >= 0.5; amount *= 0.9) amounts.push(amount);
  return amounts.map((amount, i) => [at + i * 16, axis === "x" ? sign * amount : 0, axis === "y" ? sign * amount : 0]);
};
// Sends flicks one after another, each with its own timestamps (the Date is faked)
// and no real time between them, as quick input gives no 250ms gap. Touching the
// trackpad again stops the last flick's momentum. As Chrome and Safari do, input
// after a flick's uncanceled first one comes uncancelable.
// Returns, per flick, whether each input was left to the browser (not prevented).
const replay = (...each: WheelSample[][]) =>
  each.map((samples, i) => {
    let cancelable = true;
    return samples
      .filter(([at]) => i === each.length - 1 || at < each[i + 1][0][0])
      .map(([at, dx, dy], n) => {
        vi.setSystemTime(NOW.getTime() + at);
        const left = wheel(dx, dy, { cancelable });
        if (n === 0) cancelable = !left;
        return left;
      });
  });

describe("ScheduleV2Page の横スクロール（T006）", () => {
  it("入力欄から始まった横 wheel は、本文に移っても入力が途切れるまで日付を送らない", async () => {
    storeState.stores = STORES.slice(0, 1);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const field = scroller().appendChild(document.createElement("input"));
    try {
      expect(fireEvent.wheel(field, { deltaX: 100 })).toBe(true);
      expect(wheel(100)).toBe(true);
      expect(heading()).toBe("11月20日（金）");
      await quiet();
      expect(wheel(100)).toBe(false);
      expect(heading()).toBe("11月21日（土）");
    } finally {
      field.remove();
    }
  });

  it("横の wheel は 80px たまると 1 日動き、入力が途切れるまで次へは進まない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wheel(50);
    expect(heading()).toBe("11月20日（金）");
    wheel(40);
    expect(heading()).toBe("11月21日（土）");
    wheel(200);
    wheel(200);
    expect(heading()).toBe("11月21日（土）");
    await quiet();
    wheel(-100);
    expect(heading()).toBe("11月20日（金）");
  });

  it("トラックパッドのフリックは、前のフリックの慣性が続いている間に始めても、1回ごとに 1 日動く", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    replay(trackpadFlick(0), trackpadFlick(400), trackpadFlick(800).filter(([at]) => at < 1200));
    expect(heading()).toBe("11月23日（月）");
    // A flick back during the last one's momentum goes back one day.
    replay(trackpadFlick(1200, -1));
    expect(heading()).toBe("11月22日（日）");
  });

  it("慣性の中で始めたフリックは、新しい操作と分かる前の速い入力も、その操作の量に数える", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // The 20px input still goes to the last flick, which has moved its day; 30px starts the new gesture.
    replay(trackpadFlick(0), [[400, 4, 0], [416, 20, 0], [432, 30, 0], [448, 30, 0]]);
    expect(heading()).toBe("11月22日（日）");
  });

  it("縦のスクロールの慣性の中で始めた横のフリックも、新しい操作と分かる前にブラウザから預かった速い入力を、その操作の量に数える（INT-05-07）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // The 20px input is kept from the browser's vertical gesture; 30px starts the new one, and 20 + 30 + 30 reaches 80px.
    replay(trackpadFlick(0, 1, "y"), [[400, 4, 0], [416, 20, 0], [432, 30, 0], [448, 30, 0]]);
    expect(heading()).toBe("11月21日（土）");
  });

  it("縦のスクロールの慣性の中でブラウザから預かった斜めの入力も、縦の分は時間帯を動かす（INT-05-07）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    scroller().scrollTop = 100;
    // Held back from the browser, which would cancel its vertical 6px too: 6px is scrolled by hand.
    const [, held] = replay(trackpadFlick(0, 1, "y").filter(([at]) => at < 400), [[400, 4, 0], [416, 18, 6]]);
    expect(held).toEqual([false, false]);
    expect(scroller().scrollTop).toBe(106);
    expect(heading()).toBe("11月20日（金）");
  });

  it("横のフリックの慣性の中で始めた縦のフリックは、新しい操作と分かる前の入力の縦の分も時間帯を動かす（INT-05-01）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    scroller().scrollTop = 100;
    // The first inputs still go to the sideways gesture, which cancels them: 4 + 20px is scrolled by hand; 30px starts the new gesture.
    replay(trackpadFlick(0), [[400, 0, 4], [416, 0, 20], [432, 0, 30], [448, 0, 30]]);
    expect(scroller().scrollTop).toBe(124);
    expect(heading()).toBe("11月21日（土）");
  });

  it("日付を送った入力の後の 250ms の無入力の判定は、その描画が終わってから数え始める", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // A render slower than the gap must not let the timer expire before the momentum behind it.
    const armed: string[] = [];
    const set = window.setTimeout.bind(window);
    const spy = vi.spyOn(window, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 250) armed.push(heading());
      return set(fn, ms, ...args);
    }) as typeof window.setTimeout);
    try {
      replay([[0, 100, 0]]);
    } finally {
      spy.mockRestore();
    }
    expect(heading()).toBe("11月21日（土）");
    expect(armed.at(-1)).toBe("11月21日（土）");
  });

  it("前の操作の日付を動かした入力は、すぐ後に新しい操作になっても数え直さない（INT-05-03）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // A gentle flick stops at 73.5px; the next one's first input brings it to 80px.
    const gentle: WheelSample[] = [16, 14, 11, 9, 7, 5, 4, 3, 2, 1.5, 1].map((dx, i) => [i * 16, dx, 0]);
    const next: WheelSample[] = [8, 25, 25, 20, 5].map((dx, i) => [176 + i * 16, dx, 0]);
    replay(gentle, next);
    expect(heading()).toBe("11月21日（土）");
  });

  it("前の操作の日付を動かした入力の次に新しい操作と分かったら、その操作は動かし済みとして 1 回のフリックで 2 日動かさない（INT-05-03）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const gentle: WheelSample[] = [16, 14, 11, 9, 7, 5, 4, 3, 2, 1.5, 1].map((dx, i) => [i * 16, dx, 0]);
    // The first input (8) completes the gentle flick's 80px; the push after it must not move again.
    const next: WheelSample[] = [8, 25, 25, 30, 5].map((dx, i) => [176 + i * 16, dx, 0]);
    replay(gentle, next);
    expect(heading()).toBe("11月21日（土）");
  });

  it("新しい操作の最初の速い入力が前の操作の日付を動かし、遅い入力を挟んで押しと分かっても、その操作は動かし済みとして 1 回のフリックで 2 日動かさない（INT-05-03）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // 3px completes the gentle flick's 80px; 4px is rising but under 0.3px/ms, so the push comes on 25px.
    const gentle: WheelSample[] = [16, 14, 12, 10, 8, 6, 4, 3, 2, 1, 1].map((dx, i) => [i * 16, dx, 0]);
    const next: WheelSample[] = [3, 4, 25, 25, 30].map((dx, i) => [176 + i * 16, dx, 0]);
    replay(gentle, next);
    expect(heading()).toBe("11月21日（土）");
  });

  it("前の操作の慣性の入力が日付を動かしたあとに新しい操作が始まったら、その操作は 1 日動かす（INT-05-03）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // The 1px momentum input at 208ms moves the gentle flick's day; the flick after it is a new one.
    const gentle: WheelSample[] = [16, 14, 12, 10, 8, 6, 4, 3, 2, 1, 1, 1, 1, 1].map((dx, i) => [i * 16, dx, 0]);
    const next: WheelSample[] = [4, 25, 25, 30].map((dx, i) => [224 + i * 16, dx, 0]);
    replay(gentle, next);
    expect(heading()).toBe("11月22日（日）");
  });

  it("押しが 3 つ目以降の速い入力で分かっても、それまでの速い入力の量を新しい操作に数える（INT-05-03）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // 3 + 3 are fast inputs before the push (25px); with 25 + 25 + 24 they reach 80px.
    const gentle: WheelSample[] = [16, 14, 11, 9, 7, 5, 4, 3, 2, 1.5, 1].map((dx, i) => [i * 16, dx, 0]);
    const next: WheelSample[] = [3, 3, 25, 25, 24].map((dx, i) => [176 + i * 16, dx, 0]);
    replay(gentle, next);
    expect(heading()).toBe("11月21日（土）");
  });

  it("指で帯を動かしている間に受け付けなかった入力は、新しい操作の量に数えない（INT-04-06）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    replay(trackpadFlick(0).filter(([at]) => at < 400));
    expect(heading()).toBe("11月21日（土）");
    // The next flick's first inputs come while a finger holds the strip.
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 280, 400);
    replay([[400, 4, 0], [416, 20, 0]]);
    point("pointerUp", scroller(), 280, 400);
    replay([[432, 30, 0], [448, 30, 0]]);
    expect(heading()).toBe("11月21日（土）");
  });

  it("縦のスクロールの慣性の中でも、指で帯を動かしている間に来た横の入力は、新しい操作の量に数えない（INT-04-06）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    replay(trackpadFlick(0, 1, "y").filter(([at]) => at < 400));
    // The sideways flick's first inputs come while a finger holds the strip: only 30 + 30 counts.
    point("pointerDown", scroller(), 300, 400);
    point("pointerMove", scroller(), 280, 400);
    replay([[400, 4, 0], [416, 20, 0]]);
    point("pointerUp", scroller(), 280, 400);
    replay([[432, 30, 0], [448, 30, 0]]);
    expect(heading()).toBe("11月20日（金）");
  });

  it("1回のフリックは、慣性が長く続いても、遅れてまとめて届いても 1 日しか動かさない（INT-05-03）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const samples = trackpadFlick(0);
    // The page was busy for three frames after the step: their amounts arrive as one event.
    const merged: WheelSample[] = [...samples.slice(0, 6), [samples[8][0], samples[6][1] + samples[7][1] + samples[8][1], 0], ...samples.slice(9)];
    replay(merged);
    expect(heading()).toBe("11月21日（土）");
    await quiet();
    replay(trackpadFlick(5000));
    expect(heading()).toBe("11月22日（日）");
  });

  it("縦のスクロールの慣性が続いている間に始めた横のフリックで 1 日動き、縦の慣性はブラウザに任せる（INT-05-07）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    // The vertical flick's first input is left to the browser, so the rest of it comes uncancelable.
    const [vertical] = replay(trackpadFlick(0, 1, "y"), trackpadFlick(400));
    expect(vertical.every(Boolean)).toBe(true);
    expect(heading()).toBe("11月21日（土）");
  });

  it("縦のスクロールの慣性の中で始めた次の縦のフリックは、ブラウザに渡す（INT-05-01）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const [, second] = replay(trackpadFlick(0, 1, "y"), trackpadFlick(400, 1, "y"));
    expect(second.every(Boolean)).toBe(true);
    expect(heading()).toBe("11月20日（金）");
  });

  it("店舗の列があふれた日は、慣性の中で始めた横のフリックも列の横スクロールとしてブラウザに渡す（INT-03-06）", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    await eventButton(/^駅前 次郎、/);
    Object.defineProperties(storeColumnsViewport(), { clientWidth: { value: 280 }, scrollWidth: { value: 360 } });
    const [first, second] = replay(trackpadFlick(0), trackpadFlick(400));
    expect([...first, ...second].every(Boolean)).toBe(true);
    expect(heading()).toBe("11月20日（金）");
  });

  it("逆向きの入力は打ち消し合い、行の単位の入力は px に直して数える", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wheel(60);
    wheel(-30);
    wheel(40);
    expect(heading()).toBe("11月20日（金）");
    wheel(10);
    expect(heading()).toBe("11月21日（土）");
    await quiet();
    wheel(6, 0, { deltaMode: 1 });
    expect(heading()).toBe("11月22日（日）");
  });

  it("縦で始まった操作は途中で横に変わっても動かさず、横の操作は逆向きの量も足す", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    wheel(0, 100);
    wheel(45, 5);
    wheel(45, 5);
    expect(heading()).toBe("11月20日（金）");
    await quiet();
    wheel(70, 0);
    wheel(-60, 70);
    wheel(20, 0);
    expect(heading()).toBe("11月20日（金）");
    wheel(50, 0);
    expect(heading()).toBe("11月21日（土）");
  });

  it("縦が主の入力・拡大の入力・取り消せない入力では動かさず、縦と拡大はブラウザに任せる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    expect(wheel(100, 120)).toBe(true);
    // Each starts a gesture of its own, so no axis fixed before it hides its guard.
    await quiet();
    expect(wheel(120, 0, { ctrlKey: true })).toBe(true);
    expect(heading()).toBe("11月20日（金）");
    await quiet();
    wheel(120, 0, { cancelable: false });
    expect(heading()).toBe("11月20日（金）");
  });

  it("ウィンドウを離れる・画面が隠れると、wheel の操作の残りを捨て、間を空けた次の操作から受け付ける（INT-10-05）", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const leaves: Array<[string, () => void]> = [
      ["blur", () => fireEvent(window, new Event("blur"))],
      [
        "hidden",
        () => {
          vi.spyOn(document, "hidden", "get").mockReturnValue(true);
          fireEvent(document, new Event("visibilitychange"));
        },
      ],
    ];
    for (const [name, leave] of leaves) {
      wheel(50);
      leave();
      vi.restoreAllMocks();
      wheel(40);
      wheel(200);
      expect(heading(), name).toBe("11月20日（金）");
      await quiet();
    }
    wheel(100);
    expect(heading()).toBe("11月21日（土）");
  });

  it("日付を動かす横の入力は、ブラウザの戻る・進むに渡さない", async () => {
    renderPage();
    await screen.findByRole("button", { name: /^11月16日（月）の日表示を開く/ });
    expect(wheel(100)).toBe(false);
    expect(screen.getByRole("button", { name: /^11月23日（月）の日表示を開く/ })).toBeTruthy();
  });
});

describe("ScheduleV2Page の日付選択（T006）", () => {
  it("見出しを押すと月曜始まりの月のカレンダーが開き、選んだ日へ移って閉じる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const trigger = screen.getByRole("button", { name: "11月20日（金）" });
    await user.click(trigger);
    const calendar = await screen.findByRole("group", { name: "日付選択カレンダー" });
    expect(within(calendar).getAllByText(/^[月火水木金土日]$/).map((cell) => cell.textContent)).toEqual(["月", "火", "水", "木", "金", "土", "日"]);
    // 1 November 2026 is a Sunday, so a Monday-start grid begins on 26 October.
    expect(within(calendar).getAllByRole("button", { name: /^2026年\d+月\d+日/ })[0].getAttribute("aria-label")).toBe("2026年10月26日 (月)");
    await user.click(within(calendar).getByRole("button", { name: "2026年11月25日 (水)" }));
    expect(heading()).toBe("11月25日（水）");
    expect(screen.queryByRole("group", { name: "日付選択カレンダー" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "11月25日（水）" }));
  });
});

describe("ScheduleV2Page の日付選択（T006）の細部", () => {
  it("キーボードで開くと名前のあるダイアログになり、Escape で見出しに戻る。面はぼかしの無い不透明な面", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    const trigger = screen.getByRole("button", { name: "11月20日（金）" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "日付選択" });
    expect(dialog.classList.contains("surface")).toBe(true);
    expect(dialog.classList.contains("glass-mid")).toBe(false);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "日付選択" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("同じ週の日を選んだあとで日表示に切り替えると、営業開始の位置で開く", async () => {
    const user = userEvent.setup();
    renderPage();
    await eventButton(/^山田 花子、/);
    scroller().scrollTop = 700;
    await user.click(screen.getByRole("button", { name: "2026年11月" }));
    const calendar = await screen.findByRole("group", { name: "日付選択カレンダー" });
    await user.click(within(calendar).getByRole("button", { name: "2026年11月18日 (水)" }));
    await user.click(screen.getByRole("button", { name: "日" }));
    expect(heading()).toBe("11月18日（水）");
    // 10:00 opening less 30 minutes, at 48px an hour.
    expect(scroller().scrollTop).toBe(456);
  });

  it("表示中の期間が変わると、見出しが同じ年月のままでも期間を読み上げる", async () => {
    renderPage();
    await screen.findByRole("button", { name: /^11月16日（月）の日表示を開く/ });
    swipe(scroller(), -80);
    expect(heading()).toBe("2026年11月");
    // With the year: the same month and day in another year is another period.
    const spoken = screen.getByText("2026年11月23日 (月)から2026年11月29日 (日)");
    expect(spoken.getAttribute("aria-live")).toBe("polite");
  });
});

describe("ScheduleV2Page の表示の保存（T006）", () => {
  it("選んだ表示を端末に覚え、開き直すと同じ表示で開く", async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await user.click(await screen.findByRole("button", { name: "日" }));
    first.unmount();
    renderPage();
    expect((await screen.findByRole("button", { name: "日" })).getAttribute("aria-pressed")).toBe("true");
  });

  it("月表示も端末に覚え、狭い画面と全店舗でも月のまま（週のように日表示へ替えない）", async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await user.click(await screen.findByRole("button", { name: "月" }));
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
    first.unmount();
    storeState.selected = null;
    storeState.stores = STORES;
    narrow = true;
    renderPage();
    expect((await screen.findByRole("button", { name: "月" })).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "週" })).toBeNull();
    expect(heading()).toBe("2026年11月");
  });

  it("保存が使えない端末でも、既定の表示で開いて切り替えられる", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      const user = userEvent.setup();
      renderPage();
      expect((await screen.findByRole("button", { name: "週" })).getAttribute("aria-pressed")).toBe("true");
      await user.click(screen.getByRole("button", { name: "日" }));
      expect(screen.getByRole("button", { name: "日" }).getAttribute("aria-pressed")).toBe("true");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("全店舗や狭い画面で一時的に日表示にしても、保存した週は上書きしない", async () => {
    localStorage.setItem("admin-calendar-view", "week");
    storeState.selected = null;
    storeState.stores = STORES;
    const wide = renderPage();
    expect((await screen.findByRole("button", { name: "日" })).getAttribute("aria-pressed")).toBe("true");
    wide.unmount();
    storeState.selected = "s1";
    narrow = true;
    const phone = renderPage();
    expect((await screen.findByRole("button", { name: "日" })).getAttribute("aria-pressed")).toBe("true");
    phone.unmount();
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
    narrow = false;
    renderPage();
    expect((await screen.findByRole("button", { name: "週" })).getAttribute("aria-pressed")).toBe("true");
  });

  it("週の見出しから開いた日は、店舗を選び直すと保存した週に戻る（INT-02-03）", async () => {
    storeState.stores = STORES;
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "週" }));
    await user.click(screen.getByRole("button", { name: /^11月18日（水）の日表示を開く/ }));
    expect(screen.getByRole("button", { name: "日" }).getAttribute("aria-pressed")).toBe("true");
    const pick = (store: string | null) => {
      storeState.selected = store;
      act(() => refreshPage());
    };
    pick(null);
    expect(screen.getByRole("button", { name: "日" }).getAttribute("aria-pressed")).toBe("true");
    pick("s2");
    expect(screen.getByRole("button", { name: "週" }).getAttribute("aria-pressed")).toBe("true");
    pick("s1");
    expect(screen.getByRole("button", { name: "週" }).getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
  });

  it("月の日の枠から日を開いても、保存した月は変えない。店舗を選び直すと月に戻る", async () => {
    localStorage.setItem("admin-calendar-view", "month");
    storeState.stores = STORES;
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /^11月18日（水）、/ }));
    expect(heading()).toBe("11月18日（水）");
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
    storeState.selected = "s2";
    act(() => refreshPage());
    expect(screen.getByRole("button", { name: "月" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("週の見出しから日を開いても、保存した表示は変えない", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "週" }));
    await user.click(screen.getByRole("button", { name: /^11月18日（水）の日表示を開く/ }));
    expect(heading()).toBe("11月18日（水）");
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
    // Choosing the week again ends the day opened from it.
    await user.click(screen.getByRole("button", { name: "週" }));
    expect(screen.getByRole("button", { name: "週" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("ScheduleV2Page の文字キー（T006、INT-12-09〜20）", () => {
  const lettersOn = () => localStorage.setItem("admin-calendar-letter-keys", "on");
  // Through the named group, so the switch and its list stay under キーボードショートカット.
  const keysGroup = (shell: ReturnType<typeof fakeShell>) =>
    within(shell.sidebarSlots.end).getByRole("group", { name: "キーボードショートカット" });
  const lettersBox = (shell: ReturnType<typeof fakeShell>) =>
    within(keysGroup(shell)).getByRole("checkbox", { name: "文字キーで操作する" }) as HTMLInputElement;
  const pressed = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-pressed");
  // A key pressed with nothing focused reaches the page at <body>.
  const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.body, { key, ...init });
  const closeCreate = () => act(() => (captured.create?.onClose as () => void)());

  it("初めはオフで文字キーでは何もせず、サイドバーでオンにするとキーと働きを示し、開き直してもその選択を保つ（INT-12-09、INT-12-15）", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    const first = renderPage({ shell });
    await eventButton(/^山田 花子、/);
    expect(lettersBox(shell).checked).toBe(false);
    // Off, only Esc is listed: it works without the switch (spec.md).
    expect(within(keysGroup(shell)).getByText("Esc")).toBeTruthy();
    expect(within(keysGroup(shell)).queryByText("T")).toBeNull();
    press("d");
    expect(pressed("週")).toBe("true");

    await user.click(lettersBox(shell));
    expect(lettersBox(shell).checked).toBe(true);
    expect(localStorage.getItem("admin-calendar-letter-keys")).toBe("on");
    const listed = within(keysGroup(shell)).getAllByRole("term").map((term) => term.textContent);
    expect(listed).toEqual(["T", "D", "W", "M", "C", "/", "Esc"]);
    expect(within(keysGroup(shell)).getAllByRole("definition").map((line) => line.textContent)).toEqual([
      "今日", "日表示", "週表示", "月表示", "予約を追加", "予約を探す", "閉じる・取り消し・選択の解除（オフでも使えます）",
    ]);
    press("d");
    expect(pressed("日")).toBe("true");
    first.unmount();

    const again = fakeShell();
    renderPage({ shell: again });
    await eventButton(/^山田 花子、/);
    expect(lettersBox(again).checked).toBe(true);
    press("w");
    expect(pressed("週")).toBe("true");
    await user.click(lettersBox(again));
    expect(localStorage.getItem("admin-calendar-letter-keys")).toBe("off");
    press("d");
    expect(pressed("週")).toBe("true");
  });

  it("保存が使えない端末ではオフで開き、オンにするとその間は使える", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      const shell = fakeShell();
      const user = userEvent.setup();
      renderPage({ shell });
      await eventButton(/^山田 花子、/);
      expect(lettersBox(shell).checked).toBe(false);
      await user.click(lettersBox(shell));
      expect(lettersBox(shell).checked).toBe(true);
      press("d");
      expect(pressed("日")).toBe("true");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("D は選んだ日の日表示、T は表示を保って今日、W は週表示へ、それぞれのボタンと同じく移る。大文字でも同じ（INT-12-16〜18）", async () => {
    lettersOn();
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "次の週" }));
    press("D");
    expect(heading()).toBe("11月27日（金）");
    expect(pressed("日")).toBe("true");
    expect(localStorage.getItem("admin-calendar-view")).toBe("day");
    press("t");
    expect(heading()).toBe("11月20日（金）");
    expect(pressed("日")).toBe("true");
    press("W");
    expect(heading()).toBe("2026年11月");
    expect(pressed("週")).toBe("true");
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
    expect(screen.getByRole("button", { name: "11月20日（金）の日表示を開く" })).toBeTruthy();
    // M is the 月 button: the month that holds the shown day, saved on the device (T014).
    press("M");
    expect(pressed("月")).toBe("true");
    expect(heading()).toBe("2026年11月");
    expect(localStorage.getItem("admin-calendar-view")).toBe("month");
    // 今日 stays in the month.
    press("t");
    expect(pressed("月")).toBe("true");
  });

  it("全店舗では W でも、週のボタンと同じく日表示のまま店舗を選ぶよう案内する（INT-12-18、INT-02-03）", async () => {
    lettersOn();
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    await eventButton(/^駅前 次郎、/);
    press("w");
    expect(screen.getByText("週表示は店舗を1つ選ぶと使えます。上部の店舗の切り替えで選んでください。")).toBeTruthy();
    expect(shownBody().querySelectorAll("[data-calendar-column]")).toHaveLength(3);
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
  });

  it("狭い画面の W は 7 列に縮めず日表示で見せ、選んだ週は広い画面で戻る（INT-12-18、INT-02-01・03）", async () => {
    lettersOn();
    narrow = true;
    renderPage();
    await screen.findByRole("region", { name: "選択日の予約" });
    press("w");
    expect(pressed("日")).toBe("true");
    expect(screen.queryByRole("button", { name: "週" })).toBeNull();
    expect(shownBody().querySelectorAll("[data-calendar-column]")).toHaveLength(1);
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
    narrow = false;
    act(() => refreshPage());
    expect(pressed("週")).toBe("true");
    expect(shownBody().querySelectorAll("[data-calendar-column]")).toHaveLength(7);
  });

  it("C はフォーカスのある空き枠をその日時で、無ければ表示中の店舗と選んだ日で作成画面を開き、何も保存しない（INT-12-20）", async () => {
    lettersOn();
    mocks.api.post.mockClear();
    const user = userEvent.setup();
    renderPage();
    const slot = await screen.findByRole("button", { name: "11月18日（水） 13:00 本店に予約を追加" });
    slot.focus();
    await user.keyboard("c");
    expect(captured.create).toMatchObject({ defaultStoreId: "s1", defaultResourceId: "r1", defaultMinutes: 780 });
    expect(formatJstDate(captured.create?.defaultDate as Date)).toBe("2026-11-18");
    closeCreate();
    await waitFor(() => expect(document.activeElement).toBe(slot));

    act(() => slot.blur());
    await user.keyboard("c");
    expect(captured.create).toMatchObject({ defaultStoreId: "s1", defaultResourceId: null, defaultMinutes: null });
    expect(formatJstDate(captured.create?.defaultDate as Date)).toBe("2026-11-20");
    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  it("C は希望時刻を表示中の空き枠のフォーカスからだけ取る。マウスが枠の上にあるだけでは、時刻なしで開く（INT-12-20）", async () => {
    lettersOn();
    renderPage();
    const hovered = await screen.findByRole("button", { name: "11月18日（水） 13:00 本店に予約を追加" });
    // jsdom has no pointer position, so :hover is stood in for: a resting mouse must not pick the time.
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":hover" ? this === hovered : matches.call(this, selector);
    });
    try {
      press("c");
      expect(captured.create).toMatchObject({ defaultStoreId: "s1", defaultResourceId: null, defaultMinutes: null });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("チェックボックスは文字を受けないので、押した直後も文字キーが効く。文字を受ける入力欄は今までどおり止める（INT-12-10）", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await eventButton(/^山田 花子、/);
    await user.click(lettersBox(shell));
    expect(document.activeElement).toBe(lettersBox(shell));
    await user.keyboard("d");
    expect(pressed("日")).toBe("true");
    await user.keyboard("t");
    expect(heading()).toBe("11月20日（金）");
    const radio = document.createElement("input");
    radio.type = "radio";
    const text = document.createElement("input");
    document.body.append(radio, text);
    try {
      act(() => radio.focus());
      await user.keyboard("w");
      expect(pressed("週")).toBe("true");
      act(() => text.focus());
      await user.keyboard("d");
      expect(pressed("日")).toBe("false");
    } finally {
      radio.remove();
      text.remove();
    }
  });

  it("チェックボックスにフォーカスがあっても Esc は働き、文字を受ける入力欄では今までどおり何もしない（INT-12-11、INT-12-22）", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await user.click(await eventButton(/^山田 花子、/));
    act(() => captured.detail?.onClose());
    const selected = await eventButton(/^山田 花子、/);
    expect(selected.classList.contains("ring-cal-primary")).toBe(true);
    const text = document.createElement("input");
    document.body.append(text);
    try {
      act(() => text.focus());
      await user.keyboard("{Escape}");
      expect(selected.classList.contains("ring-cal-primary")).toBe(true);
    } finally {
      text.remove();
    }
    await user.click(lettersBox(shell));
    expect(document.activeElement).toBe(lettersBox(shell));
    // A click beside the calendar keeps the booking selected, so only Esc can clear it here.
    expect(selected.classList.contains("ring-cal-primary")).toBe(true);
    await user.keyboard("{Escape}");
    expect(selected.classList.contains("ring-cal-primary")).toBe(false);
  });

  it("押し続けた C で作成画面を重ねて開かず、閉じた後に届いた繰り返しでも開かない（INT-12-14）", async () => {
    lettersOn();
    renderPage();
    await eventButton(/^山田 花子、/);
    press("c");
    press("c", { repeat: true });
    expect(screen.getAllByRole("dialog", { name: "予約を追加" })).toHaveLength(1);
    closeCreate();
    captured.create = null;
    // The first press was taken by what is gone now, so its repeats open nothing.
    press("c", { repeat: true });
    expect(captured.create).toBeNull();
    expect(screen.queryByRole("dialog", { name: "予約を追加" })).toBeNull();
    press("c");
    expect(captured.create).not.toBeNull();
  });

  it("作成画面などが開いている間は、ほかの文字キーでも下の予定表を動かさない", async () => {
    lettersOn();
    renderPage();
    await eventButton(/^山田 花子、/);
    press("c");
    expect(captured.create).not.toBeNull();
    press("d");
    expect(heading()).toBe("2026年11月");
    closeCreate();
    press("d");
    expect(heading()).toBe("11月20日（金）");
  });

  it("入力欄・選択欄・contenteditable・フォームの中と、ダイアログの中では、文字キーで何もしない（INT-12-10）", async () => {
    lettersOn();
    renderPage();
    await eventButton(/^山田 花子、/);
    // Parts the page or a later change may hold, and a dialog of the shell's (the drawer, page move).
    const field = document.createElement("input");
    const choice = document.createElement("select");
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const form = document.createElement("form");
    const submit = document.createElement("button");
    form.append(submit);
    scroller().append(field, choice, editor, form);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const inDialog = document.createElement("button");
    dialog.append(inDialog);
    document.body.append(dialog);
    try {
      for (const target of [field, choice, editor, submit, inDialog]) {
        expect(fireEvent.keyDown(target, { key: "d" })).toBe(true);
        expect(heading()).toBe("2026年11月");
      }
      press("d");
      expect(heading()).toBe("11月20日（金）");
    } finally {
      dialog.remove();
    }
  });

  it("IME の変換中と、Ctrl・Cmd・Alt を押しながらの文字キーでは何もせず、ブラウザに任せる（INT-12-10）", async () => {
    lettersOn();
    renderPage();
    await eventButton(/^山田 花子、/);
    // Safari ends a conversion with keyCode 229 and isComposing already false (MDN, Element: keydown event).
    for (const init of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(press("d", init)).toBe(true);
      expect(heading()).toBe("2026年11月");
    }
    expect(press("d")).toBe(false);
    expect(heading()).toBe("11月20日（金）");
  });

  it("オンでも、空き枠の矢印での移動と Ctrl/Cmd+Z には手を出さない（INT-12-12、INT-12-13）", async () => {
    lettersOn();
    const user = userEvent.setup();
    renderPage();
    const entry = await screen.findByRole("button", { name: "11月18日（水） 13:00 本店に予約を追加" });
    entry.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "11月18日（水） 13:15 本店に予約を追加" }));
    await user.keyboard("{ArrowRight}");
    const moved = screen.getByRole("button", { name: "11月19日（木） 13:15 本店に予約を追加" });
    expect(document.activeElement).toBe(moved);
    for (const init of [{ ctrlKey: true }, { metaKey: true }]) expect(fireEvent.keyDown(moved, { key: "z", ...init })).toBe(true);
    expect(heading()).toBe("2026年11月");
    expect(captured.create).toBeNull();
    expect(document.activeElement).toBe(moved);
  });
});

describe("ScheduleV2Page のカルテからの復帰（T007）", () => {
  // The login the useAuth mock gives, as the page's calendarScope reads it.
  const scopeFor = (email = "owner@example.invalid", role = "owner") => calendarReturnScope(JSON.stringify([email, role, null, null]));
  // What the calendar saved on its way to 水曜 三郎's chart, from a day opened in the week.
  const savedState = (extra: Partial<Parameters<typeof calendarReturnState>[0]> = {}) => calendarReturnState({
    scope: scopeFor(), storeId: "s1", date: jst("2026-11-18", "12:00"), view: "week", dayFromWeek: true,
    layers: { pending: true, google: true }, reservationId: "res-d", scrollTop: 700, scrollLeft: 0, ...extra,
  });
  // Holds the answers the test names until released, as a slow network does.
  const holdRequests = (held: (url: URL) => boolean) => {
    let release = () => {};
    const later = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.api.get.mockImplementation(async (url: string) => {
      if (held(new URL(url, "http://admin.test"))) await later;
      return respond(url);
    });
    return () => act(async () => release());
  };
  // useStores takes the store list from the settings, so it comes in the same
  // render as they do (the mock of it reads storeState). Held until released.
  const storesWithSettings = (stores: typeof STORES) => {
    storeState.stores = [];
    let release = () => {};
    const later = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.api.get.mockImplementation(async (url: string) => {
      if (new URL(url, "http://admin.test").pathname === "/api/admin/settings") {
        await later;
        if (!settingsFail) storeState.stores = stores;
      }
      return respond(url);
    });
    return () => act(async () => release());
  };
  // jsdom has no layout: the bar gets a height, and a scroll is cut to what fits,
  // as a browser does with 24 h of grid (here also the list's height) under the
  // bar's padding in a scroller this tall.
  const CLIENT_PX = 900;
  const withLayout = async (barPx: (bar: HTMLElement) => number, run: () => Promise<void>) => {
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight") as PropertyDescriptor;
    const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop") as PropertyDescriptor;
    const kept = new WeakMap<Element, number>();
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.matches(".inset-x-0.top-0.z-40") ? barPx(this) : offsetHeight.get?.call(this);
      },
    });
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-calendar-scroll") ? (kept.get(this) ?? 0) : scrollTop.get?.call(this);
      },
      set(this: HTMLElement, value: number) {
        if (!this.hasAttribute("data-calendar-scroll")) return scrollTop.set?.call(this, value);
        const max = 24 * 60 * PX_PER_MINUTE + (Number.parseFloat(this.style.paddingTop) || 0) - CLIENT_PX;
        kept.set(this, Math.max(0, Math.min(max, value)));
      },
    });
    try {
      await run();
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight);
      Object.defineProperty(Element.prototype, "scrollTop", scrollTop);
    }
  };
  const dayRequest = (dateKey: string) => (url: URL) =>
    url.pathname === "/api/admin/reservations" && url.searchParams.get("date") === dateKey;
  const blockRequest = (dateKey: string) => (url: URL) =>
    url.pathname === "/api/admin/external-blocks" && url.searchParams.get("from") === dateKey;
  const historyState = () => screen.getByTestId("history-state").textContent;
  const goToChart = (customerId: string, reservationId: string) => {
    act(() => captured.detail?.onOpenChart?.(customerId, reservationId));
    expect(screen.getByRole("status", { name: "現在の場所" }).textContent)
      .toBe(`/customers?customerId=${customerId}&reservationId=${reservationId}`);
  };
  const back = () => {
    // The page went away with the chart: what the detail gets next is the returned page's.
    captured.detail = null;
    act(() => {
      void navigateTo(-1);
    });
  };

  it("カルテへ進んで戻ると、日付・週から開いた日・縦の位置・詳細を戻し、閉じると予約へフォーカスを戻す", async () => {
    localStorage.setItem("admin-calendar-view", "week");
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /^11月18日（水）の日表示を開く/ }));
    await user.click(await eventButton(/^水曜 三郎、/));
    scroller().scrollTop = 700;
    goToChart("c-res-d", "res-d");
    expect(screen.getByText("顧客カルテ")).toBeTruthy();

    back();
    const booking = await eventButton(/^水曜 三郎、/);
    expect(heading()).toBe("11月18日（水）");
    expect(screen.getByRole("button", { name: "日" }).getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("admin-calendar-view")).toBe("week");
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(700);
    // Beside the booking, as when it was pressed.
    booking.getBoundingClientRect = () => new DOMRect(300, 200, 120, 40);
    expect(xywh(captured.detail?.anchor?.current?.getBoundingClientRect())).toEqual({ x: 300, y: 200, width: 120, height: 40 });

    screen.getByRole("button", { name: "詳細の中のボタン" }).focus();
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(document.activeElement).toBe(booking));
  });

  it("全店舗の日表示では、店舗の列の横の位置も戻す", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^駅前 次郎、/));
    storeColumnsViewport().scrollLeft = 120;
    scroller().scrollTop = 650;
    goToChart("c-res-c", "res-c");

    back();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-c"));
    expect(storeColumnsViewport().scrollLeft).toBe(120);
    expect(scroller().scrollTop).toBe(650);
  });

  it("狭い画面の一覧でも縦の位置と詳細を戻し、閉じると押した「詳細」へフォーカスを戻す", async () => {
    narrow = true;
    const detailsOf = async (name: string) => {
      const list = await screen.findByRole("region", { name: "選択日の予約" });
      const row = (await within(list).findAllByRole("listitem")).find((item) => item.textContent?.includes(name));
      if (!row) throw new Error(`${name} is not listed`);
      return within(row).getByRole("button", { name: "詳細" });
    };
    const user = userEvent.setup();
    renderPage();
    await user.click(await detailsOf("山田 花子"));
    scroller().scrollTop = 300;
    goToChart("c-res-a", "res-a");

    back();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-a"));
    expect(scroller().scrollTop).toBe(300);
    const details = await detailsOf("山田 花子");
    screen.getByRole("button", { name: "詳細の中のボタン" }).focus();
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(document.activeElement).toBe(details));
  });

  // main.tsx renders in StrictMode, whose second run of the mount effects must not
  // put the opening time back over the place restored from a warm cache.
  it("StrictMode でも、読み込み済みの日から戻した位置と詳細を保つ", async () => {
    const { client } = renderPage({ strict: true, state: savedState(), atChart: true });
    warm(client);
    back();
    expect(client.getQueryData(["reservations", "2026-11-18"])).toBeDefined();
    expect(heading()).toBe("11月18日（水）");
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(700);
  });

  // In a browser the bar's height pads the grid only from the render after it is
  // measured, and a scroll set before then is cut to what fits (jsdom has no layout).
  it.each([
    ["時間軸", "week"],
    ["一覧", "list"],
  ] as const)("上部バーの高さを測る前に読み込み済みの日へ戻っても、%sの終わり近くの位置を切り詰めない", async (_name, view) => {
    const BAR_PX = 110;
    await withLayout(() => BAR_PX, async () => {
      // The end: 24 h of grid (here also the list's height) plus the bar, less the scroller's height.
      const { client } = renderPage({ atChart: true, state: savedState({ view, dayFromWeek: view === "week", scrollTop: 362 }) });
      warm(client);
      back();
      expect(client.getQueryData(["reservations", "2026-11-18"])).toBeDefined();
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
      expect(scroller().style.paddingTop).toBe(`${BAR_PX}px`);
      expect(scroller().scrollTop).toBe(362);
    });
  });

  // The day headers come with the columns, so with the store list and the
  // settings: the bar grows with them, and its new height pads the grid only
  // from the render after the place was set.
  it("店舗の設定が後から届いて上部バーが高くなっても、時間軸の終わり近くの位置を切り詰めない", async () => {
    const SHORT_BAR_PX = 60;
    const TALL_BAR_PX = 110;
    // A day header cell (min-h-11) is in the bar only while there are columns.
    await withLayout((bar) => (bar.querySelector(".min-h-11.flex-1") ? TALL_BAR_PX : SHORT_BAR_PX), async () => {
      const release = storesWithSettings(STORES.slice(0, 2));
      // The end with the tall bar: 24 h of grid plus the bar, less the scroller's height.
      renderPage({ state: savedState({ scrollTop: 362 }) });
      await waitFor(() => expect(scroller().style.paddingTop).toBe(`${SHORT_BAR_PX}px`));

      await release();
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
      expect(scroller().style.paddingTop).toBe(`${TALL_BAR_PX}px`);
      expect(scroller().scrollTop).toBe(362);
    });
  });

  // The shell keeps the settings cached, so the grid opens before the bar is measured.
  it("設定を読み込み済みのままほかの画面から開いても、上部バーの高さを測ってから開店の位置へ合わせ直す", async () => {
    await withLayout(() => 110, async () => {
      const { client } = renderPage({ atChart: true });
      warm(client);
      back();
      // 09:30 is 456 px, cut to the end: 24 h of grid plus the bar, less the scroller (252 px before the measure).
      expect(scroller().style.paddingTop).toBe("110px");
      expect(scroller().scrollTop).toBe(362);
    });
  });

  it("店舗の設定が後から届いても、戻した縦の位置を開店の位置で上書きしない", async () => {
    const release = holdRequests((url) => url.pathname === "/api/admin/settings");
    renderPage({ state: savedState({ date: jst("2026-11-20", "12:00"), dayFromWeek: false, reservationId: "res-a" }) });
    await eventButton(/^山田 花子、/);
    expect(captured.detail?.reservationId).toBeNull();

    await release();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-a"));
    expect(scroller().scrollTop).toBe(700);
  });

  // A lone store's owner has none picked (StoreProvider starts at the login's
  // store), and that store's week shows only once the list has come with the settings.
  it("店舗が 1 つで選んでいないときも、店舗の一覧が設定と一緒に後から届いてから、週から開いた日・縦の位置・詳細を戻す", async () => {
    storeState.selected = null;
    const release = storesWithSettings(STORES.slice(0, 1));
    renderPage({ state: savedState({ storeId: null }) });
    expect((await screen.findAllByText("予定を読み込み中…")).length).toBeGreaterThan(0);

    await release();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(heading()).toBe("11月18日（水）");
    expect(screen.getByRole("button", { name: "日" }).getAttribute("aria-pressed")).toBe("true");
    expect(scroller().scrollTop).toBe(700);
  });

  // The live settings are read again on their own (every 30 s); 再取得 is a press,
  // which drops what has not come back.
  it("店舗の設定の読み込みに失敗すると、時間軸の位置と詳細は、あとで設定が届いてから一緒に戻す", async () => {
    settingsFail = true;
    const release = storesWithSettings(STORES.slice(0, 2));
    const { client } = renderPage({ state: savedState() });
    // The day is in before the settings fail, so nothing else is waited for.
    await waitFor(() => expect(client.getQueryData(["reservations", "2026-11-18"])).toBeTruthy());
    await waitFor(() => expect(client.getQueryData(["external-blocks", "2026-11-18"])).toBeTruthy());
    await release();
    expect(await screen.findByText(/店舗設定の読み込みに失敗しました。/)).toBeTruthy();
    expect(captured.detail?.reservationId ?? null).toBeNull();

    settingsFail = false;
    await act(() => client.refetchQueries({ queryKey: ["settings"] }));
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(700);
    const booking = await eventButton(/^水曜 三郎、/);
    booking.getBoundingClientRect = () => new DOMRect(300, 200, 120, 40);
    expect(xywh(captured.detail?.anchor?.current?.getBoundingClientRect())).toEqual({ x: 300, y: 200, width: 120, height: 40 });
  });

  // Settings that arrive after the list's place was put back would send it to the top.
  it("一覧でも、店舗の設定の読み込みに失敗すると、縦の位置と詳細はあとで設定が届いてから戻し、その位置を保つ", async () => {
    settingsFail = true;
    const release = storesWithSettings(STORES.slice(0, 2));
    const { client } = renderPage({ state: savedState({ view: "list", dayFromWeek: false, scrollTop: 300 }) });
    await waitFor(() => expect(client.getQueryData(["reservations", "2026-11-18"])).toBeTruthy());
    await waitFor(() => expect(client.getQueryData(["external-blocks", "2026-11-18"])).toBeTruthy());
    await release();
    expect(await screen.findByText(/店舗設定の読み込みに失敗しました。/)).toBeTruthy();
    expect(captured.detail?.reservationId ?? null).toBeNull();

    settingsFail = false;
    await act(() => client.refetchQueries({ queryKey: ["settings"] }));
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(300);
  });

  // The day is read again on its own (its poll); 再読み込み is a press, which drops what has not come back.
  it("前に読んだ予約が残っている日は、読み直しに失敗しても、設定が届けば縦の位置と詳細を戻す", async () => {
    const { client } = renderPage({ state: savedState({ view: "list", dayFromWeek: false, scrollTop: 300 }), atChart: true });
    client.setQueryData(["reservations", "2026-11-18"], { ok: true, range: "date", startAt: "", endAt: "", reservations: reservationsByDay["2026-11-18"] });
    client.setQueryData(["external-blocks", "2026-11-18"], { ok: true, externalBlocks: [], truncated: false });
    failingDays.add("2026-11-18");
    const release = holdRequests((url) => url.pathname === "/api/admin/settings");
    back();
    await waitFor(() => expect(client.getQueryState(["reservations", "2026-11-18"])?.status).toBe("error"));
    expect(captured.detail?.reservationId ?? null).toBeNull();
    await release();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(300);
  });

  it("週の表示では、ほかの日の予約の読み込みに失敗しても、描かれている予約の詳細はすぐに戻す", async () => {
    failingDays.add("2026-11-17");
    renderPage({ state: savedState({ dayFromWeek: false }) });
    expect(await screen.findByText(/の予約の読み込みに失敗しました。/)).toBeTruthy();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
  });

  it("週の表示では、ほかの日の予約がまだ届いていなくても、描かれている予約の詳細はすぐに戻す", async () => {
    const release = holdRequests(dayRequest("2026-11-17"));
    renderPage({ state: savedState({ dayFromWeek: false }) });
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    await release();
  });

  it("一覧では、その日の外部の予定がまだ届いていなくても、予約が届けば縦の位置と詳細を戻す", async () => {
    blocksByDay["2026-11-18"] = [block("minimo-resume", {
      source: "minimo", startAt: jst("2026-11-18", "09:00"), endAt: jst("2026-11-18", "09:30"),
    })];
    const release = holdRequests(blockRequest("2026-11-18"));
    renderPage({ state: savedState({ view: "list", dayFromWeek: false, scrollTop: 300 }) });
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(300);
    await release();
    await within(shownBody()).findByRole("list", { name: "ミニモ予約" });
    expect(scroller().scrollTop).toBe(300);
    expect(captured.detail?.reservationId).toBe("res-d");
    act(() => captured.detail?.onClose());
    expect(captured.detail?.reservationId).toBeNull();
    expect(scroller().scrollTop).toBe(300);
    expect(within(shownBody()).getByRole("heading", { name: "ミニモ予約（1件）" })).toBeTruthy();
  });

  it("通常予約が0件で外部予定の到着待ちなら、空日と断定せずミニモ予約を待つ", async () => {
    narrow = true;
    reservationsByDay["2026-11-20"] = [];
    blocksByDay["2026-11-20"] = [block("minimo-delayed", { source: "minimo" })];
    const release = holdRequests(blockRequest("2026-11-20"));
    const { client } = renderPage();
    await waitFor(() => expect(client.getQueryState(["reservations", "2026-11-20"])?.status).toBe("success"));
    const list = within(await screen.findByRole("region", { name: "選択日の予約" }));
    expect(list.queryByText("この日の予約はありません")).toBeNull();
    expect(list.getByText("予定を読み込み中…")).toBeTruthy();
    expect(list.queryByRole("heading", { name: /ミニモ予約/ })).toBeNull();
    await release();
    expect(await list.findByRole("list", { name: "ミニモ予約" })).toBeTruthy();
    expect(list.getByRole("heading", { name: "ミニモ予約（1件）" })).toBeTruthy();
    expect(list.queryByText("予定を読み込み中…")).toBeNull();
  });

  it("その日の予約の読み込みに失敗すると、一覧の縦の位置と詳細は、あとで予約が届いてから戻す", async () => {
    failingDays.add("2026-11-18");
    const { client } = renderPage({ state: savedState({ view: "list", dayFromWeek: false, scrollTop: 300 }) });
    expect(await screen.findByText(/の予約の読み込みに失敗しました。/)).toBeTruthy();
    expect(captured.detail?.reservationId ?? null).toBeNull();

    failingDays.clear();
    await act(() => client.refetchQueries({ queryKey: ["reservations", "2026-11-18"] }));
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(300);
    const row = within(screen.getByRole("region", { name: "選択日の予約" })).getAllByRole("listitem")
      .find((item) => item.textContent?.includes("水曜 三郎")) as HTMLElement;
    const details = within(row).getByRole("button", { name: "詳細" });
    screen.getByRole("button", { name: "詳細の中のボタン" }).focus();
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(document.activeElement).toBe(details));
  });

  it("その日の予約が設定より後に届くと、時間軸は先に元の位置で開き、詳細は予約を描いてからその隣に開く", async () => {
    const release = holdRequests(dayRequest("2026-11-18"));
    renderPage({ state: savedState() });
    // With the settings the grid has its height: it opens where it was left, not at the opening time.
    await waitFor(() => expect(scroller().scrollTop).toBe(700));
    expect(captured.detail?.reservationId).toBeNull();

    await release();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    expect(scroller().scrollTop).toBe(700);
    const booking = await eventButton(/^水曜 三郎、/);
    booking.getBoundingClientRect = () => new DOMRect(300, 200, 120, 40);
    expect(xywh(captured.detail?.anchor?.current?.getBoundingClientRect())).toEqual({ x: 300, y: 200, width: 120, height: 40 });
  });

  it("全店舗の日表示では、店舗の列の横の位置をその日の予約を待たずに列と一緒に戻す", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    const release = holdRequests(dayRequest("2026-11-20"));
    renderPage({ state: savedState({
      storeId: null, date: jst("2026-11-20", "12:00"), dayFromWeek: false, reservationId: "res-c", scrollTop: 650, scrollLeft: 120,
    }) });
    await waitFor(() => expect(storeColumnsViewport().scrollLeft).toBe(120));
    expect(scroller().scrollTop).toBe(650);
    expect(captured.detail?.reservationId).toBeNull();

    await release();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-c"));
    expect(storeColumnsViewport().scrollLeft).toBe(120);
  });

  it("戻し終わる前に別の日へ移ると、記録を使わず、その日で詳細を開かない", async () => {
    const release = holdRequests(dayRequest("2026-11-18"));
    const user = userEvent.setup();
    renderPage({ state: savedState() });
    await waitFor(() => expect(scroller().scrollTop).toBe(700));
    await user.click(screen.getByRole("button", { name: "次の日" }));
    expect(heading()).toBe("11月19日（木）");
    await waitFor(() => expect(slotsIn("2026-11-19:s1")).toBeGreaterThan(0));
    await release();
    expect(captured.detail?.reservationId).toBeNull();
  });

  // Back to the week of 11/20 with 水曜 三郎 open, while 11/18's blocks are still on
  // their way: every other booking is drawn and can be pressed in the meantime.
  const weekWithSlowDay = () => {
    const release = holdRequests(blockRequest("2026-11-18"));
    renderPage({ state: savedState({ date: jst("2026-11-20", "12:00"), dayFromWeek: false }) });
    return release;
  };
  // Every shown day is in: a restore still pending would have landed by now.
  const weekSettled = () => waitFor(() => expect(screen.queryAllByRole("button", { name: /（読み込み中）$/ })).toHaveLength(0));

  it.each([
    ["別の予約を開く", async () => {
      await userEvent.setup().click(await eventButton(/^山田 花子、/));
    }, "res-a", ["予約の詳細"]],
    ["空き枠から予約を追加する", async () => {
      await userEvent.setup().click(await screen.findByRole("button", { name: "11月19日（木） 10:00 本店に予約を追加" }));
    }, null, ["予約を追加"]],
    ["キーを押す", () => {
      fireEvent.keyDown(document.body, { key: "ArrowDown" });
    }, null, []],
  ] as const)("戻し終わる前に%sと、あとから記録の詳細をその上に開かない", async (_name, move, detail, dialogs) => {
    const release = weekWithSlowDay();
    await waitFor(() => expect(scroller().scrollTop).toBe(700));
    await move();
    await release();
    await weekSettled();
    expect(captured.detail?.reservationId ?? null).toBe(detail);
    expect(screen.queryAllByRole("dialog").map((dialog) => dialog.getAttribute("aria-label"))).toEqual(dialogs);
  });

  it("戻し終わる前に時間軸を動かすと、その位置を戻した位置で上書きしない", async () => {
    const release = weekWithSlowDay();
    await waitFor(() => expect(scroller().scrollTop).toBe(700));
    fireEvent.wheel(scroller(), { deltaY: -500 });
    scroller().scrollTop = 200;
    await release();
    await weekSettled();
    expect(scroller().scrollTop).toBe(200);
    expect(captured.detail?.reservationId).toBeNull();
  });

  it("戻る操作で押したままのキーが繰り返されても、戻し終える", async () => {
    const release = weekWithSlowDay();
    await waitFor(() => expect(scroller().scrollTop).toBe(700));
    fireEvent.keyDown(document.body, { key: "Alt", repeat: true });
    await release();
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
  });

  it("戻した日が今日でなければ、日付が変わっても今日へ移らない", async () => {
    renderPage({ state: savedState() });
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    // 11/21 00:00:30 JST, seen on waking up.
    vi.setSystemTime(new Date("2026-11-20T15:00:30Z"));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(heading()).toBe("11月18日（水）");
  });

  it("戻した日が今日なら、今の予定表と同じく日付が変わると次の日へ移る", async () => {
    renderPage({ state: savedState({ date: jst("2026-11-20", "12:00"), reservationId: "res-a" }) });
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-a"));
    expect(heading()).toBe("11月20日（金）");
    vi.setSystemTime(new Date("2026-11-20T15:00:30Z"));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(heading()).toBe("11月21日（土）");
  });

  it.each([
    ["選べない店舗の", () => savedState({ storeId: "s9", date: jst("2026-11-25", "12:00"), dayFromWeek: false })],
    ["別のログイン", () => savedState({ scope: scopeFor("other@example.invalid"), date: jst("2026-11-25", "12:00"), dayFromWeek: false })],
    ["壊れた", () => ({ calendarV2Context: { ...savedState({ date: jst("2026-11-25", "12:00") }).calendarV2Context, reservationId: "../settings" } })],
  ])("%s記録では、今日の週から始めて詳細を開かず、記録を履歴から消す", async (_name, state) => {
    renderPage({ state: state() });
    await eventButton(/^山田 花子、/);
    expect(heading()).toBe("2026年11月");
    expect(screen.getByRole("button", { name: /^11月16日（月）の日表示を開く/ })).toBeTruthy();
    expect(scroller().scrollTop).toBe(456);
    expect(captured.detail?.reservationId).toBeNull();
    await waitFor(() => expect(historyState()).toBe("null"));
  });

  describe("店舗を切り替えてから戻る（T015）", () => {
    beforeEach(switchStores);
    afterEach(() => {
      storeState.select = () => {};
    });
    const at = (storeId: string | null, extra: Partial<Parameters<typeof calendarReturnState>[0]> = {}) =>
      savedState({ storeId, date: jst("2026-11-20", "12:00"), dayFromWeek: false, reservationId: "res-c", scrollTop: 650, scrollLeft: 0, ...extra });

    it.each(["day", "week", "list"] as const)("%s表示: カルテで店舗を替えても、戻ると元の店舗を選び直し、日付・位置・詳細を戻す", async (view) => {
      storeState.selected = "s1";
      renderPage({ state: at("s2", { view }) });
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-c"));
      expect(storeState.selected).toBe("s2");
      expect(storeState.selectCalls).toEqual(["s2"]);
      expect(heading()).toBe(view === "week" ? "2026年11月" : "11月20日（金）");
      expect(scroller().scrollTop).toBe(650);
      await waitFor(() => expect(historyState()).toBe("null"));
    });

    it("全店舗を選んでいたなら、全店舗に戻して位置と詳細を戻す", async () => {
      storeState.selected = "s1";
      renderPage({ state: at(null, { view: "day" }) });
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-c"));
      expect(storeState.selected).toBeNull();
      expect(storeState.selectCalls).toEqual([null]);
      expect(scroller().scrollTop).toBe(650);
    });

    it("店舗の一覧が設定と一緒に後から届くときは、届いてから店舗を選び直して戻す", async () => {
      const release = storesWithSettings(STORES.slice(0, 2));
      storeState.selected = "s1";
      renderPage({ state: at("s2", { view: "day" }) });
      expect((await screen.findAllByText("予定を読み込み中…")).length).toBeGreaterThan(0);
      expect(storeState.selectCalls).toEqual([]);
      await release();
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-c"));
      expect(storeState.selectCalls).toEqual(["s2"]);
      expect(scroller().scrollTop).toBe(650);
    });

    it("待つ間に押したり打ったりしたら、店舗を選び直さず、今日から始めて詳細を開かない", async () => {
      const release = storesWithSettings(STORES.slice(0, 2));
      storeState.selected = "s1";
      renderPage({ state: at("s2", { view: "day" }) });
      expect((await screen.findAllByText("予定を読み込み中…")).length).toBeGreaterThan(0);
      await userEvent.keyboard("a");
      await release();
      await eventButton(/^山田 花子、/);
      expect(storeState.selectCalls).toEqual([]);
      expect(captured.detail?.reservationId).toBeNull();
      await waitFor(() => expect(historyState()).toBe("null"));
    });

    it("店舗の一覧の読み込みに失敗したら、捨てずに待ち、読み直せたら店舗を選び直して戻す", async () => {
      settingsFail = true;
      storeState.stores = [];
      mocks.api.get.mockImplementation(async (url: string) => {
        const result = respond(url);
        if (new URL(url, "http://admin.test").pathname === "/api/admin/settings" && !settingsFail) storeState.stores = STORES.slice(0, 2);
        return result;
      });
      storeState.selected = "s1";
      renderPage({ state: at("s2", { view: "day" }) });
      expect(await screen.findByText("店舗の一覧を読み込めませんでした。")).toBeTruthy();
      expect(storeState.selectCalls).toEqual([]);
      settingsFail = false;
      await userEvent.click(screen.getByRole("button", { name: "再読み込み" }));
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-c"));
      expect(storeState.selectCalls).toEqual(["s2"]);
    });

    it("店舗の一覧の読み込みに失敗したまま「今日の予定を開く」を押したら、今日から始める", async () => {
      settingsFail = true;
      storeState.stores = [];
      storeState.selected = "s1";
      renderPage({ state: at("s2", { view: "day" }) });
      await userEvent.click(await screen.findByRole("button", { name: "今日の予定を開く" }));
      expect(storeState.selectCalls).toEqual([]);
      expect(captured.detail?.reservationId).toBeNull();
      await waitFor(() => expect(historyState()).toBe("null"));
    });

    it("前に読んだ一覧が古いときは、読み直しを待ってから選ぶ（その間に外された店舗へは戻らない）", async () => {
      storeState.stores = STORES.slice(0, 2);
      storeState.selected = "s1";
      let release = () => {};
      const later = new Promise<void>((resolve) => {
        release = resolve;
      });
      mocks.api.get.mockImplementation(async (url: string) => {
        if (new URL(url, "http://admin.test").pathname === "/api/admin/settings") {
          await later;
          storeState.stores = STORES.slice(0, 1);
        }
        return respond(url);
      });
      const client = createTestQueryClient();
      client.setQueryData(["settings"], { ok: true, settings: settings() }, { updatedAt: Date.now() - 60_000 });
      renderPage({ state: at("s2", { view: "day" }), client });
      expect((await screen.findAllByText("予定を読み込み中…")).length).toBeGreaterThan(0);
      expect(storeState.selectCalls).toEqual([]);
      await act(async () => release());
      await eventButton(/^山田 花子、/);
      expect(storeState.selectCalls).toEqual([]);
      expect(captured.detail?.reservationId).toBeNull();
    });

    // A failed refresh keeps the old list in the cache with isError: it cannot confirm the store is still offered.
    it("前に読んだ一覧があっても、読み直しに失敗したら古い一覧では選ばず、読み直しを待つ", async () => {
      storeState.stores = STORES.slice(0, 2);
      storeState.selected = "s1";
      settingsFail = true;
      const client = createTestQueryClient();
      client.setQueryData(["settings"], { ok: true, settings: settings() }, { updatedAt: Date.now() - 60_000 });
      renderPage({ state: at("s2", { view: "day" }), client });
      expect(await screen.findByText("店舗の一覧を読み込めませんでした。")).toBeTruthy();
      expect(storeState.selectCalls).toEqual([]);
    });

    // LoginChangeReset owns the store after a new login; the old login's store must not be picked over it.
    it("戻しを待つ間にログインが変わったら、前のログインの店舗を選ばず、今日から始める", async () => {
      storeState.stores = STORES.slice(0, 2);
      storeState.selected = "s1";
      let release = () => {};
      const later = new Promise<void>((resolve) => {
        release = resolve;
      });
      mocks.api.get.mockImplementation(async (url: string) => {
        if (new URL(url, "http://admin.test").pathname === "/api/admin/settings") await later;
        return respond(url);
      });
      renderPage({ state: at("s2", { view: "day" }) });
      expect((await screen.findAllByText("予定を読み込み中…")).length).toBeGreaterThan(0);
      auth.email = "other@example.invalid";
      await act(async () => refreshPage());
      await act(async () => {
        release();
        await later;
      });
      await waitFor(() =>
        expect(mocks.api.get).toHaveBeenCalledWith(expect.stringContaining("/api/admin/reservations"), {
          signal: expect.any(AbortSignal),
        }),
      );
      // Only the shell's reset for the new login picked (its home store); the old target was not picked over it.
      expect(storeState.selectCalls).toEqual([null]);
      await eventButton(/^山田 花子、/);
      expect(captured.detail?.reservationId).toBeNull();
    });

    it("その店舗が一覧にもうなければ、何も選ばず、今日から始めて詳細を開かない", async () => {
      renderPage({ state: at("s9", { view: "day" }) });
      await eventButton(/^山田 花子、/);
      expect(storeState.selectCalls).toEqual([]);
      expect(storeState.selected).toBe("s1");
      expect(heading()).toBe("2026年11月");
      expect(captured.detail?.reservationId).toBeNull();
      await waitFor(() => expect(historyState()).toBe("null"));
    });

    it("店舗を替えられない人（staff）は、記録の店舗が違えば何も選ばず、今日から始める", async () => {
      auth.privileged = false;
      renderPage({ state: savedState({ scope: scopeFor("owner@example.invalid", "staff"), storeId: "s2", date: jst("2026-11-25", "12:00"), dayFromWeek: false }) });
      await eventButton(/^山田 花子、/);
      expect(storeState.selectCalls).toEqual([]);
      expect(storeState.selected).toBe("s1");
      expect(captured.detail?.reservationId).toBeNull();
    });

    it("ログインが違えば、店舗が選べても記録を使わない", async () => {
      renderPage({ state: at("s2", { scope: scopeFor("other@example.invalid") }) });
      await eventButton(/^山田 花子、/);
      expect(storeState.selectCalls).toEqual([]);
      expect(captured.detail?.reservationId).toBeNull();
    });
  });

  it("保存が使えない端末でも、選んだ表示と表示する予定をカルテから戻す", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      const shell = fakeShell();
      const pending = () => within(within(shell.sidebarSlots.end).getByRole("group", { name: "表示する予定" }))
        .getByRole<HTMLInputElement>("checkbox", { name: "承認待ち" });
      const user = userEvent.setup();
      renderPage({ shell });
      await user.click(await screen.findByRole("button", { name: "日" }));
      await user.click(pending());
      await user.click(await eventButton(/^山田 花子、/));
      goToChart("c-res-a", "res-a");

      back();
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-a"));
      expect(screen.getByRole("button", { name: "日" }).getAttribute("aria-pressed")).toBe("true");
      expect(pending().checked).toBe(false);
      expect(screen.queryByRole("button", { name: /^佐藤 一郎、/ })).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("予定表に無い予約（なくなった・見られない）は詳細だけを開いて取得の結果に任せ、閉じると見出しへフォーカスを戻す", async () => {
    renderPage({ state: savedState({ reservationId: "res-gone" }) });
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-gone"));
    expect(heading()).toBe("11月18日（水）");
    expect(scroller().scrollTop).toBe(700);
    screen.getByRole("button", { name: "詳細の中のボタン" }).focus();
    act(() => captured.detail?.onClose());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 })));
  });

  it("一度戻した記録は、あとでこの画面へ戻っても使わない", async () => {
    renderPage({ state: savedState() });
    await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    act(() => captured.detail?.onClose());
    act(() => {
      void navigateTo("/customers");
    });

    back();
    await eventButton(/^山田 花子、/);
    expect(heading()).toBe("2026年11月");
    expect(captured.detail?.reservationId).toBeNull();
  });

  it("ログインや権限が変わると、開いていた詳細・選択・作成画面を閉じ、予定と設定を読み直す", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^山田 花子、/));
    expect(captured.detail?.reservationId).toBe("res-a");
    const reads = () => mocks.api.get.mock.calls.map(([url]) => new URL(String(url), "http://admin.test").pathname);
    const before = reads().length;

    auth.privileged = false;
    act(() => refreshPage());
    expect(captured.detail?.reservationId).toBeNull();
    expect((await eventButton(/^山田 花子、/)).classList.contains("ring-cal-primary")).toBe(false);
    await waitFor(() =>
      expect(reads().slice(before)).toEqual(expect.arrayContaining(["/api/admin/reservations", "/api/admin/external-blocks", "/api/admin/settings"])));

    await user.click(screen.getByRole("button", { name: "11月19日（木） 10:00 本店に予約を追加" }));
    expect(screen.getByRole("dialog", { name: "予約を追加" })).toBeTruthy();
    auth.privileged = true;
    act(() => refreshPage());
    expect(screen.queryByRole("dialog", { name: "予約を追加" })).toBeNull();
  });

  // The owner saw every store; the staff login that follows may see only its own.
  it("ログインや権限が変わると、前のログインで読んだ予定を、読み直しを待つ間も描かず、隣の日の分も捨てて読み直す", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    const { client } = renderPage();
    await eventButton(/^駅前 次郎、/);
    await waitFor(() => expect(client.getQueryData(["reservations", "2026-11-21"])).toBeTruthy());
    const release = holdRequests(() => true);

    auth.privileged = false;
    act(() => refreshPage());
    await waitFor(() => expect(screen.queryByRole("button", { name: /^駅前 次郎、/ })).toBeNull());
    expect(screen.getAllByText("読み込み中").length).toBeGreaterThan(0);
    expect(client.getQueryData(["reservations", "2026-11-21"])).toBeUndefined();
    await release();
    expect(await eventButton(/^駅前 次郎、/)).toBeTruthy();
    // Read ahead again for the new login, so the next swipe brings the day in drawn (INT-11-06).
    await waitFor(() => expect(client.getQueryData(["reservations", "2026-11-21"])).toBeTruthy());
  });

  it("ログインや権限が変わったあと読み直しに失敗しても、前のログインで読んだ予定を描かない", async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    await eventButton(/^駅前 次郎、/);
    failingDays.add("2026-11-20");

    auth.privileged = false;
    act(() => refreshPage());
    // A first read that failed, not a refresh of rows still on screen.
    expect(await screen.findByText(/の予約の読み込みに失敗しました。/)).toBeTruthy();
    expect(screen.queryByText(/の予約の更新に失敗しました。/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^駅前 次郎、/ })).toBeNull();
  });

  // /me can be read again on the chart too. The calendar is not mounted then: the
  // shell's reset sees the change, and the way back must not draw the last login's day.
  const loginChangesOnChart = async () => {
    storeState.selected = null;
    storeState.stores = STORES;
    renderPage();
    await eventButton(/^駅前 次郎、/);
    act(() => {
      void navigateTo("/customers");
    });
    auth.privileged = false;
    act(() => refreshPage());
  };

  it("カルテにいる間にログインや権限が変わると、戻った予定表は前のログインで読んだ予定を、読み直しを待つ間も描かない", async () => {
    await loginChangesOnChart();
    const release = holdRequests(() => true);

    back();
    await waitFor(() => expect(screen.getAllByText("読み込み中").length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: /^駅前 次郎、/ })).toBeNull();
    await release();
    expect(await eventButton(/^駅前 次郎、/)).toBeTruthy();
  });

  it("カルテにいる間にログインや権限が変わったあと読み直しに失敗しても、戻った予定表は前のログインで読んだ予定を描かない", async () => {
    await loginChangesOnChart();
    failingDays.add("2026-11-20");

    back();
    expect(await screen.findByText(/の予約の読み込みに失敗しました。/)).toBeTruthy();
    expect(screen.queryByText(/の予約の更新に失敗しました。/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^駅前 次郎、/ })).toBeNull();
  });

  it("戻し終わる前にログインや権限が変わると、前のログインの記録で詳細を開かない", async () => {
    const release = holdRequests(dayRequest("2026-11-18"));
    renderPage({ state: savedState() });
    await waitFor(() => expect(scroller().scrollTop).toBe(700));

    auth.privileged = false;
    act(() => refreshPage());
    await release();
    await eventButton(/^水曜 三郎、/);
    expect(captured.detail?.reservationId).toBeNull();
  });

  it("ブロックの取消の確認は、ログインや権限が変わると閉じる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await eventButton(/^研修、/));
    expect(screen.getByRole("alertdialog", { name: "ブロックを取消しますか?" })).toBeTruthy();

    auth.privileged = false;
    act(() => refreshPage());
    await waitFor(() => expect(screen.queryByRole("alertdialog", { name: "ブロックを取消しますか?" })).toBeNull());
  });

  it("承認待ちの一覧も、ログインや権限が変わると閉じる", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "承認待ち 1件" }));
    expect(screen.getByRole("dialog", { name: "承認待ち" })).toBeTruthy();

    auth.privileged = false;
    act(() => refreshPage());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "承認待ち" })).toBeNull());
  });
});

describe("ScheduleV2Page の表示の詰まり（T014c）", () => {
  const DENSITY_KEY = "admin-calendar-density";
  // Wide is one hour at double the height, so a minute is twice as tall.
  const WIDE = 2 * PX_PER_MINUTE;
  const px = (minutes: number, perMinute = PX_PER_MINUTE) => `${minutes * perMinute}px`;
  const group = (shell: ReturnType<typeof fakeShell>) => within(shell.sidebarSlots.end).getByRole("group", { name: "表示の詰まり" });
  const radio = (shell: ReturnType<typeof fakeShell>, name: string) => within(group(shell)).getByRole<HTMLInputElement>("radio", { name });
  const slot = (minute: number) => column("2026-11-20:s1")?.querySelector<HTMLElement>(`[data-slot-minutes="${minute}"]`);
  const scopeFor = () => calendarReturnScope(JSON.stringify(["owner@example.invalid", "owner", null, null]));
  const savedState = (extra: Partial<Parameters<typeof calendarReturnState>[0]> = {}) => calendarReturnState({
    scope: scopeFor(), storeId: "s1", date: jst("2026-11-18", "12:00"), view: "week", dayFromWeek: true,
    layers: { pending: true, google: true }, reservationId: "res-d", scrollTop: 700, scrollLeft: 0, ...extra,
  });
  const goToChart = (customerId: string, reservationId: string) => {
    act(() => captured.detail?.onOpenChart?.(customerId, reservationId));
    expect(screen.getByRole("status", { name: "現在の場所" }).textContent)
      .toBe(`/customers?customerId=${customerId}&reservationId=${reservationId}`);
  };
  const back = () => {
    captured.detail = null;
    act(() => {
      void navigateTo(-1);
    });
  };

  it("初めは詰めた表示で、何も保存しない", async () => {
    const shell = fakeShell();
    renderPage({ shell });
    const booking = await eventButton(/^山田 花子、/);
    expect([booking.style.top, booking.style.height]).toEqual([px(600), px(60)]);
    expect([radio(shell, "詰める").checked, radio(shell, "広く").checked]).toEqual([true, false]);
    expect(localStorage.getItem(DENSITY_KEY)).toBeNull();
  });

  it("広くすると、予約・空き枠・時間の線と文字・現在の線の位置と高さが倍になり、端末に覚える", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    const booking = await eventButton(/^山田 花子、/);
    mocks.api.post.mockClear();
    await user.click(radio(shell, "広く"));

    expect([booking.style.top, booking.style.height]).toEqual([px(600, WIDE), px(60, WIDE)]);
    expect(column("2026-11-20:s1")?.style.height).toBe(px(1440, WIDE));
    expect([slot(615)?.style.top, slot(615)?.style.height]).toEqual([px(615, WIDE), px(15, WIDE)]);
    const lines = [...shownBody().querySelectorAll<HTMLElement>("[data-grid-lines] > div")].map((line) => line.style.top);
    // The half hour after 00:00, then 01:00, as the hour is one 96px (twice 48px).
    expect(lines.slice(0, 3)).toEqual([`${HOUR_PX}px`, `${2 * HOUR_PX}px`, `${3 * HOUR_PX}px`]);
    const label = [...shownBody().querySelectorAll<HTMLElement>("span")].find((span) => span.textContent === "10:00");
    expect(label?.style.top).toBe(`${10 * 2 * HOUR_PX}px`);
    expect(shownBody().querySelector<HTMLElement>("[data-now-line]")?.style.top).toBe(px(600, WIDE));
    expect(radio(shell, "広く").checked).toBe(true);
    expect(localStorage.getItem(DENSITY_KEY)).toBe("wide");

    await user.click(radio(shell, "詰める"));
    expect([booking.style.top, booking.style.height]).toEqual([px(600), px(60)]);
    expect(localStorage.getItem(DENSITY_KEY)).toBe("compact");
    // A density change only redraws: it never calls a reservation-change API (API-01).
    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  it("端末に覚えた広い表示で開く。読めない値は詰めた表示にする", async () => {
    localStorage.setItem(DENSITY_KEY, "wide");
    const shell = fakeShell();
    renderPage({ shell });
    const booking = await eventButton(/^山田 花子、/);
    expect(booking.style.top).toBe(px(600, WIDE));
    expect(radio(shell, "広く").checked).toBe(true);
  });

  it.each(["huge", "", "WIDE"])("読めない値（%j）は詰めた表示にする", async (value) => {
    localStorage.setItem(DENSITY_KEY, value);
    const shell = fakeShell();
    renderPage({ shell });
    expect((await eventButton(/^山田 花子、/)).style.top).toBe(px(600));
    expect(radio(shell, "詰める").checked).toBe(true);
  });

  it("保存が使えない端末でも、詰めた表示で開き、選んだ表示はその間だけ使う", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      const shell = fakeShell();
      const user = userEvent.setup();
      renderPage({ shell });
      const booking = await eventButton(/^山田 花子、/);
      expect(booking.style.top).toBe(px(600));
      await user.click(radio(shell, "広く"));
      expect(booking.style.top).toBe(px(600, WIDE));
      expect(radio(shell, "広く").checked).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("詰めた表示では、営業開始の30分前の時刻で開く", async () => {
    renderPage();
    await eventButton(/^山田 花子、/);
    expect(scroller().scrollTop).toBe(570 * PX_PER_MINUTE);
  });

  it("広い表示でも、営業開始の30分前の時刻で開く", async () => {
    localStorage.setItem(DENSITY_KEY, "wide");
    renderPage();
    await eventButton(/^山田 花子、/);
    expect(scroller().scrollTop).toBeCloseTo(570 * WIDE, 6);
  });

  it("表示を切り替えても、見えている時刻を保つ（縦の位置を比で変える）", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await eventButton(/^山田 花子、/);
    scroller().scrollTop = 400;
    await user.click(radio(shell, "広く"));
    expect(scroller().scrollTop).toBeCloseTo(800, 6);
    await user.click(radio(shell, "詰める"));
    expect(scroller().scrollTop).toBeCloseTo(400, 6);
  });

  it("表示を切り替えても、開いている詳細・作成の下書きを失わない", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    const booking = await eventButton(/^山田 花子、/);
    await user.click(booking);
    expect(captured.detail?.reservationId).toBe("res-a");
    await user.click(radio(shell, "広く"));
    expect(captured.detail?.reservationId).toBe("res-a");
    expect(screen.getByRole("dialog", { name: "予約の詳細" })).toBeTruthy();
    expect(booking.getAttribute("aria-expanded")).toBe("true");

    act(() => captured.detail?.onClose());
    await user.click(slot(615) as HTMLElement);
    const minutes = captured.create?.defaultMinutes;
    expect(minutes).toBe(615);
    await user.click(radio(shell, "詰める"));
    expect(screen.getByRole("dialog", { name: "予約を追加" })).toBeTruthy();
    expect(captured.create?.defaultMinutes).toBe(minutes);
  });

  it("月表示は、表示の詰まりを変えても月のままで、日付も変わらない", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await user.click(await screen.findByRole("button", { name: "月" }));
    expect(heading()).toBe("2026年11月");
    await user.click(radio(shell, "広く"));
    expect(heading()).toBe("2026年11月");
    expect(screen.getByRole("button", { name: "月" }).getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem(DENSITY_KEY)).toBe("wide");
  });

  it("一覧は、表示の詰まりを変えても位置と行を変えない", async () => {
    narrow = true;
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    const list = await screen.findByRole("region", { name: "選択日の予約" });
    await waitFor(() => expect(within(list).getAllByRole("listitem").length).toBeGreaterThan(0));
    const rows = within(list).getAllByRole("listitem").length;
    scroller().scrollTop = 300;
    await user.click(radio(shell, "広く"));
    expect(scroller().scrollTop).toBe(300);
    expect(within(screen.getByRole("region", { name: "選択日の予約" })).getAllByRole("listitem")).toHaveLength(rows);
  });

  it("設定は「表示の詰まり」の名前の付いたラジオボタンで、44px の押せる範囲があり、矢印キーで選べる", async () => {
    const shell = fakeShell();
    const user = userEvent.setup();
    renderPage({ shell });
    await eventButton(/^山田 花子、/);
    const options = within(group(shell)).getAllByRole<HTMLInputElement>("radio");
    expect(options.map((option) => option.labels?.[0]?.textContent)).toEqual(["詰める", "広く"]);
    expect(new Set(options.map((option) => option.name)).size).toBe(1);
    for (const option of options) expect(option.closest("label")?.classList.contains("min-h-11")).toBe(true);
    options[0].focus();
    await user.keyboard("{ArrowDown}");
    expect(options[1].checked).toBe(true);
    expect(document.activeElement).toBe(options[1]);
    expect(localStorage.getItem(DENSITY_KEY)).toBe("wide");
  });

  describe("カルテからの復帰", () => {
    const returnTo = async (state: unknown) => {
      const { client } = renderPage({ state, atChart: true });
      warm(client);
      back();
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-d"));
    };

    it.each([
      ["同じ詰めた表示", { density: "compact" as const }, null, 700],
      ["同じ広い表示", { density: "wide" as const, scrollTop: 1400 }, "wide", 1400],
      ["広い表示で離れ、詰めた表示で戻る", { density: "wide" as const, scrollTop: 1400 }, "compact", 700],
      ["詰めた表示で離れ、広い表示で戻る", { density: "compact" as const }, "wide", 1400],
      ["表示の記録が無い（以前の記録）は詰めた表示で離れたことにする", {}, "wide", 1400],
    ])("%s: 同じ時刻の位置に戻す", async (_name, extra, device, expected) => {
      if (device) localStorage.setItem(DENSITY_KEY, device);
      await returnTo(savedState(extra));
      expect(scroller().scrollTop).toBeCloseTo(expected, 6);
    });

    it("一覧の位置は表示の詰まりで変えない", async () => {
      localStorage.setItem(DENSITY_KEY, "wide");
      await returnTo(savedState({ view: "list", dayFromWeek: false, density: "compact", scrollTop: 300 }));
      expect(scroller().scrollTop).toBe(300);
    });

    it("広い表示でカルテへ進んで戻ると、表示と位置を保つ", async () => {
      localStorage.setItem(DENSITY_KEY, "wide");
      const user = userEvent.setup();
      renderPage();
      await user.click(await eventButton(/^山田 花子、/));
      scroller().scrollTop = 1400;
      goToChart("c-res-a", "res-a");
      back();
      await waitFor(() => expect(captured.detail?.reservationId).toBe("res-a"));
      expect((await eventButton(/^山田 花子、/)).style.top).toBe(px(600, WIDE));
      expect(scroller().scrollTop).toBeCloseTo(1400, 6);
    });

    it("保存が使えない端末でも、選んだ広い表示と位置をカルテから戻す", async () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      try {
        const shell = fakeShell();
        const user = userEvent.setup();
        renderPage({ shell });
        await eventButton(/^山田 花子、/);
        await user.click(radio(shell, "広く"));
        await user.click(await eventButton(/^山田 花子、/));
        scroller().scrollTop = 1400;
        goToChart("c-res-a", "res-a");
        back();
        await waitFor(() => expect(captured.detail?.reservationId).toBe("res-a"));
        expect((await eventButton(/^山田 花子、/)).style.top).toBe(px(600, WIDE));
        expect(radio(shell, "広く").checked).toBe(true);
        expect(scroller().scrollTop).toBeCloseTo(1400, 6);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});
