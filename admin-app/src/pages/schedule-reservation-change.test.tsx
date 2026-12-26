/// <reference types="node" />

import { createHash, webcrypto } from "node:crypto";
import { QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { MENU_CHANGE_APPROVAL_BLOCKED_REASON } from "@/hooks/use-reservation-menu-change";
import { AuthProvider } from "@/providers/auth-provider";
import { createTestQueryClient } from "@/test-utils/query-client";
import type { ReservationDetail } from "@/types/api";
import { AppRoutes } from "../routes";

vi.mock("@/components/app-shell", async () => {
  const { Outlet } = await import("react-router");
  const { StoreProvider } = await import("@/providers/store-provider");
  return { AppShell: () => <StoreProvider><Outlet /></StoreProvider> };
});

// Keeps the V2 shell's discard of a login's reads, which the auth switch below relies on.
vi.mock("@/components/shell-v2/app-shell-v2", async (importOriginal) => {
  const { Outlet } = await import("react-router");
  const { StoreProvider } = await import("@/providers/store-provider");
  const { LoginChangeReset } = await importOriginal<typeof import("@/components/shell-v2/app-shell-v2")>();
  return { default: () => <StoreProvider><LoginChangeReset /><Outlet /></StoreProvider>, LoginChangeReset };
});

const DETAIL = "/api/admin/reservations/res-1";
const LEGACY = `${DETAIL}/reschedule`;
const PREVIEW = `${LEGACY}/preview`;
const COMMIT = `${LEGACY}/commit`;
const FINGERPRINT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CUSTOMER = "山田 花子";
const START = "2026-11-23T02:00:00.000Z";
const END = "2026-11-23T03:00:00.000Z";
const MOVED_START = "2026-11-23T02:35:00.000Z";
const MOVED_END = "2026-11-23T03:35:00.000Z";

const initialReservation: ReservationDetail = {
  id: "res-1", version: 7, status: "confirmed", source: "admin", storeId: "s1", storeName: "本店",
  serviceId: "svc", serviceName: "カット", resourceId: "r1", resourceName: "席", startAt: START, endAt: END,
  customerId: "c1", customerDisplayName: CUSTOMER, lineFriendStatus: null, cancellationFeeUnpaidAt: null,
  customerDisplayNameKana: null, phoneNormalized: null, googleSyncState: null, googleEventId: null,
  reservationOrigin: null, customerMemo: null, customerAllergyNotes: null, visits: [], audit: [],
  notifications: [], calendarSync: [], duplicateConsent: null,
};
const movedReservation = { ...initialReservation, version: 8, startAt: MOVED_START, endAt: MOVED_END };
const before = { startAt: START, endAt: END, treatmentEndAt: "2026-11-23T02:55:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
const afterMove = { startAt: MOVED_START, endAt: MOVED_END, treatmentEndAt: "2026-11-23T03:30:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
const previewMove = {
  ok: true, contractVersion: "calendar-interactions-v1", reservationId: "res-1", version: 7,
  intent: { kind: "move", startAt: MOVED_START }, before, after: afterMove, storeId: "s1", resourceId: "r1",
  status: "confirmed", notificationPlan: { kind: "none", reason: "no_line_identity" },
  calendarPlan: "enqueue_upsert", previewFingerprint: FINGERPRINT,
};
const commitMove = {
  ok: true, contractVersion: "calendar-interactions-v1", replayed: false, operationId: "operation-1",
  change: { beforeVersion: 7, appliedVersion: 8, before, after: afterMove },
  reservation: {
    id: "res-1", version: 8, status: "confirmed", storeId: "s1", resourceId: "r1",
    startAt: MOVED_START, endAt: MOVED_END, occupancyMinutes: 60,
  },
  effects: {
    notification: { kind: "none", reason: "no_line_identity" },
    calendar: { kind: "enqueue_upsert", jobId: "calendar-job", status: "queued" },
  },
};

const settings = {
  stores: [{ id: "s1", name: "本店" }],
  resources: [{ id: "r1", storeId: "s1", name: "席", resourceType: "chair", active: true }],
  services: [{ id: "svc", storeId: "s1", name: "カット", durationMinutes: 55, active: true }],
  staff: [], closures: [], reminderOffsets: [],
  businessHours: [{ id: "bh1", storeId: "s1", weekday: 1, opensAt: "09:00", closesAt: "20:00", active: true }],
};

let reservation: ReservationDetail;
let listVersion: number | undefined;
let calendarV2: boolean;
let calendarV2DirectManipulation: boolean;
let menuChange: boolean;
let pendingReservations: ReservationDetail[];
let adminEmail: string;
let googleCalendarId: string | null;
let detailResponse: () => Response | Promise<Response>;
let previewResponse: (init?: RequestInit) => Response | Promise<Response>;
let commitResponse: (check: boolean, init?: RequestInit) => Response | Promise<Response>;
const fetchMock = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
  const path = new URL(url, "http://admin.test");
  switch (path.pathname) {
    case "/api/admin/me":
      return Response.json({ ok: true, calendarV2, calendarV2DirectManipulation, menuChange, admin: { email: adminEmail, role: "system_admin", storeId: "s1", staffMemberId: null } });
    case "/api/admin/reservations":
      return Response.json({ ok: true, reservations: path.searchParams.get("date") === "2026-11-23" ? [{ ...reservation, version: listVersion }] : [] });
    case "/api/admin/reservations/pending":
      return Response.json({ ok: true, reservations: pendingReservations });
    case `${DETAIL}/menu-change/preview`: {
      const snapshot = { ...before, services: [{ serviceId: "svc", name: "カット", durationMinutes: 55 }] };
      return Response.json({
        ok: true, contractVersion: "reservation-menu-change-v1", reservationId: reservation.id,
        version: reservation.version, before: snapshot, after: snapshot, lockPlan: "unchanged",
        previewFingerprint: FINGERPRINT,
      });
    }
    case `${DETAIL}/menu-change/commit`:
      if (path.searchParams.get("mode") === "check") {
        return Response.json({ ok: false, reason: "operation_not_applied" }, { status: 409 });
      }
      throw new Error("Connection lost");
    case "/api/admin/reservations/res-2/approve":
      return Response.json({ ok: true });
    case DETAIL:
      return detailResponse();
    case "/api/admin/settings":
      return Response.json({ ok: true, calendarV2DirectManipulation, settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) } });
    case "/api/admin/external-blocks":
      return Response.json({ ok: true, externalBlocks: [], truncated: false });
    case "/api/admin/reservations/available-slots":
      return Response.json({ ok: true, slots: [] });
    case PREVIEW:
      return previewResponse(init);
    case COMMIT:
      return commitResponse(path.searchParams.get("mode") === "check", init);
    case LEGACY:
      return Response.json({ ok: true });
    default:
      throw new Error(`Unexpected request ${init?.method ?? "GET"} ${url}`);
  }
});

function TestNavigation() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate("/reservations", { state: { reservationView: "pending" } })}>予約管理へ</button>
      <button onClick={() => navigate("/")}>予定表へ</button>
      <button onClick={() => navigate("/", { state: { rebook: { id: "c-9", displayName: "鈴木 次回" } } })}>次回予約で予定表へ</button>
    </>
  );
}

function renderSchedule(client = createTestQueryClient()) {
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AuthProvider>{menuChange && <TestNavigation />}<AppRoutes /></AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

async function openStartTimeForm() {
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
  fireEvent.click(await screen.findByRole("button", { name: "開始時刻を変更" }));
  fireEvent.change(screen.getByLabelText("時間"), { target: { value: "11:35" } });
}

function saveStartTime() {
  fireEvent.click(screen.getByRole("button", { name: "この開始時刻に変更" }));
}

const NOT_SAVED = "保存の前に予約の条件が変わったため、この変更は保存されていません。";

/** A form's stale re-check ended by the switch: the detail says nothing was saved, and the form is closed. */
async function expectFormNotSaved() {
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(NOT_SAVED)).toBeTruthy();
  expect(announcedAlert()).toBe(NOT_SAVED);
  expect(within(detail).getByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "開始時刻を変更" })).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
}

async function confirmChange() {
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));
}

async function changeStartTime() {
  await openStartTimeForm();
  saveStartTime();
  // The new calendar confirms the preview before it saves (INT-09-03); the current one saves at once.
  if (calendarV2) await confirmChange();
}

const FORM_SUBMIT = { 開始時刻を変更: "この開始時刻に変更", 長さを変更: "この長さに変更" } as const;

// A preview that answers the length form's change to 70 minutes.
function previewResize() {
  const after = { ...before, endAt: "2026-11-23T03:15:00.000Z", treatmentEndAt: "2026-11-23T03:10:00.000Z", occupancyMinutes: 75, treatmentMinutes: 70 };
  previewResponse = () => Response.json({
    ...previewMove, intent: { kind: "resize", treatmentMinutes: 70 }, after, notificationPlan: { kind: "none", reason: "start_unchanged" },
  });
}

/** Opens a form of the detail with a changed value, and returns its submit. */
async function openForm(name: keyof typeof FORM_SUBMIT) {
  if (name === "開始時刻を変更") {
    await openStartTimeForm();
  } else {
    fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
    fireEvent.click(await screen.findByRole("button", { name: "長さを変更" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "新しい施術時間（分）" }), { target: { value: "70" } });
  }
  return within(screen.getByRole("dialog", { name })).getByRole("button", { name: FORM_SUBMIT[name] });
}

function detailReads() {
  return fetchMock.mock.calls.filter(([url, init]) => new URL(url, "http://admin.test").pathname === DETAIL && init?.method !== "POST").length;
}

/** Why a change was turned down, as the page reads it out; the detail and the forms only show it. */
function announcedAlert() {
  const feedback = document.querySelector<HTMLElement>("[data-calendar-feedback]");
  return feedback ? within(feedback).queryByRole("alert")?.textContent : undefined;
}

/** The device wakes at a later time; a calendar left on today follows it (useCalendarDate). */
function wake(iso: string) {
  vi.setSystemTime(new Date(iso));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function posts() {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
}

function calendarKeyPattern(fingerprint: string) {
  const hash = createHash("sha256").update(fingerprint, "utf8").digest("hex");
  return new RegExp(`^calendar-v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:${hash}$`);
}

async function openTimeGrid(hourPx = 48) {
  fireEvent.click(await screen.findByRole("button", { name: "日" }));
  const booking = await screen.findByRole("button", { name: new RegExp(`^${CUSTOMER}、`) });
  const scroller = booking.closest<HTMLElement>("[data-calendar-scroll]")!;
  const column = booking.closest<HTMLElement>("[data-calendar-column]")!;
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 375, 700));
  // The column's top is 6 hours up, as 6 * hourPx: 288 at 48px an hour.
  vi.spyOn(column, "getBoundingClientRect").mockReturnValue(new DOMRect(48, -6 * hourPx, 327, 24 * hourPx));
  return { booking, scroller, column };
}

function pointer(type: "pointerDown" | "pointerMove" | "pointerUp", target: Element, y: number, x = 150, pointerType = "mouse") {
  fireEvent[type](target, { pointerId: 1, isPrimary: true, pointerType, button: 0, clientX: x, clientY: y });
}

beforeAll(async () => {
  // Load lazy routes and their shell before starting DOM waits under the full suite's parallel load.
  await Promise.all([
    import("./schedule-v2"), import("./schedule"), import("./reservations"), import("@/components/shell-v2/app-shell-v2"),
  ]);
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-23T01:00:00.000Z"));
  localStorage.clear();
  reservation = initialReservation;
  listVersion = 4;
  calendarV2 = true;
  calendarV2DirectManipulation = true;
  menuChange = false;
  pendingReservations = [];
  adminEmail = "owner@example.invalid";
  googleCalendarId = null;
  detailResponse = () => Response.json({ ok: true, reservation });
  previewResponse = () => Response.json(previewMove);
  commitResponse = () => {
    reservation = movedReservation;
    return Response.json(commitMove);
  };
  fetchMock.mockClear();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: query === "(max-width: 639.98px)", addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
});

// jsdom runs animation frames and its focus fixup off the global setTimeout. A frame still waiting in the fake
// clock is lost when real timers return, and this window then never runs another one.
const runFrameThenUseRealTimers = () => {
  act(() => vi.advanceTimersByTime(17));
  vi.useRealTimers();
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Unmounted first, so nothing left on screen asks for the next frame.
  cleanup();
  runFrameThenUseRealTimers();
});

it("長さを保ってマウスで30分下へ動かし、確認後に一度だけ保存する", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const endAt = "2026-11-23T03:30:00.000Z";
  const after = { startAt, endAt, treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  commitResponse = () => Response.json({
    ...commitMove, change: { beforeVersion: 4, appliedVersion: 5, before, after },
    reservation: { ...commitMove.reservation, version: 5, startAt, endAt },
  });
  renderSchedule();
  const { booking } = await openTimeGrid();

  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  expect(posts()).toHaveLength(0);
  pointer("pointerUp", booking, 274);

  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
  const request = { contractVersion: "calendar-interactions-v1", expectedVersion: 4, intent: { kind: "move", startAt } };
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual(request);
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));

  expect(await screen.findByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
  expect(JSON.parse(String(posts()[1][1]?.body))).toEqual({
    ...request, previewFingerprint: FINGERPRINT,
    idempotencyKey: expect.stringMatching(calendarKeyPattern(FINGERPRINT)),
  });
});

it("マウスで下端を動かすと、開始を保ったまま施術時間を5分刻みで変更する", async () => {
  const endAt = "2026-11-23T03:15:00.000Z";
  const after = { startAt: START, endAt, treatmentEndAt: "2026-11-23T03:10:00.000Z", occupancyMinutes: 75, treatmentMinutes: 70 };
  const intent = { kind: "resize", treatmentMinutes: 70 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent, after, notificationPlan: { kind: "none", reason: "start_unchanged" } });
  commitResponse = () => Response.json({
    ...commitMove, change: { beforeVersion: 4, appliedVersion: 5, before, after },
    reservation: { ...commitMove.reservation, version: 5, startAt: START, endAt, occupancyMinutes: 75 },
  });
  renderSchedule();
  const { booking } = await openTimeGrid();
  const grip = booking.querySelector("[data-calendar-resize-grip]")!;
  pointer("pointerDown", grip, 286);
  pointer("pointerMove", grip, 299);
  pointer("pointerUp", grip, 299);

  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(within(confirm).getByText(/変更後 .*11:00から12:10.*枠の解放 12:15/)).toBeTruthy();
  expect(within(confirm).getByText("開始日時は変わらないため、お客様へのLINE通知はありません。")).toBeTruthy();
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));

  expect(await screen.findByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 4, intent,
  });
  expect(JSON.parse(String(posts()[1][1]?.body))).toMatchObject({ intent });
});

it("ドラッグ中のEscで候補を消し、離してもpreviewを送らない", async () => {
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(now);
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeTruthy();

  fireEvent.keyDown(booking, { key: "Escape" });
  act(() => vi.advanceTimersByTime(500));
  pointer("pointerUp", booking, 274);
  fireEvent.click(booking, { detail: 1 });

  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull();
  expect(posts()).toHaveLength(0);
});

const MOVED_HALF_HOUR = "2026-11-23T02:30:00.000Z";
const afterHalfHour = { startAt: MOVED_HALF_HOUR, endAt: "2026-11-23T03:30:00.000Z", treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
const previewHalfHour = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt: MOVED_HALF_HOUR }, after: afterHalfHour });
const commitHalfHour = () => Response.json({
  ...commitMove, change: { beforeVersion: 4, appliedVersion: 5, before, after: afterHalfHour },
  reservation: { ...commitMove.reservation, version: 5, startAt: MOVED_HALF_HOUR, endAt: afterHalfHour.endAt },
});

/** Drags the booking half an hour down, as the drop tests below do. */
function dropHalfHourDown(booking: Element) {
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
}

it("ドラッグした変更を確かめている間の Esc で確かめを止め、後から届いた結果でも確認を開かない（INT-10-09、INT-12-22）", async () => {
  let release: (() => void) | undefined;
  previewResponse = () => new Promise<Response>((resolve) => {
    release = () => resolve(previewHalfHour());
  });
  renderSchedule();
  const { booking } = await openTimeGrid();
  // Esc needs no letter-key switch, and it is off here (spec.md).
  expect(localStorage.getItem("admin-calendar-letter-keys")).toBeNull();
  dropHalfHourDown(booking);
  expect(await screen.findByText("変更できるか確認しています…")).toBeTruthy();
  await waitFor(() => expect(release).toBeTypeOf("function"));

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByText("変更できるか確認しています…")).toBeNull();
  await act(async () => release?.());
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it("ドラッグの最初の commit が preview_stale で、確かめ直す間に Esc を押したら、保存されていないと示す（INT-09-11）", async () => {
  let release: (() => void) | undefined;
  let previews = 0;
  previewResponse = () => (++previews === 1
    ? previewHalfHour()
    : new Promise<Response>((resolve) => { release = () => resolve(previewHalfHour()); }));
  commitResponse = () => Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await confirmChange();
  await waitFor(() => expect(release).toBeTypeOf("function"));

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(await screen.findByText(NOT_SAVED)).toBeTruthy();
  await act(async () => release?.());
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it("保存の後の Esc は、まず予約の選択を解除し、次に予定表の上の保存の結果を閉じる（INT-12-22）", async () => {
  previewResponse = previewHalfHour;
  commitResponse = commitHalfHour;
  renderSchedule();
  const { booking } = await openTimeGrid();
  const region = document.querySelector<HTMLElement>('[data-calendar-feedback] [aria-live="polite"]');
  dropHalfHourDown(booking);
  await confirmChange();
  await waitFor(() => expect(region?.textContent).toContain("予約を変更しました"));
  const saved = screen.getByRole("button", { name: new RegExp(`^${CUSTOMER}、`) });
  expect(saved.getAttribute("aria-current")).toBe("true");

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(saved.getAttribute("aria-current")).toBeNull();
  expect(region?.textContent).toContain("予約を変更しました");
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(region?.textContent).toBe("");
  expect(region?.closest("[data-calendar-feedback]")?.classList.contains("sr-only")).toBe(true);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("押し続けた Esc は 1 回分だけ働き、選択の解除に続けて保存の結果まで閉じない（INT-12-22）", async () => {
  previewResponse = previewHalfHour;
  commitResponse = commitHalfHour;
  renderSchedule();
  const { booking } = await openTimeGrid();
  const region = document.querySelector<HTMLElement>('[data-calendar-feedback] [aria-live="polite"]');
  dropHalfHourDown(booking);
  await confirmChange();
  await waitFor(() => expect(region?.textContent).toContain("予約を変更しました"));
  const saved = screen.getByRole("button", { name: new RegExp(`^${CUSTOMER}、`) });

  fireEvent.keyDown(document.body, { key: "Escape" });
  fireEvent.keyDown(document.body, { key: "Escape", repeat: true });
  expect(saved.getAttribute("aria-current")).toBeNull();
  expect(region?.textContent).toContain("予約を変更しました");
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(region?.textContent).toBe("");
});

it("ドラッグの注意は、予定表の上から Esc で閉じる（INT-12-22）", async () => {
  renderSchedule();
  const { column } = await openTimeGrid();
  const slot = within(column).getByRole("button", { name: /10:45 本店に予約を追加/ });
  pointer("pointerDown", slot, 228);
  pointer("pointerMove", slot, 264);
  pointer("pointerUp", slot, 264);
  expect(screen.getByText(/選択した範囲を予約できません/)).toBeTruthy();

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByText(/選択した範囲を予約できません/)).toBeNull();
});

it("日時を変更できなくなった後も、選んだままの予約は Esc で選択を解除し、変更できない知らせは残す（INT-12-22）", async () => {
  previewResponse = () => Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 });
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(booking.getAttribute("aria-current")).toBe("true");

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(booking.getAttribute("aria-current")).toBeNull();
  // Not a passing message: it says how the calendar is now.
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.getByText("現在、予約の日時を変更できません。")).toBeTruthy();
});

it("保存を送っている間の Esc では確認を閉じず、送った変更を取り消したことにしない（INT-12-22）", async () => {
  previewResponse = previewHalfHour;
  let answer: (() => void) | undefined;
  commitResponse = () => new Promise<Response>((resolve) => {
    answer = () => resolve(commitHalfHour());
  });
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await confirmChange();
  await waitFor(() => expect(answer).toBeTypeOf("function"));

  const confirm = screen.getByRole("alertdialog", { name: "予約の変更を確認" });
  fireEvent.keyDown(confirm, { key: "Escape" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.getByRole("alertdialog", { name: "予約の変更を確認" })).toBe(confirm);
  expect(booking.getAttribute("aria-current")).toBe("true");
  await act(async () => answer?.());
  expect(await screen.findByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("予約を動かしてから元の時刻に戻して離すと何も送らない", async () => {
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeTruthy();
  pointer("pointerUp", booking, 250);

  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts()).toHaveLength(0);
});

it("タッチではカードを動かしても変更せず、選択した予約のハンドルでは期間を送らない", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const after = { startAt, endAt: "2026-11-23T03:30:00.000Z", treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  const dragTouch = (target: Element, fromX: number, toX: number) => {
    pointer("pointerDown", target, 290, fromX, "touch");
    pointer("pointerMove", target, 314, toX, "touch");
    pointer("pointerUp", target, 314, toX, "touch");
  };
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  dragTouch(booking, 280, 280);
  expect(posts()).toHaveLength(0);

  pointer("pointerDown", booking, 250, 280, "touch");
  pointer("pointerUp", booking, 250, 280, "touch");
  fireEvent.click(booking, { detail: 1 });
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));
  const move = await screen.findByRole("button", { name: "予約を移動" });
  expect(screen.getByRole("button", { name: "施術終了時刻を変更" })).toBeTruthy();
  dragTouch(booking, 280, 280);
  expect(posts()).toHaveLength(0);

  // The body would step on a 120px sideways drag started at this position.
  Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 375 });
  dragTouch(move, 280, 160);
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
  expect(JSON.parse(String(posts()[0][1]?.body)).intent).toEqual({ kind: "move", startAt });
  fireEvent.click(within(confirm).getByRole("button", { name: "キャンセル" }));
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("11/23（月）");
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it("選んだ予約の移動と施術終了時刻変更のハンドルは、アイコンを指の当たり先にしない", async () => {
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250, 280, "touch");
  pointer("pointerUp", booking, 250, 280, "touch");
  fireEvent.click(booking, { detail: 1 });
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));

  const move = await screen.findByRole("button", { name: "予約を移動" });
  const resize = screen.getByRole("button", { name: "施術終了時刻を変更" });
  expect(move.querySelector("svg")?.classList.contains("pointer-events-none")).toBe(true);
  expect(resize.querySelector("svg")?.classList.contains("pointer-events-none")).toBe(true);
});

it("指がハンドルの中のアイコンに当たっていても、捕捉を移すときの知らせではドラッグを止めない", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const after = { startAt, endAt: "2026-11-23T03:30:00.000Z", treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250, 280, "touch");
  pointer("pointerUp", booking, 250, 280, "touch");
  fireEvent.click(booking, { detail: 1 });
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));
  const move = await screen.findByRole("button", { name: "予約を移動" });
  const icon = move.querySelector("svg");
  if (!icon) throw new Error("the move handle has no icon");
  const lost = (target: Element) => fireEvent(target, new PointerEvent("lostpointercapture", { pointerId: 1, bubbles: true }));

  // A touch is captured to the pressed icon; capturing it to the handle releases the icon's capture.
  pointer("pointerDown", icon, 290, 280, "touch");
  pointer("pointerMove", icon, 314, 280, "touch");
  lost(icon);
  pointer("pointerUp", icon, 314, 280, "touch");
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
  fireEvent.click(within(confirm).getByRole("button", { name: "キャンセル" }));

  // The handle itself losing the capture still stops the drag.
  pointer("pointerDown", icon, 290, 280, "touch");
  pointer("pointerMove", icon, 314, 280, "touch");
  lost(move);
  pointer("pointerUp", icon, 314, 280, "touch");
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it("ポインターが画面外へ出ると、戻って離してもpreviewを送らない", async () => {
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeTruthy();

  pointer("pointerMove", booking, 274, -1);
  pointer("pointerUp", booking, 274);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(posts()).toHaveLength(0);
});

it("previewの機能停止を受けたら、選択中でもハンドルと掴む操作を隠す", async () => {
  previewResponse = () => Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 });
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);

  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);

  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it("開始時点で切り替えがオフなら既存の予定表を開き、直接操作を出さない", async () => {
  calendarV2 = false;
  renderSchedule();
  expect(await screen.findByRole("button", { name: "詳細" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  expect(document.querySelector("[data-calendar-resize-grip]")).toBeNull();
  expect(posts()).toHaveLength(0);
});

it("400msの長押しは選択だけを行い、同じ指を動かしてもpreviewを送らない", async () => {
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(now);
  // Moving vertically during the hold cancels selection.
  pointer("pointerDown", booking, 250, 150, "touch");
  pointer("pointerMove", booking, 262, 150, "touch");
  act(() => vi.advanceTimersByTime(400));
  pointer("pointerUp", booking, 262, 150, "touch");
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();

  pointer("pointerDown", booking, 250, 150, "touch");
  act(() => vi.advanceTimersByTime(399));
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByRole("button", { name: "予約を移動" })).toBeTruthy();
  pointer("pointerMove", booking, 274, 150, "touch");
  pointer("pointerUp", booking, 274, 150, "touch");
  fireEvent.click(booking, { detail: 1 });

  expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull();
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(posts()).toHaveLength(0);
});

it("空き範囲から希望の開始・終了を作成フォームに渡し、メニューの長さはフォームで決める", async () => {
  renderSchedule();
  const { column } = await openTimeGrid();
  const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });

  pointer("pointerDown", slot, 192);
  pointer("pointerMove", slot, 216);
  pointer("pointerUp", slot, 216);
  fireEvent.click(slot, { detail: 1 });

  const create = await screen.findByRole("dialog", { name: "予約作成" });
  expect(within(create).getByText("ご希望の時間帯は 2026-11-23 10:00〜10:30 です。")).toBeTruthy();
  expect(within(create).getByLabelText<HTMLInputElement>("時間").value).toBe("10:00");
  fireEvent.click(within(create).getByRole("checkbox", { name: "カット (55分)" }));
  expect(within(create).getByText(/施術時間は55分です。.*11:00/)).toBeTruthy();
  expect(posts()).toHaveLength(0);
});

it("予約のある範囲を選んでも、空き枠として作成を開かない", async () => {
  renderSchedule();
  const { column } = await openTimeGrid();
  const slot = within(column).getByRole("button", { name: /10:45 本店に予約を追加/ });

  pointer("pointerDown", slot, 228);
  pointer("pointerMove", slot, 264);
  pointer("pointerUp", slot, 264);
  fireEvent.click(slot, { detail: 1 });

  expect(screen.getByText(/選択した範囲を予約できません/)).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
  expect(posts()).toHaveLength(0);
});

it("直接操作で保存の応答を失っても、送信済みのキーと本文で手動照合する", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const endAt = "2026-11-23T03:30:00.000Z";
  const after = { startAt, endAt, treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  commitResponse = (check) => {
    if (!check) throw new TypeError("connection lost");
    reservation = { ...reservation, version: 8, startAt, endAt };
    return Response.json({
      ...commitMove, replayed: true, change: { ...commitMove.change, beforeVersion: 4, after },
      reservation: { ...commitMove.reservation, startAt, endAt },
    });
  };
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  fireEvent.click(await screen.findByRole("button", { name: "変更を保存" }));

  // The result opens the booking's detail, which shows it (the page's live region reads it out).
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("保存できたか確認できていません")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
  fireEvent.click(within(detail).getByRole("button", { name: "確認する" }));

  // Settled, the result no longer holds the detail open: it is told over the grid.
  expect(await screen.findByText("保存済みです")).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull();
  expect(screen.queryByText("予約を変更しました")).toBeNull();
  // The replay's applied version is the booking's current one.
  expect(screen.queryByText(/別の操作で変更されています/)).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);
  expect(posts()[2][1]?.body).toBe(posts()[1][1]?.body);
});

it("端で自動スクロールした量を候補に反映し、離すとスクロールを止める", async () => {
  const startAt = "2026-11-23T02:40:00.000Z";
  const after = { startAt, endAt: "2026-11-23T03:40:00.000Z", treatmentEndAt: "2026-11-23T03:35:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  renderSchedule();
  const { booking, scroller, column } = await openTimeGrid();
  vi.mocked(scroller.getBoundingClientRect).mockReturnValue(new DOMRect(0, 0, 375, 286));
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, value: 286 },
    scrollHeight: { configurable: true, value: 1152 },
  });
  scroller.scrollTop = 288;
  vi.mocked(column.getBoundingClientRect).mockImplementation(() => new DOMRect(48, -scroller.scrollTop, 327, 1152));
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));

  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  const dragFrame = frames.get(frameId)!;
  frames.delete(frameId);
  act(() => dragFrame(16));
  expect(scroller.scrollTop).toBeGreaterThan(288);
  expect(posts()).toHaveLength(0);
  pointer("pointerUp", booking, 274);

  expect(frames.size).toBe(0);
  expect(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).toBeTruthy();
  expect(JSON.parse(String(posts()[0][1]?.body)).intent).toEqual({ kind: "move", startAt });
});

it.each(["checked_in", "completed"])("%s の予約は詳細から閉じても掴めない", async (status) => {
  reservation = { ...reservation, status };
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  fireEvent.click(booking);
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));

  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(posts()).toHaveLength(0);
});

it.each([
  { label: "過去への移動", from: 250, to: 154, resize: false, reason: "invalid_time", message: /日時が正しくありません/, intent: { kind: "move", startAt: "2026-11-23T00:00:00.000Z" } },
  // The server checks the length before the time (isValidRescheduleTreatmentMinutes).
  { label: "235分を超える長さ", from: 286, to: 434, resize: true, reason: "invalid_request", message: /^入力内容に誤りがあります。施術時間を変えた場合は5〜235分の5分刻みで/, intent: { kind: "resize", treatmentMinutes: 240 } },
  { label: "営業時間外", from: 250, to: 682, resize: false, reason: "outside_business_hours", message: /営業時間外の時間帯です/, intent: { kind: "move", startAt: "2026-11-23T11:00:00.000Z" } },
])("$label はpreviewの検証結果を表示する", async ({ from, to, resize, reason, message, intent }) => {
  previewResponse = () => Response.json({ ok: false, reason }, { status: 400 });
  renderSchedule();
  const { booking } = await openTimeGrid();
  const target = resize ? booking.querySelector("[data-calendar-resize-grip]")! : booking;
  pointer("pointerDown", target, from);
  pointer("pointerMove", target, to);
  pointer("pointerUp", target, to);

  expect((await screen.findByRole("alert")).textContent).toMatch(message);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
  expect(JSON.parse(String(posts()[0][1]?.body)).intent).toEqual(intent);
});

it("一覧に版がない予約は詳細で版を取得してからpreviewを送る", async () => {
  listVersion = undefined;
  const startAt = "2026-11-23T02:30:00.000Z";
  const after = { startAt, endAt: "2026-11-23T03:30:00.000Z", treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, intent: { kind: "move", startAt }, after });
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);

  expect(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).toBeTruthy();
  expect(fetchMock.mock.calls.map(([url]) => url).filter((url) => url === DETAIL || url === PREVIEW)).toEqual([DETAIL, PREVIEW]);
  expect(JSON.parse(String(posts()[0][1]?.body)).expectedVersion).toBe(7);
});

it("新しい予定表の開始時刻変更は、詳細で取得した版で preview してから commit する", async () => {
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 7,
    intent: { kind: "move", startAt: "2026-11-23T11:35:00+09:00" },
  });
  expect(JSON.parse(String(posts()[1][1]?.body))).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 7,
    intent: { kind: "move", startAt: "2026-11-23T02:35:00.000Z" },
    previewFingerprint: FINGERPRINT,
    idempotencyKey: expect.stringMatching(calendarKeyPattern(FINGERPRINT)),
  });
});

it("commit の冪等キーに照合値の UTF-8 文字列の SHA-256 を使う", async () => {
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  const [, commit] = posts();
  expect(commit[0]).toBe(COMMIT);
  expect(JSON.parse(String(commit[1]?.body))).toMatchObject({
    previewFingerprint: FINGERPRINT,
    idempotencyKey: expect.stringMatching(calendarKeyPattern(FINGERPRINT)),
  });
});

it("旧予定表の開始時刻変更は、旧 reschedule にだけ送る", async () => {
  calendarV2 = false;
  renderSchedule();
  await changeStartTime();

  expect(await screen.findByRole("dialog", { name: "予約詳細" })).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([LEGACY]);
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({
    idempotencyKey: expect.any(String), startAt: "2026-11-23T11:35:00+09:00",
  });
});

it("新しい予定表では、占有5分の旧予約も開始を動かさず施術時間を5分に変更できる", async () => {
  reservation = { ...initialReservation, endAt: "2026-11-23T02:05:00.000Z" };
  const beforeResize = { startAt: START, endAt: "2026-11-23T02:05:00.000Z", treatmentEndAt: START, occupancyMinutes: 5, treatmentMinutes: 0 };
  const afterResize = { startAt: START, endAt: "2026-11-23T02:10:00.000Z", treatmentEndAt: "2026-11-23T02:05:00.000Z", occupancyMinutes: 10, treatmentMinutes: 5 };
  previewResponse = () => Response.json({ ...previewMove, intent: { kind: "resize", treatmentMinutes: 5 }, before: beforeResize, after: afterResize });
  commitResponse = () => {
    reservation = { ...initialReservation, version: 8, endAt: "2026-11-23T02:10:00.000Z" };
    return Response.json({
      ...commitMove, change: { ...commitMove.change, before: beforeResize, after: afterResize },
      reservation: { ...commitMove.reservation, startAt: START, endAt: "2026-11-23T02:10:00.000Z", occupancyMinutes: 10 },
    });
  };
  renderSchedule();
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
  fireEvent.click(await screen.findByRole("button", { name: "長さを変更" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "新しい施術時間（分）" }), { target: { value: "5" } });
  fireEvent.click(screen.getByRole("button", { name: "この長さに変更" }));
  // The old booking holds only its cleaning: no treatment, and still the 5 minutes before its slot ends.
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(within(confirm).getByText("変更前 11月23日（月）、11:00から11:00（施術 0分・清掃 5分、枠の解放 11:05）")).toBeTruthy();
  expect(within(confirm).getByText("変更後 11月23日（月）、11:00から11:05（施術 5分・清掃 5分、枠の解放 11:10）")).toBeTruthy();
  await confirmChange();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:00–11:05/)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
  const request = { contractVersion: "calendar-interactions-v1", expectedVersion: 7, intent: { kind: "resize", treatmentMinutes: 5 } };
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual(request);
  expect(JSON.parse(String(posts()[1][1]?.body))).toEqual({
    ...request, previewFingerprint: FINGERPRINT,
    idempotencyKey: expect.stringMatching(calendarKeyPattern(FINGERPRINT)),
  });
});

it("commit の応答を失ったら手動照合を待ち、同じ本体で保存済みと現在の予約を取得する", async () => {
  const latestStart = "2026-11-23T03:00:00.000Z";
  const latestEnd = "2026-11-23T04:00:00.000Z";
  commitResponse = (check) => {
    if (!check) throw new TypeError("connection lost");
    reservation = { ...movedReservation, version: 9, startAt: latestStart, endAt: latestEnd };
    return Response.json({
      ...commitMove, replayed: true,
      reservation: { ...commitMove.reservation, version: 9, startAt: latestStart, endAt: latestEnd },
    });
  };
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("保存できたか確認できていません")).toBeTruthy();
  expect(within(detail).getByText(/11:00–11:55/)).toBeTruthy();
  expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "長さを変更" }).disabled).toBe(true);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);

  fireEvent.click(within(detail).getByRole("button", { name: "確認する" }));
  expect(await within(detail).findByText("保存済みです")).toBeTruthy();
  // The replay applied version 8 and the booking is at 9 now.
  expect(within(detail).getByText("保存した後に、この予約は別の操作で変更されています。表示しているのは最新の予約です。")).toBeTruthy();
  expect(within(detail).getByText(/12:00–12:55/)).toBeTruthy();
  expect(within(detail).queryByText(/11:35–12:30/)).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);
  expect(posts()[2][1]?.body).toBe(posts()[1][1]?.body);
});

it("照合で未適用が確定したら、未保存の案内を出して最新の予約を取り直す", async () => {
  commitResponse = (check) => {
    if (!check) return new Response("<html>Gateway timeout</html>", { status: 504 });
    reservation = { ...initialReservation, version: 8, endAt: "2026-11-23T03:15:00.000Z" };
    return Response.json({ ok: false, reason: "operation_not_applied" }, { status: 409 });
  };
  renderSchedule();
  await changeStartTime();
  fireEvent.click(await screen.findByRole("button", { name: "確認する" }));

  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("保存されていません。この変更はこの後も保存されません。")).toBeTruthy();
  expect(await within(detail).findByText(/11:00–12:10/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "確認する" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);
  expect(posts()[2][1]?.body).toBe(posts()[1][1]?.body);
});

it("成功の形を満たさない応答では保存済みと表示しない", async () => {
  commitResponse = () => Response.json({ ok: true, contractVersion: "calendar-interactions-v1" });
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("保存できたか確認できていません")).toBeTruthy();
  expect(screen.getByRole("button", { name: "確認する" })).toBeTruthy();
  expect(screen.queryByText("保存済みです")).toBeNull();
  expect(screen.queryByText("予約を変更しました")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("commit が時間切れになっても、自動で再送・照合をせず手動照合を案内する", async () => {
  let timeoutReason: unknown;
  commitResponse = (_, init) => new Promise<Response>((_, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => {
      timeoutReason = signal.reason;
      reject(timeoutReason);
    }, { once: true });
  });
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });

  const now = new Date();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(now);
  await act(async () => {
    fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));
    await vi.waitFor(() => expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]));
    await vi.advanceTimersByTimeAsync(60_000);
  });

  expect(timeoutReason).toMatchObject({ name: "TimeoutError" });
  expect(within(screen.getByRole("dialog", { name: "予約詳細" })).getByText("保存できたか確認できていません")).toBeTruthy();
  expect(screen.getByRole("button", { name: "確認する" })).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("最初の commit 送信から24時間に達したら、照合を終えて最新の予約を取り直す", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(100);
  previewResponse = () => {
    clock.mockReturnValue(10_100);
    return Response.json(previewMove);
  };
  commitResponse = (check) => {
    if (!check) throw new TypeError("connection lost");
    return Response.json({ ok: false, reason: "idempotency_in_progress" }, { status: 409 });
  };
  renderSchedule();
  await changeStartTime();
  const check = await screen.findByRole<HTMLButtonElement>("button", { name: "確認する" });

  clock.mockReturnValue(86_410_099);
  fireEvent.click(check);
  await waitFor(() => expect(check.disabled).toBe(false));
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);

  reservation = movedReservation;
  clock.mockReturnValue(86_410_100);
  fireEvent(document, new Event("visibilitychange"));
  expect(screen.queryByRole("button", { name: "確認する" })).toBeNull();
  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
  expect(screen.queryByText("保存済みです")).toBeNull();
  expect(screen.queryByText("予約を変更しました")).toBeNull();
  expect(posts()).toHaveLength(3);
});

it("詳細を閉じて開き直すと、照合を引き継がず最新の予約を表示する", async () => {
  commitResponse = () => { throw new TypeError("connection lost"); };
  renderSchedule();
  await changeStartTime();
  expect(await screen.findByRole("button", { name: "確認する" })).toBeTruthy();
  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  reservation = movedReservation;
  fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));

  const reopen = await screen.findByRole("button", { name: "詳細" });
  expect(await screen.findByText("11:35–12:30")).toBeTruthy();
  fireEvent.click(reopen);
  const reopened = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(reopened).findByText(/11:35–12:30/)).toBeTruthy();
  expect(within(reopened).queryByRole("button", { name: "確認する" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

// Since T007 the new login also starts from a closed detail, on days read again with its rights (UX-26).
it("認証主体が変わると照合を破棄して詳細を閉じ、前の主体宛ての応答が届いても現在の予約を表示する", async () => {
  let respondToCheck: ((response: Response) => void) | undefined;
  commitResponse = (check) => {
    if (!check) throw new TypeError("connection lost");
    return new Promise<Response>((resolve) => { respondToCheck = resolve; });
  };
  const { client } = renderSchedule();
  await changeStartTime();
  fireEvent.click(await screen.findByRole("button", { name: "確認する" }));
  expect(respondToCheck).toBeTypeOf("function");

  adminEmail = "other-owner@example.invalid";
  reservation = { ...initialReservation, version: 10, endAt: "2026-11-23T03:30:00.000Z" };
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull());
  expect(await screen.findByText("11:00–12:25")).toBeTruthy();

  await act(async () => { respondToCheck?.(Response.json({ ...commitMove, replayed: true })); });
  expect(screen.queryByRole("button", { name: "確認する" })).toBeNull();
  expect(screen.queryByText("保存済みです")).toBeNull();
  expect(screen.queryByText("予約を変更しました")).toBeNull();
  expect(screen.getByText("11:00–12:25")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);
});

it("保存できたか確かめるまでは、詳細からカルテへ移らせず、確かめた後は移れる", async () => {
  commitResponse = (check) => {
    if (!check) throw new TypeError("connection lost");
    reservation = movedReservation;
    return Response.json({ ...commitMove, replayed: true });
  };
  renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("保存できたか確認できていません")).toBeTruthy();
  const chart = within(detail).getByRole<HTMLButtonElement>("button", {
    name: "カルテを開く", description: "保存の確認が終わるまで、カルテは開けません。",
  });
  expect(chart.disabled).toBe(true);

  fireEvent.click(within(detail).getByRole("button", { name: "確認する" }));
  expect(await within(detail).findByText("保存済みです")).toBeTruthy();
  expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "カルテを開く" }).disabled).toBe(false);
  expect(within(detail).queryByText("保存の確認が終わるまで、カルテは開けません。")).toBeNull();
});

it("画面を読み込み直した場合は、元の端末でも照合を引き継がない", async () => {
  commitResponse = () => { throw new TypeError("connection lost"); };
  const previous = renderSchedule();
  await changeStartTime();
  expect(await screen.findByRole("button", { name: "確認する" })).toBeTruthy();
  previous.unmount();

  reservation = movedReservation;
  renderSchedule();
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
  expect(within(detail).queryByRole("button", { name: "確認する" })).toBeNull();
  expect(posts()).toHaveLength(2);
});

it("commit が version_conflict を返したら、競合を知らせて最新の予約を表示する", async () => {
  commitResponse = () => {
    reservation = { ...initialReservation, version: 8, endAt: "2026-11-23T03:20:00.000Z" };
    return Response.json({ ok: false, reason: "version_conflict", version: 8, status: "confirmed" }, { status: 409 });
  };
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/他の操作で予約が更新されました/)).toBeTruthy();
  expect(announcedAlert()).toMatch(/他の操作で予約が更新されました/);
  expect(await within(detail).findByText(/11:00–12:15/)).toBeTruthy();
  expect(within(detail).queryByRole("button", { name: "確認する" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("commit が feature_disabled を返すと、保存できないことを知らせ、日時変更を止める", async () => {
  commitResponse = () => Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 });
  renderSchedule();
  await changeStartTime();

  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "開始時刻を変更" }).disabled).toBe(true);
  expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "長さを変更" }).disabled).toBe(true);
  expect(within(detail).queryByRole("button", { name: "確認する" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("送信後に切り替えがオフになっても、同じ詳細と手動照合を保持する", async () => {
  let loseCommit: (() => void) | undefined;
  commitResponse = (check) => {
    if (!check) return new Promise<Response>((_, reject) => { loseCommit = () => reject(new TypeError("connection lost")); });
    reservation = movedReservation;
    return calendarV2
      ? Response.json({ ...commitMove, replayed: true })
      : Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 });
  };
  const { client } = renderSchedule();
  await changeStartTime();
  await waitFor(() => expect(loseCommit).toBeTypeOf("function"));

  calendarV2 = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  await act(async () => { loseCommit?.(); });
  fireEvent.click(await screen.findByRole("button", { name: "確認する" }));

  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
  expect(within(detail).getByText("保存できたか確認できていません")).toBeTruthy();
  expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "長さを変更" }).disabled).toBe(true);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);

  calendarV2 = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  await waitFor(() => expect(within(detail).queryByText("現在、予約の日時を変更できません。")).toBeNull());
  expect(posts()).toHaveLength(3);
  fireEvent.click(within(detail).getByRole("button", { name: "確認する" }));

  expect(await within(detail).findByText("保存済みです")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`, `${COMMIT}?mode=check`]);
  expect(posts().slice(2).map(([, init]) => init?.body)).toEqual([posts()[1][1]?.body, posts()[1][1]?.body]);
});

it.each(["preview", "commit"] as const)("新しい %s の経路がない場合は、/me を再取得しても日時変更を停止する", async (phase) => {
  const notFound = () => new Response("Not Found", { status: 404 });
  if (phase === "preview") previewResponse = notFound;
  else commitResponse = notFound;
  const { client } = renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  if (phase === "commit") await confirmChange();

  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  const startTimeButton = within(detail).getByRole<HTMLButtonElement>("button", { name: "開始時刻を変更" });
  expect(within(detail).getByText(/11:00–11:55/)).toBeTruthy();
  expect(startTimeButton.disabled).toBe(true);
  if (phase === "commit") {
    expect(within(detail).getByText("保存できたか確認できていません")).toBeTruthy();
    expect(within(detail).getByRole("button", { name: "確認する" })).toBeTruthy();
  } else {
    expect(within(detail).queryByRole("button", { name: "確認する" })).toBeNull();
  }

  const meReads = () => fetchMock.mock.calls.filter(([url]) => new URL(url, "http://admin.test").pathname === "/api/admin/me").length;
  const meBefore = meReads();
  await act(async () => { await client.refetchQueries({ queryKey: ["auth", "me"] }); });

  expect(meReads()).toBeGreaterThan(meBefore);
  expect(screen.getByRole("dialog", { name: "予約詳細" })).toBe(detail);
  expect(within(detail).getByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(within(detail).getByText(/11:00–11:55/)).toBeTruthy();
  expect(startTimeButton.disabled).toBe(true);
  expect(posts().map(([url]) => url)).toEqual(phase === "preview" ? [PREVIEW] : [PREVIEW, COMMIT]);
});

it("続けて別の変更を保存すると、取得した版と新しい冪等キーを使う", async () => {
  const longerEnd = "2026-11-23T03:45:00.000Z";
  const afterResize = { ...afterMove, endAt: longerEnd, treatmentEndAt: "2026-11-23T03:40:00.000Z", occupancyMinutes: 70, treatmentMinutes: 65 };
  const nextFingerprint = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  previewResponse = () => Response.json(reservation.version === 7 ? previewMove : {
    ...previewMove, version: 8, intent: { kind: "resize", treatmentMinutes: 65 },
    before: afterMove, after: afterResize, previewFingerprint: nextFingerprint,
  });
  const commitFirst = commitResponse;
  commitResponse = (check) => {
    if (reservation.version === 7) return commitFirst(check);
    reservation = { ...movedReservation, version: 9, endAt: longerEnd };
    return Response.json({
      ...commitMove, operationId: "operation-2",
      change: { beforeVersion: 8, appliedVersion: 9, before: afterMove, after: afterResize },
      reservation: { ...commitMove.reservation, version: 9, endAt: longerEnd, occupancyMinutes: 70 },
    });
  };
  renderSchedule();
  await changeStartTime();
  const lengthButton = await screen.findByRole<HTMLButtonElement>("button", { name: "長さを変更" });
  await waitFor(() => expect(lengthButton.disabled).toBe(false));
  fireEvent.click(lengthButton);
  fireEvent.change(screen.getByRole("spinbutton", { name: "新しい施術時間（分）" }), { target: { value: "65" } });
  fireEvent.click(screen.getByRole("button", { name: "この長さに変更" }));
  await confirmChange();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:35–12:40/)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT]);
  const first = JSON.parse(String(posts()[1][1]?.body));
  const second = JSON.parse(String(posts()[3][1]?.body));
  expect(second).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 8, intent: { kind: "resize", treatmentMinutes: 65 },
    previewFingerprint: nextFingerprint, idempotencyKey: expect.stringMatching(calendarKeyPattern(nextFingerprint)),
  });
  expect(second.idempotencyKey.split(":")[1]).not.toBe(first.idempotencyKey.split(":")[1]);
});

it("フォームの開始時刻変更は、preview の変更前後と通知予定を確認するまで保存しない", async () => {
  previewResponse = () => Response.json({ ...previewMove, notificationPlan: { kind: "time_changed", reason: "start_changed" } });
  let finishCommit: (() => void) | undefined;
  commitResponse = () => new Promise<Response>((resolve) => {
    finishCommit = () => {
      reservation = movedReservation;
      resolve(Response.json(commitMove));
    };
  });
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();

  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  // Opaque: the detail and the form under it already take the blur DESIGN.md §3 allows.
  expect(confirm.classList.contains("surface")).toBe(true);
  expect(confirm.classList.contains("glass-modal")).toBe(false);
  expect(within(confirm).getByText("本店・席")).toBeTruthy();
  // The form only knows the start; the treatment end, its minutes and the cleaning are the preview's.
  expect(within(confirm).getByText("変更前 11月23日（月）、11:00から11:55（施術 55分・清掃 5分、枠の解放 12:00）")).toBeTruthy();
  expect(within(confirm).getByText("変更後 11月23日（月）、11:35から12:30（施術 55分・清掃 5分、枠の解放 12:35）")).toBeTruthy();
  expect(within(confirm).getByText("開始日時の変更をお客様へLINEでお知らせします。")).toBeTruthy();
  expect(within(confirm).queryByText(/承認待ちのまま/)).toBeNull();
  // The form waits behind it as entered, not pending while the change is only being confirmed.
  const time = screen.getByLabelText<HTMLInputElement>("時間");
  expect(time.value).toBe("11:35");
  expect(time.disabled).toBe(false);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);

  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));
  await waitFor(() => expect(finishCommit).toBeTypeOf("function"));
  expect(within(confirm).getByRole<HTMLButtonElement>("button", { name: "保存中…" }).disabled).toBe(true);
  expect(time.disabled).toBe(true);
  await act(async () => finishCommit?.());
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("dialog", { name: "開始時刻を変更" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it.each(["キャンセル", "Esc"])("確認を%sで閉じると、入力したままのフォームに戻り、何も保存しない", async (how) => {
  const user = userEvent.setup();
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  const cancel = within(confirm).getByRole("button", { name: "キャンセル" });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  await (how === "Esc" ? user.keyboard("{Escape}") : user.click(cancel));

  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const form = screen.getByRole("dialog", { name: "開始時刻を変更" });
  // The confirmation said this booking gets no LINE message, so the form does not promise one.
  expect(within(form).getByText("施術時間はそのままに、開始時刻を移動します。お客様へのLINE通知の有無は、保存の前の確認でお知らせします。")).toBeTruthy();
  expect(within(form).queryByText(/お客様に変更が通知されます/)).toBeNull();
  expect(within(form).getByLabelText<HTMLInputElement>("日付").value).toBe("2026-11-23");
  expect(within(form).getByLabelText<HTMLInputElement>("時間").value).toBe("11:35");
  const submit = within(form).getByRole("button", { name: "この開始時刻に変更" });
  expect(document.activeElement).toBe(submit);
  // Only the top layer closed: the detail is still open, out of the accessibility tree under the form.
  expect(screen.getByText("予約詳細", { selector: "h2" })).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);

  // Saving again checks the change again before anything is sent.
  fireEvent.click(submit);
  await confirmChange();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, PREVIEW, COMMIT]);
});

it("フォームから開いた確認は、開いた直後の Enter では保存しない", async () => {
  const user = userEvent.setup();
  renderSchedule();
  await openStartTimeForm();
  screen.getByRole("button", { name: "この開始時刻に変更" }).focus();
  await user.keyboard("{Enter}");

  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "キャンセル" }));
  await user.keyboard("{Enter}");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.getByRole("dialog", { name: "開始時刻を変更" })).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it.each(["キャンセル", "Esc"])("長さの確認を%sで閉じると、入力したままの長さのフォームの保存ボタンへ戻る", async (how) => {
  previewResize();
  const user = userEvent.setup();
  renderSchedule();
  const submit = await openForm("長さを変更");
  fireEvent.click(submit);
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  const cancel = within(confirm).getByRole("button", { name: "キャンセル" });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  await (how === "Esc" ? user.keyboard("{Escape}") : user.click(cancel));

  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const form = screen.getByRole("dialog", { name: "長さを変更" });
  expect(within(form).getByRole<HTMLInputElement>("spinbutton", { name: "新しい施術時間（分）" }).value).toBe("70");
  expect(document.activeElement).toBe(submit);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it.each([
  { name: "開始時刻を変更", held: "保存ボタン" },
  { name: "開始時刻を変更", held: "キャンセル" },
  { name: "長さを変更", held: "保存ボタン" },
  { name: "長さを変更", held: "キャンセル" },
] as const)("$name の確認の「$held」で Enter を押し続けても、開いた確認を閉じず、閉じた確認を開き直さない", async ({ name, held }) => {
  if (name === "長さを変更") previewResize();
  const user = userEvent.setup();
  renderSchedule();
  const submit = await openForm(name);
  if (held === "キャンセル") {
    fireEvent.click(submit);
    const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
    await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "キャンセル" })));
  } else {
    submit.focus();
  }
  await user.keyboard("{Enter>12/}");

  await waitFor(() => expect(screen.queryByText("変更中...")).toBeNull());
  if (held === "キャンセル") {
    // That press cancelled and gave focus back to the submit, where its repeats do nothing.
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(submit);
  } else {
    // That press opened the confirmation; its repeats then land on its キャンセル, which stays as it is.
    const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "キャンセル" }));
  }
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it.each(["開始時刻を変更", "長さを変更"] as const)("%s のフォームのキャンセルで Enter を押し続けても、閉じたフォームを開き直さない", async (name) => {
  const user = userEvent.setup();
  renderSchedule();
  await openForm(name);
  within(screen.getByRole("dialog", { name })).getByRole("button", { name: "キャンセル" }).focus();
  // The closed form gives focus back to the detail's button that opened it, where the key repeats.
  await user.keyboard("{Enter>8/}");

  await waitFor(() => expect(screen.queryByRole("dialog", { name })).toBeNull());
  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  expect(document.activeElement).toBe(within(detail).getByRole("button", { name }));
  expect(posts()).toHaveLength(0);
});

it.each([
  { path: "drag", status: "pending_approval", plan: { kind: "none", reason: "pending_approval" }, line: "承認待ちの予約のため、お客様へのLINE通知はありません。" },
  { path: "drag", status: "confirmed", plan: { kind: "none", reason: "no_line_identity" }, line: "この予約はLINEと紐付いていないため、お客様へのLINE通知はありません。必要に応じて、変更をお客様へお伝えください。" },
  { path: "form", status: "pending_approval", plan: { kind: "none", reason: "pending_approval" }, line: "承認待ちの予約のため、お客様へのLINE通知はありません。" },
  { path: "form", status: "confirmed", plan: { kind: "none", reason: "no_line_identity" }, line: "この予約はLINEと紐付いていないため、お客様へのLINE通知はありません。必要に応じて、変更をお客様へお伝えください。" },
])("$path の確認は、preview の通知予定の理由 $plan.reason を示す", async ({ path, status, plan, line }) => {
  reservation = { ...initialReservation, status };
  const drag = path === "drag";
  const startAt = drag ? "2026-11-23T02:30:00.000Z" : MOVED_START;
  previewResponse = () => Response.json({
    ...previewMove, version: drag ? 4 : 7, intent: { kind: "move", startAt }, status, notificationPlan: plan,
  });
  renderSchedule();
  if (drag) {
    const { booking } = await openTimeGrid();
    pointer("pointerDown", booking, 250);
    pointer("pointerMove", booking, 274);
    pointer("pointerUp", booking, 274);
  } else {
    await openStartTimeForm();
    saveStartTime();
  }

  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(within(confirm).getByText(line)).toBeTruthy();
  const staysPending = within(confirm).queryByText("この変更では承認されず、承認待ちのままです。");
  expect(staysPending !== null).toBe(status === "pending_approval");
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it.each([
  { label: "通知予定の理由が文字列でない", extra: { notificationPlan: { kind: "none", reason: 5 } } },
  { label: "承認状態がない", extra: { status: undefined } },
])("preview の$labelときは確認を開かず、保存もしない", async ({ extra }) => {
  previewResponse = () => Response.json({ ...previewMove, ...extra });
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("日時を変更できませんでした。時間をおいて再度お試しください。")).toBeTruthy();
  expect(announcedAlert()).toBe("日時を変更できませんでした。時間をおいて再度お試しください。");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it("フォームを閉じると、そのフォームを開いた詳細のボタンへフォーカスを戻す", async () => {
  renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  // The saved detail is refetched first, which disables the button until it is done.
  await waitFor(() => expect(document.activeElement).toBe(within(detail).getByRole("button", { name: "開始時刻を変更" })));

  const lengthButton = within(detail).getByRole("button", { name: "長さを変更" });
  fireEvent.click(lengthButton);
  fireEvent.click(within(screen.getByRole("dialog", { name: "長さを変更" })).getByRole("button", { name: "キャンセル" }));
  await waitFor(() => expect(document.activeElement).toBe(lengthButton));
});

it("保存後の取り直しの間に詳細の別の場所へ移ったら、フォームを開いたボタンへフォーカスを奪わない", async () => {
  let releaseDetail: (() => void) | undefined;
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  // Hold the one refetch of the detail that follows the save.
  detailResponse = () => {
    detailResponse = () => Response.json({ ok: true, reservation });
    return new Promise<Response>((resolve) => {
      releaseDetail = () => resolve(Response.json({ ok: true, reservation }));
    });
  };
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  await waitFor(() => expect(releaseDetail).toBeTypeOf("function"));
  const chart = within(detail).getByRole("button", { name: "カルテを開く" });
  chart.focus();
  await act(async () => releaseDetail?.());

  const opener = within(detail).getByRole<HTMLButtonElement>("button", { name: "開始時刻を変更" });
  await waitFor(() => expect(opener.disabled).toBe(false));
  expect(document.activeElement).toBe(chart);
});

it("フォームを開いている間に予約の状態が変わり、フォームを開いたボタンが消えたら、フォームを閉じると詳細へフォーカスを移す", async () => {
  // Checked in by someone else meanwhile: the detail read again after the turn-down has no change buttons.
  previewResponse = () => {
    reservation = { ...initialReservation, status: "checked_in" };
    return Response.json({ ok: false, reason: "slot_unavailable" }, { status: 409 });
  };
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  const form = screen.getByRole("dialog", { name: "開始時刻を変更" });
  expect(await within(form).findByText("選択した時間帯は既に埋まっています。別の時間を選んでください。")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("button", { name: "開始時刻を変更", hidden: true })).toBeNull());

  // The detail has its own キャンセル for a checked-in booking.
  fireEvent.click(within(form).getByRole("button", { name: "キャンセル" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  await waitFor(() => expect(document.activeElement).toBe(detail));
});

it("確認中に切り替えがオフになったら、確認とフォームを閉じて保存しない", async () => {
  const afterResize = { ...afterMove, endAt: "2026-11-23T03:45:00.000Z", treatmentEndAt: "2026-11-23T03:40:00.000Z", occupancyMinutes: 70, treatmentMinutes: 65 };
  previewResponse = () => Response.json(reservation.version === 7 ? previewMove : {
    ...previewMove, version: 8, intent: { kind: "resize", treatmentMinutes: 65 }, before: afterMove, after: afterResize,
    notificationPlan: { kind: "none", reason: "start_unchanged" },
  });
  const { client } = renderSchedule();
  // A form's saved change keeps the new calendar until its detail closes, so the switch reaches it.
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  const lengthButton = within(detail).getByRole<HTMLButtonElement>("button", { name: "長さを変更" });
  await waitFor(() => expect(lengthButton.disabled).toBe(false));
  fireEvent.click(lengthButton);
  fireEvent.change(screen.getByRole("spinbutton", { name: "新しい施術時間（分）" }), { target: { value: "65" } });
  fireEvent.click(screen.getByRole("button", { name: "この長さに変更" }));
  expect(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).toBeTruthy();

  calendarV2 = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });

  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.queryByRole("dialog", { name: "長さを変更" })).toBeNull();
  const current = screen.getByRole("dialog", { name: "予約詳細" });
  expect(within(current).getByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(within(current).getByRole<HTMLButtonElement>("button", { name: "長さを変更" }).disabled).toBe(true);
  // Its opener is disabled now, so focus stays in the detail.
  await waitFor(() => expect(document.activeElement).toBe(current));
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it("フォームの確認を開いたまま表示する日が変わっても、確認と詳細の結果を消さない", async () => {
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });

  // Left on today past JST midnight: the shown day changes with nothing pressed.
  wake("2026-11-23T15:00:10.000Z");
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, hidden: true }).textContent).toBe("11/24（火）"));
  expect(screen.getByRole("alertdialog", { name: "予約の変更を確認" })).toBe(confirm);

  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  wake("2026-11-24T15:00:10.000Z");
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, hidden: true }).textContent).toBe("11/25（水）"));
  expect(within(detail).getByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("フォームから保存すると、詳細に「予約を変更しました」と LINE・Google の状況を分けて示し、ページの通知欄で読み上げる", async () => {
  googleCalendarId = "store-calendar@example.invalid";
  previewResponse = () => Response.json({ ...previewMove, notificationPlan: { kind: "time_changed", reason: "start_changed" } });
  commitResponse = () => {
    reservation = movedReservation;
    return Response.json({
      ...commitMove,
      effects: {
        notification: { kind: "time_changed", reason: "start_changed", jobId: "notice-job", status: "queued" },
        calendar: { kind: "enqueue_upsert", jobId: "calendar-job", status: "queued" },
      },
    });
  };
  const lines = ["予約を変更しました", "お客様へのLINE通知は送信待ちです。", "Googleカレンダーへの反映待ちです。"];
  renderSchedule();
  const opensDetail = await screen.findByRole("button", { name: "詳細" });
  // INT-12-05: the page's region is there before the detail, its form and the confirmation open over it.
  const region = document.querySelector<HTMLElement>('[data-calendar-feedback] [aria-live="polite"]');
  expect(region?.getAttribute("role")).toBe("status");
  expect(region?.textContent).toBe("");
  fireEvent.click(opensDetail);
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  // The page's region is the only one: one in the detail would keep it exposed under the layers.
  expect(detail.querySelector("[aria-live]")).toBeNull();
  fireEvent.click(await within(detail).findByRole("button", { name: "開始時刻を変更" }));
  expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull();
  fireEvent.change(screen.getByLabelText("時間"), { target: { value: "11:35" } });
  saveStartTime();
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  // The layers hide the whole detail but leave the page's region exposed.
  expect(detail.closest('[aria-hidden="true"]')).toBeTruthy();
  expect(region?.closest('[aria-hidden="true"]')).toBeNull();
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));

  await waitFor(() => expect(Array.from(region?.children ?? [], (line) => line.textContent)).toEqual(lines));
  expect(document.querySelector('[data-calendar-feedback] [aria-live="polite"]')).toBe(region);
  for (const line of lines) expect(within(detail).getByText(line)).toBeTruthy();
  // A notice or sync still to run is not a failed change (contract §7).
  expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("ドラッグの保存は予定表の上の通知欄で伝え、LINE 通知がない理由を示し、Google 連携のない店舗では Google に触れない", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const endAt = "2026-11-23T03:30:00.000Z";
  const after = { startAt, endAt, treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  commitResponse = () => Response.json({
    ...commitMove, change: { beforeVersion: 4, appliedVersion: 5, before, after },
    reservation: { ...commitMove.reservation, version: 5, startAt, endAt },
  });
  renderSchedule();
  const { booking } = await openTimeGrid();
  const region = document.querySelector<HTMLElement>('[data-calendar-feedback] [aria-live="polite"]');
  expect(region?.textContent).toBe("");
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(screen.queryByRole("button", { name: new RegExp(`^${CUSTOMER}、`) })).toBeNull();
  expect(region?.closest('[aria-hidden="true"]')).toBeNull();
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));

  await waitFor(() => expect(Array.from(region?.children ?? [], (line) => line.textContent)).toEqual([
    "予約を変更しました", "この予約はLINEと紐付いていないため、お客様へのLINE通知はありません。必要に応じて、変更をお客様へお伝えください。",
  ]));
  expect(document.querySelector('[data-calendar-feedback] [aria-live="polite"]')).toBe(region);
  // The store has no Google calendar: its sync job is never picked up, so it is not called pending.
  expect(screen.queryByText(/^Googleカレンダー/)).toBeNull();

  // The result was the shown day's: another day takes it off the grid.
  const feedback = region?.closest<HTMLElement>("[data-calendar-feedback]");
  expect(feedback?.classList.contains("sr-only")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "次の日" }));
  await waitFor(() => expect(region?.textContent).toBe(""));
  expect(feedback?.classList.contains("sr-only")).toBe(true);
});

it("確認するで保存を確かめたときは「保存済みです」とし、送れなかった通知と反映できなかった同期を示す", async () => {
  googleCalendarId = "store-calendar@example.invalid";
  previewResponse = () => Response.json({ ...previewMove, notificationPlan: { kind: "time_changed", reason: "start_changed" } });
  commitResponse = (check) => {
    if (!check) throw new TypeError("connection lost");
    reservation = movedReservation;
    return Response.json({
      ...commitMove, replayed: true,
      effects: {
        notification: { kind: "time_changed", reason: "start_changed", jobId: "notice-job", status: "dead" },
        calendar: { kind: "enqueue_upsert", jobId: "calendar-job", status: "failed" },
      },
    });
  };
  renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  fireEvent.click(await within(detail).findByRole("button", { name: "確認する" }));

  expect(await within(detail).findByText("保存済みです")).toBeTruthy();
  expect(within(detail).getByText("お客様へのLINE通知を送れませんでした。変更をお客様へお伝えください。")).toBeTruthy();
  expect(within(detail).getByText("Googleカレンダーへ反映できませんでした。")).toBeTruthy();
  expect(within(detail).queryByText("予約を変更しました")).toBeNull();
  // The booking is saved; the notice and the sync failed on their own (contract §7).
  expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);
});

it.each([
  { label: "効果がない", effects: undefined },
  { label: "効果が文字列", effects: "queued" },
  { label: "通知と同期の種類が違う", effects: { notification: { kind: "sent", status: "queued" }, calendar: { kind: "upsert", status: "queued" } } },
  { label: "ジョブの状態が読めない", effects: { notification: { kind: "time_changed", status: 1 }, calendar: { kind: "enqueue_upsert", status: "lost" } } },
])("$label成功も保存の成功として示し、通知と同期の行だけを省く", async ({ effects }) => {
  googleCalendarId = "store-calendar@example.invalid";
  commitResponse = () => {
    reservation = movedReservation;
    return Response.json({ ...commitMove, effects });
  };
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  expect(within(detail).queryByText(/^お客様へのLINE通知/)).toBeNull();
  expect(within(detail).queryByText(/^Googleカレンダー/)).toBeNull();
  expect(within(detail).queryByRole("button", { name: "確認する" })).toBeNull();
  expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
});

it.each([
  { reason: "slot_unavailable", status: 409, text: "選択した時間帯は既に埋まっています。別の時間を選んでください。" },
  { reason: "customer_time_conflict", status: 409, text: "同じ時間帯に既に予約があります。このお客様の別の予約と重ならない時間を選んでください。" },
  { reason: "outside_business_hours", status: 400, text: "営業時間外の時間帯です。清掃を含めて営業時間内に収まる時間を選んでください。" },
  { reason: "store_closed", status: 400, text: "休業日のため処理できません。営業している日時を選んでください。" },
  { reason: "invalid_time", status: 400, text: "日時が正しくありません。これから先の時刻を5分単位で選んでください。" },
  { reason: "invalid_request", status: 400, text: "入力内容に誤りがあります。施術時間を変えた場合は5〜235分の5分刻みで選び、もう一度操作してください。" },
])("commit が $reason で拒否したら、理由と次の操作を入力したままのフォームに示し、照合へ進まない", async ({ reason, status, text }) => {
  commitResponse = () => Response.json({ ok: false, reason }, { status });
  renderSchedule();
  await changeStartTime();

  // Contract §5: back where another time can be chosen, with what was entered.
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const form = screen.getByRole("dialog", { name: "開始時刻を変更" });
  expect(await within(form).findByText(text)).toBeTruthy();
  expect(announcedAlert()).toBe(text);
  expect(within(form).getByLabelText<HTMLInputElement>("時間").value).toBe("11:35");
  const submit = within(form).getByRole("button", { name: "この開始時刻に変更" });
  await waitFor(() => expect(document.activeElement).toBe(submit));
  expect(screen.queryByRole("button", { name: "確認する", hidden: true })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);

  // Saving again checks the choice again before anything is sent.
  fireEvent.click(submit);
  expect(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).toBeTruthy();
  expect(screen.queryByText(text)).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it.each([
  { reason: "invalid_transition", status: 409, text: "この操作は現在の状態では実行できません。予約の状態が変わった可能性があります。最新の予約をご確認ください。" },
  { reason: "forbidden", status: 403, text: "権限がありません。この予約の変更が必要な場合は、管理者にご相談ください。" },
  { reason: "not_found", status: 404, text: "対象が見つかりません。予約が削除された可能性があります。最新の予約をご確認ください。" },
])("commit が $reason で拒否したら、理由と次の操作を詳細に示し、フォームを閉じて照合へ進まない", async ({ reason, status, text }) => {
  commitResponse = () => Response.json({ ok: false, reason }, { status });
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(text)).toBeTruthy();
  expect(announcedAlert()).toBe(text);
  expect(within(detail).queryByRole("button", { name: "確認する" })).toBeNull();
  expect(screen.queryByRole("dialog", { name: "開始時刻を変更" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it.each([
  { name: "開始時刻を変更", reason: "slot_unavailable", status: 409, text: "選択した時間帯は既に埋まっています。別の時間を選んでください。" },
  { name: "長さを変更", reason: "invalid_request", status: 400, text: "入力内容に誤りがあります。施術時間を変えた場合は5〜235分の5分刻みで選び、もう一度操作してください。" },
] as const)("$name の preview が $reason で拒否したら、フォームを開いたまま理由を示し、次に開くフォームには持ち越さない", async ({ name, reason, status, text }) => {
  let reply: (() => void) | undefined;
  previewResponse = () => new Promise<Response>((resolve) => { reply = () => resolve(Response.json({ ok: false, reason }, { status })); });
  const user = userEvent.setup();
  renderSchedule();
  const submit = await openForm(name);
  const form = screen.getByRole("dialog", { name });
  await user.click(submit);
  await waitFor(() => expect(reply).toBeTypeOf("function"));
  // A browser takes focus off the submit that the check disables; jsdom keeps it there, so it
  // is moved to the form here.
  form.focus();
  await act(async () => reply?.());

  expect(await within(form).findByText(text)).toBeTruthy();
  expect(announcedAlert()).toBe(text);
  await waitFor(() => expect(document.activeElement).toBe(submit));
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);

  // The other form, and this one opened again, start without it.
  await user.click(within(form).getByRole("button", { name: "キャンセル" }));
  for (const next of [name === "開始時刻を変更" ? "長さを変更" : "開始時刻を変更", name]) {
    const opener = within(await screen.findByRole("dialog", { name: "予約詳細" })).getByRole<HTMLButtonElement>("button", { name: next });
    await waitFor(() => expect(opener.disabled).toBe(false));
    fireEvent.click(opener);
    const opened = screen.getByRole("dialog", { name: next });
    expect(within(opened).queryByText(text)).toBeNull();
    expect(announcedAlert()).toBeUndefined();
    fireEvent.click(within(opened).getByRole("button", { name: "キャンセル" }));
  }
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

it.each([
  { name: "開始時刻を変更", reason: "slot_unavailable", status: 409, text: "選択した時間帯は既に埋まっています。別の時間を選んでください。", other: "12:00", sent: "11:35" },
  { name: "長さを変更", reason: "outside_business_hours", status: 400, text: "営業時間外の時間帯です。清掃を含めて営業時間内に収まる時間を選んでください。", other: "65", sent: "70" },
] as const)("$name のフォームで拒否された値を変えると、その理由をフォームに出さず、送った値に戻すとまた示す", async ({ name, reason, status, text, other, sent }) => {
  previewResponse = () => Response.json({ ok: false, reason }, { status });
  renderSchedule();
  fireEvent.click(await openForm(name));
  const form = screen.getByRole("dialog", { name });
  expect(await within(form).findByText(text)).toBeTruthy();

  const input = name === "開始時刻を変更"
    ? within(form).getByLabelText("時間")
    : within(form).getByRole("spinbutton", { name: "新しい施術時間（分）" });
  fireEvent.change(input, { target: { value: other } });
  expect(within(form).queryByText(text)).toBeNull();
  fireEvent.change(input, { target: { value: sent } });
  expect(within(form).getByText(text)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);
});

// Two previews and a commit through the real hook: past the 5 s default when the whole suite loads the machine.
it("最初の commit が preview_stale なら、同じ変更を同じ版で preview し直し、新しい確認で押すまで保存しない", async () => {
  const freshFingerprint = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
  let previews = 0;
  previewResponse = () => Response.json(++previews === 1 ? previewMove : {
    ...previewMove, notificationPlan: { kind: "time_changed", reason: "start_changed" }, previewFingerprint: freshFingerprint,
  });
  let commits = 0;
  commitResponse = () => {
    if (++commits === 1) return Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
    reservation = movedReservation;
    return Response.json(commitMove);
  };
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  await confirmChange();

  expect(await screen.findByText("保存の前に予約の条件が変わりました。新しい内容を確かめてから、もう一度保存してください。")).toBeTruthy();
  const confirm = screen.getByRole("alertdialog", { name: "予約の変更を確認" });
  expect(within(confirm).getByText("開始日時の変更をお客様へLINEでお知らせします。")).toBeTruthy();
  // A new confirmation: it opens on キャンセル, and only a new press saves (INT-09-10).
  await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "キャンセル" })));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
  expect(JSON.parse(String(posts()[2][1]?.body))).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 7, intent: { kind: "move", startAt: MOVED_START },
  });
  // The form waits behind it as entered.
  expect(screen.getByLabelText<HTMLInputElement>("時間").value).toBe("11:35");

  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT]);
  const first = JSON.parse(String(posts()[1][1]?.body));
  const second = JSON.parse(String(posts()[3][1]?.body));
  expect(second).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 7, intent: { kind: "move", startAt: MOVED_START },
    previewFingerprint: freshFingerprint, idempotencyKey: expect.stringMatching(calendarKeyPattern(freshFingerprint)),
  });
  expect(second.idempotencyKey.split(":")[1]).not.toBe(first.idempotencyKey.split(":")[1]);
}, 20_000);

// Two previews and a commit through the real hook: past the 5 s default when the whole suite loads the machine.
it("ドラッグの最初の commit が preview_stale なら、同じ変更を同じ版で preview し直し、新しい確認で新しいキーを使う", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const endAt = "2026-11-23T03:30:00.000Z";
  const after = { startAt, endAt, treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  const freshFingerprint = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
  let previews = 0;
  previewResponse = () => Response.json({
    ...previewMove, version: 4, intent: { kind: "move", startAt }, after,
    previewFingerprint: ++previews === 1 ? FINGERPRINT : freshFingerprint,
  });
  let commits = 0;
  commitResponse = () => {
    if (++commits === 1) return Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
    return Response.json({
      ...commitMove, change: { beforeVersion: 4, appliedVersion: 5, before, after },
      reservation: { ...commitMove.reservation, version: 5, startAt, endAt },
    });
  };
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  fireEvent.click(within(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).getByRole("button", { name: "変更を保存" }));

  expect(await screen.findByText("保存の前に予約の条件が変わりました。新しい内容を確かめてから、もう一度保存してください。")).toBeTruthy();
  const confirm = screen.getByRole("alertdialog", { name: "予約の変更を確認" });
  // A new confirmation: it opens on キャンセル, and only a new press saves (INT-09-10).
  await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "キャンセル" })));
  const request = { contractVersion: "calendar-interactions-v1", expectedVersion: 4, intent: { kind: "move", startAt } };
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
  expect(JSON.parse(String(posts()[2][1]?.body))).toEqual(request);

  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));
  expect(await screen.findByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT]);
  const first = JSON.parse(String(posts()[1][1]?.body));
  const second = JSON.parse(String(posts()[3][1]?.body));
  expect(second).toEqual({
    ...request, previewFingerprint: freshFingerprint, idempotencyKey: expect.stringMatching(calendarKeyPattern(freshFingerprint)),
  });
  expect(second.idempotencyKey.split(":")[1]).not.toBe(first.idempotencyKey.split(":")[1]);
}, 20_000);

it("前の確認が閉じるアニメーションの途中で preview_stale の新しい確認が開いても、キャンセルにフォーカスを移す", async () => {
  const originalGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
    const real = originalGetComputedStyle(element, pseudo);
    if (!(element instanceof Element) || !element.hasAttribute("data-state")) return real;
    return new Proxy(real, {
      get(target, property) {
        if (property === "animationName") return element.getAttribute("data-state") === "closed" ? "dialog-exit" : "none";
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
  let previews = 0;
  previewResponse = () => Response.json(++previews === 1 ? previewMove : {
    ...previewMove, previewFingerprint: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  });
  let finishCommit: (() => void) | undefined;
  commitResponse = () => new Promise<Response>((resolve) => {
    finishCommit = () => resolve(Response.json({ ok: false, reason: "preview_stale" }, { status: 409 }));
  });
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  const firstConfirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  fireEvent.click(within(firstConfirm).getByRole("button", { name: "変更を保存" }));
  await waitFor(() => expect(finishCommit).toBeTypeOf("function"));
  // While the commit is in flight, the browser's focus fixup drops focus off the disabled button onto <body>.
  await waitFor(() => expect(document.activeElement).toBe(document.body));
  await act(async () => finishCommit?.());

  expect(await screen.findByText("保存の前に予約の条件が変わりました。新しい内容を確かめてから、もう一度保存してください。")).toBeTruthy();
  const confirm = screen.getByRole("alertdialog", { name: "予約の変更を確認" });
  await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "キャンセル" })));
});

it("最初の commit が preview_stale で、preview し直すと version_conflict なら、競合を知らせてフォームを閉じる", async () => {
  let previews = 0;
  previewResponse = () => (++previews === 1
    ? Response.json(previewMove)
    : Response.json({ ok: false, reason: "version_conflict", version: 8, status: "confirmed" }, { status: 409 }));
  commitResponse = () => Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
  renderSchedule();
  await changeStartTime();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("他の操作で予約が更新されました。最新の予約をご確認ください。")).toBeTruthy();
  expect(announcedAlert()).toBe("他の操作で予約が更新されました。最新の予約をご確認ください。");
  expect(screen.queryByRole("dialog", { name: "開始時刻を変更" })).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it("フォームの最初の commit が preview_stale で、確かめ直した確認を開いている間に切り替えがオフになったら、保存されていないと示す", async () => {
  commitResponse = () => Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
  const { client } = renderSchedule();
  // A form's commit keeps the new calendar until its detail closes, so the switch reaches it.
  await changeStartTime();
  expect(await screen.findByText("保存の前に予約の条件が変わりました。新しい内容を確かめてから、もう一度保存してください。")).toBeTruthy();
  const reads = detailReads();

  calendarV2 = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });

  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  await expectFormNotSaved();
  await waitFor(() => expect(detailReads()).toBeGreaterThan(reads));
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it("最初の commit が preview_stale で、preview し直すと切り替えがオフで断られたら、保存されていないと示す", async () => {
  let previews = 0;
  previewResponse = () => (++previews === 1
    ? Response.json(previewMove)
    : Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 }));
  commitResponse = () => Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
  renderSchedule();
  await changeStartTime();

  await expectFormNotSaved();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it.each([
  { when: "最初の commit の応答を待つ間", heldPost: 2, posted: [PREVIEW, COMMIT] },
  { when: "preview_stale の後に preview し直す間", heldPost: 3, posted: [PREVIEW, COMMIT, PREVIEW] },
])("$when に切り替えがオフになり、preview_stale の変更を確かめ直せないときは、保存されていないと示す", async ({ heldPost, posted }) => {
  let release: (() => void) | undefined;
  const held = (response: Response) => (posts().length === heldPost
    ? new Promise<Response>((resolve) => { release = () => resolve(response); })
    : response);
  previewResponse = () => held(Response.json(previewMove));
  commitResponse = () => held(Response.json({ ok: false, reason: "preview_stale" }, { status: 409 }));
  const { client } = renderSchedule();
  await changeStartTime();
  await waitFor(() => expect(release).toBeTypeOf("function"));
  // The form's commit keeps the new calendar until its detail closes, so the switch reaches it.
  calendarV2 = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  const reads = detailReads();
  await act(async () => release?.());

  await expectFormNotSaved();
  // The booking changed before the save: the detail is read again.
  await waitFor(() => expect(detailReads()).toBeGreaterThan(reads));
  expect(posts().map(([url]) => url)).toEqual(posted);
});

it("ドラッグの最初の commit が preview_stale で、確かめ直す間に表示する日を変えたら、保存されていないと示す", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const after = { startAt, endAt: "2026-11-23T03:30:00.000Z", treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  const proposed = { ...previewMove, version: 4, intent: { kind: "move", startAt }, after };
  let release: (() => void) | undefined;
  let previews = 0;
  previewResponse = () => (++previews === 1
    ? Response.json(proposed)
    : new Promise<Response>((resolve) => { release = () => resolve(Response.json(proposed)); }));
  commitResponse = () => Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  fireEvent.click(within(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).getByRole("button", { name: "変更を保存" }));
  await waitFor(() => expect(release).toBeTypeOf("function"));
  // No confirmation is open while the change is checked again, so the bar's buttons work.
  fireEvent.click(screen.getByRole("button", { name: "次の日" }));

  expect(await screen.findByText(NOT_SAVED)).toBeTruthy();
  expect(announcedAlert()).toBe(NOT_SAVED);
  // The check that answers late opens nothing.
  await act(async () => release?.());
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.getByText(NOT_SAVED)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

/** A drop whose first commit is turned down as stale, up to the confirmation that asks again. */
async function staleDropConfirmation() {
  const startAt = "2026-11-23T02:30:00.000Z";
  const after = { startAt, endAt: "2026-11-23T03:30:00.000Z", treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  commitResponse = () => Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  await confirmChange();
  expect(await screen.findByText("保存の前に予約の条件が変わりました。新しい内容を確かめてから、もう一度保存してください。")).toBeTruthy();
  return screen.getByRole("alertdialog", { name: "予約の変更を確認" });
}

it("ドラッグの最初の commit が preview_stale で、確かめ直した確認を開いている間に表示する日が変わったら、保存されていないと示す", async () => {
  await staleDropConfirmation();

  // Left on today past JST midnight: the shown day changes with nothing pressed, and closes the drop's confirmation.
  wake("2026-11-23T15:00:10.000Z");
  expect(await screen.findByText(NOT_SAVED)).toBeTruthy();
  expect(announcedAlert()).toBe(NOT_SAVED);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it("ドラッグの最初の commit が preview_stale で、確かめ直した確認を自分でキャンセルしたら、保存されていないとは示さない", async () => {
  const confirm = await staleDropConfirmation();
  fireEvent.click(within(confirm).getByRole("button", { name: "キャンセル" }));

  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(screen.queryByText(NOT_SAVED)).toBeNull();
  expect(announcedAlert()).toBeUndefined();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it("ドラッグの保存の結果が分からないときも、前からあるページの通知欄で読み上げ、確認するは詳細の1つだけにする", async () => {
  const startAt = "2026-11-23T02:30:00.000Z";
  const after = { startAt, endAt: "2026-11-23T03:30:00.000Z", treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  commitResponse = () => { throw new TypeError("connection lost"); };
  renderSchedule();
  const { booking } = await openTimeGrid();
  const region = document.querySelector<HTMLElement>('[data-calendar-feedback] [aria-live="polite"]');
  expect(region?.textContent).toBe("");
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  fireEvent.click(within(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).getByRole("button", { name: "変更を保存" }));

  // INT-12-05: the result changes a region that was there before, not one that arrives with it.
  await waitFor(() => expect(region?.textContent).toBe("保存できたか確認できていません"));
  expect(document.querySelector('[data-calendar-feedback] [aria-live="polite"]')).toBe(region);
  // The detail that the result opens shows it and holds the only 確認する.
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(region?.closest('[aria-hidden="true"]')).toBeNull();
  expect(detail.querySelector("[aria-live]")).toBeNull();
  expect(within(detail).getByText("保存できたか確認できていません")).toBeTruthy();
  const checks = screen.getAllByRole("button", { name: "確認する", hidden: true });
  expect(checks).toHaveLength(1);
  expect(detail.contains(checks[0])).toBe(true);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it.each([
  { reason: "version_conflict", status: 409, text: "他の操作で予約が更新されました。最新の予約をご確認ください。" },
  { reason: "slot_unavailable", status: 409, text: "選択した時間帯は既に埋まっています。別の時間を選んでください。" },
])("フォームの保存が $reason で拒否されたら、閉じていく確認の下ではなく、ページの通知欄から理由を読み上げる", async ({ reason, status, text }) => {
  commitResponse = () => Response.json(
    { ok: false, reason, ...(reason === "version_conflict" ? { version: 8, status: "confirmed" } : {}) }, { status },
  );
  renderSchedule();
  await openStartTimeForm();
  saveStartTime();
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  // An alert is read out as it arrives, so record where each copy of the reason arrives.
  const arrivals: Array<{ alert: boolean; page: boolean; hidden: boolean }> = [];
  const observer = new MutationObserver((records) => {
    for (const node of records.flatMap((record) => Array.from(record.addedNodes))) {
      if (!(node instanceof HTMLElement) || node.textContent !== text) continue;
      arrivals.push({
        alert: node.getAttribute("role") === "alert",
        page: node.closest("[data-calendar-feedback]") !== null,
        hidden: node.closest('[aria-hidden="true"]') !== null,
      });
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を保存" }));
  await waitFor(() => expect(announcedAlert()).toBe(text));
  observer.disconnect();

  // The one alert is the page's, added where the closing confirmation hides nothing. The detail
  // and the form show the reason only: a modal hides them until its closing animation ends.
  expect(arrivals.filter((arrival) => arrival.alert)).toEqual([{ alert: true, page: true, hidden: false }]);
  expect(arrivals.some((arrival) => !arrival.page)).toBe(true);
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

// T013 「変更を戻す」. The form's move saves as operation-1 at version 8 (commitMove); its Undo at 9.
const UNDO_FINGERPRINT = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
const VERSION_MOVED = "この後に予約が変更されたため、変更を戻せません。最新の予約をご確認ください。";
const CHOOSE_AGAIN = "必要な場合は「開始時刻を変更」「長さを変更」から選び直してください。";
const NOT_APPLIED = "保存されていません。この変更はこの後も保存されません。";
const undoOf = (inverseOfOperationId: string) => ({ kind: "undo", inverseOfOperationId });
const previewUndo = {
  ...previewMove, version: 8, intent: undoOf("operation-1"), before: afterMove, after: before, previewFingerprint: UNDO_FINGERPRINT,
};
const commitUndo = {
  ...commitMove, operationId: "operation-undo",
  change: { beforeVersion: 8, appliedVersion: 9, before: afterMove, after: before },
  reservation: { ...commitMove.reservation, version: 9, startAt: START, endAt: END },
};

function sentBody(init?: RequestInit): { expectedVersion: number; intent: { kind: string } } {
  return JSON.parse(String(init?.body));
}

function postedBody(index: number) {
  return JSON.parse(String(posts()[index][1]?.body));
}

/** The form's move saves as operation-1; an Undo previews at the version it was sent and commits as given. */
function answerUndo(undoCommit: (check: boolean) => Response | Promise<Response> = () => {
  reservation = { ...initialReservation, version: 9 };
  return Response.json(commitUndo);
}) {
  previewResponse = (init) => {
    const { expectedVersion, intent } = sentBody(init);
    return Response.json(intent.kind === "undo" ? { ...previewUndo, version: expectedVersion, intent } : previewMove);
  };
  commitResponse = (check, init) => {
    if (sentBody(init).intent.kind === "undo") return undoCommit(check);
    reservation = movedReservation;
    return Response.json(commitMove);
  };
}

/** Presses the open detail's 変更を戻す once it can be pressed. */
async function pressUndoInDetail() {
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  const undo = await within(detail).findByRole<HTMLButtonElement>("button", { name: "変更を戻す" });
  await waitFor(() => expect(undo.disabled).toBe(false));
  fireEvent.click(undo);
}

async function undoFromDetail() {
  await pressUndoInDetail();
  return await screen.findByRole("alertdialog", { name: "変更を戻す" });
}

it("フォームで保存した変更は、詳細を閉じて開き直しても詳細の「変更を戻す」から、適用した版と新しいキーで戻す（INT-09-15・16、INT-14-T23・T24）", async () => {
  answerUndo();
  renderSchedule();
  await changeStartTime();
  const saved = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(saved).findByText("予約を変更しました")).toBeTruthy();
  fireEvent.click(within(saved).getByRole("button", { name: "閉じる" }));
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }));

  const confirm = await undoFromDetail();
  // It opens on its キャンセル (INT-09-10) and shows the preview's times: now, and once put back.
  expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "キャンセル" }));
  expect(within(confirm).getByText("今 11月23日（月）、11:35から12:30（施術 55分・清掃 5分、枠の解放 12:35）")).toBeTruthy();
  expect(within(confirm).getByText("戻した後 11月23日（月）、11:00から11:55（施術 55分・清掃 5分、枠の解放 12:00）")).toBeTruthy();
  const preview = { contractVersion: "calendar-interactions-v1", expectedVersion: 8, intent: undoOf("operation-1") };
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
  expect(postedBody(2)).toEqual(preview);
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を戻す" }));

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("変更を戻しました")).toBeTruthy();
  expect(await within(detail).findByText(/11:00–11:55/)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT]);
  expect(postedBody(3)).toEqual({
    ...preview, previewFingerprint: UNDO_FINGERPRINT, idempotencyKey: expect.stringMatching(calendarKeyPattern(UNDO_FINGERPRINT)),
  });
  // A new key: the move's is never sent again (INT-09-16).
  expect(postedBody(3).idempotencyKey).not.toBe(postedBody(1).idempotencyKey);
  // The Undo is now the last change saved here, so it can be put back in turn.
  const again = within(detail).getByRole<HTMLButtonElement>("button", { name: "変更を戻す" });
  await waitFor(() => expect(document.activeElement).toBe(again));
});

it.each(["キャンセル", "Esc"])("戻す確認を%sで閉じると何も送らず、押した詳細の「変更を戻す」へフォーカスを戻す（INT-12-03）", async (how) => {
  const user = userEvent.setup();
  answerUndo();
  renderSchedule();
  await changeStartTime();
  const confirm = await undoFromDetail();
  const cancel = within(confirm).getByRole("button", { name: "キャンセル" });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  await (how === "Esc" ? user.keyboard("{Escape}") : user.click(cancel));

  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const detail = screen.getByRole("dialog", { name: "予約詳細" });
  await waitFor(() => expect(document.activeElement).toBe(within(detail).getByRole("button", { name: "変更を戻す" })));
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW]);
});

it("ドラッグの保存の知らせから戻すと、確認の後は予約へフォーカスを戻し、戻した変更もその知らせから戻せる（INT-09-15、INT-12-03）", async () => {
  previewResponse = (init) => {
    const { expectedVersion, intent } = sentBody(init);
    return intent.kind === "undo"
      ? Response.json({ ...previewUndo, version: expectedVersion, intent, before: afterHalfHour })
      : previewHalfHour();
  };
  commitResponse = (_, init) => {
    const { expectedVersion, intent } = sentBody(init);
    if (intent.kind !== "undo") return commitHalfHour();
    return Response.json({
      ...commitUndo, change: { ...commitUndo.change, beforeVersion: expectedVersion, appliedVersion: expectedVersion + 1 },
      reservation: { ...commitUndo.reservation, version: expectedVersion + 1 },
    });
  };
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await confirmChange();
  const feedback = document.querySelector<HTMLElement>("[data-calendar-feedback]")!;
  fireEvent.click(await within(feedback).findByRole("button", { name: "変更を戻す" }));

  const confirm = await screen.findByRole("alertdialog", { name: "変更を戻す" });
  expect(postedBody(2)).toEqual({ contractVersion: "calendar-interactions-v1", expectedVersion: 5, intent: undoOf("operation-1") });
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を戻す" }));

  expect(await within(feedback).findByText("変更を戻しました")).toBeTruthy();
  // The button left with the notice it was in: focus goes back to the booking, as after a drop.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: new RegExp(`^${CUSTOMER}、`) })));
  fireEvent.click(within(feedback).getByRole("button", { name: "変更を戻す" }));
  expect(await screen.findByRole("alertdialog", { name: "変更を戻す" })).toBeTruthy();
  expect(postedBody(4)).toEqual({ contractVersion: "calendar-interactions-v1", expectedVersion: 6, intent: undoOf("operation-undo") });
});

it("Esc で予定表の上の知らせを閉じても詳細から戻せ、Ctrl・Cmd+Z では何も送らない（INT-09-15、INT-12-13・22）", async () => {
  previewResponse = previewHalfHour;
  commitResponse = () => {
    // The detail reads the booking at the version the drop applied.
    reservation = { ...initialReservation, version: 5, startAt: MOVED_HALF_HOUR, endAt: afterHalfHour.endAt };
    listVersion = 5;
    return commitHalfHour();
  };
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await confirmChange();
  const feedback = document.querySelector<HTMLElement>("[data-calendar-feedback]")!;
  expect(await within(feedback).findByRole("button", { name: "変更を戻す" })).toBeTruthy();

  // The first Esc ends the selection, the second closes the notice and its button with it.
  fireEvent.keyDown(document.body, { key: "Escape" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(within(feedback).queryByRole("button", { name: "変更を戻す" })).toBeNull();
  fireEvent.keyDown(document.body, { key: "z", ctrlKey: true });
  fireEvent.keyDown(document.body, { key: "z", metaKey: true });
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);

  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${CUSTOMER}、`) }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByRole("button", { name: "変更を戻す" })).toBeTruthy();
});

it("後から別の変更の保存を確かめると、戻す対象はその変更に替わる（INT-09-14）", async () => {
  const longerEnd = "2026-11-23T03:45:00.000Z";
  const afterResize = { ...afterMove, endAt: longerEnd, treatmentEndAt: "2026-11-23T03:40:00.000Z", occupancyMinutes: 70, treatmentMinutes: 65 };
  previewResponse = (init) => {
    const { expectedVersion, intent } = sentBody(init);
    return Response.json(intent.kind === "move" ? previewMove : { ...previewMove, version: expectedVersion, intent, before: afterMove, after: afterResize });
  };
  commitResponse = (_, init) => {
    if (sentBody(init).intent.kind === "move") {
      reservation = movedReservation;
      return Response.json(commitMove);
    }
    reservation = { ...movedReservation, version: 9, endAt: longerEnd };
    return Response.json({
      ...commitMove, operationId: "operation-2", change: { beforeVersion: 8, appliedVersion: 9, before: afterMove, after: afterResize },
      reservation: { ...commitMove.reservation, version: 9, endAt: longerEnd, occupancyMinutes: 70 },
    });
  };
  renderSchedule();
  await changeStartTime();
  const lengthButton = await screen.findByRole<HTMLButtonElement>("button", { name: "長さを変更" });
  await waitFor(() => expect(lengthButton.disabled).toBe(false));
  fireEvent.click(lengthButton);
  fireEvent.change(screen.getByRole("spinbutton", { name: "新しい施術時間（分）" }), { target: { value: "65" } });
  fireEvent.click(screen.getByRole("button", { name: "この長さに変更" }));
  await confirmChange();
  expect(await within(await screen.findByRole("dialog", { name: "予約詳細" })).findByText(/11:35–12:40/)).toBeTruthy();

  await undoFromDetail();
  expect(postedBody(4)).toEqual({ contractVersion: "calendar-interactions-v1", expectedVersion: 9, intent: undoOf("operation-2") });
});

it("結果が分からない変更は戻す対象にせず、照合で未適用と確定したら前に保存した変更を戻せる（INT-09-12・16、INT-14-T23）", async () => {
  const after = { ...before, endAt: "2026-11-23T03:15:00.000Z", treatmentEndAt: "2026-11-23T03:10:00.000Z", occupancyMinutes: 75, treatmentMinutes: 70 };
  previewResponse = (init) => {
    const { expectedVersion, intent } = sentBody(init);
    return Response.json(intent.kind === "move" ? previewMove : { ...previewMove, version: expectedVersion, intent, after });
  };
  commitResponse = (check, init) => {
    if (sentBody(init).intent.kind === "move") {
      reservation = movedReservation;
      return Response.json(commitMove);
    }
    if (!check) throw new TypeError("connection lost");
    return Response.json({ ok: false, reason: "operation_not_applied" }, { status: 409 });
  };
  renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  const lengthButton = await within(detail).findByRole<HTMLButtonElement>("button", { name: "長さを変更" });
  await waitFor(() => expect(lengthButton.disabled).toBe(false));
  fireEvent.click(lengthButton);
  fireEvent.change(screen.getByRole("spinbutton", { name: "新しい施術時間（分）" }), { target: { value: "70" } });
  fireEvent.click(screen.getByRole("button", { name: "この長さに変更" }));
  await confirmChange();

  expect(await within(detail).findByText("保存できたか確認できていません")).toBeTruthy();
  // Nothing more goes on this booking until that result is known, nor an Undo (INT-09-12).
  expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "変更を戻す" }).disabled).toBe(true);
  fireEvent.click(within(detail).getByRole("button", { name: "確認する" }));
  expect(await within(detail).findByText(NOT_APPLIED)).toBeTruthy();

  await undoFromDetail();
  expect(postedBody(5)).toEqual({ contractVersion: "calendar-interactions-v1", expectedVersion: 8, intent: undoOf("operation-1") });
});

it("戻す保存が preview_stale なら、同じ戻しを同じ版で確かめ直し、新しい確認で押すまで送らず、新しいキーを使う（契約第5章）", async () => {
  const freshFingerprint = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  let undoPreviews = 0;
  let undoCommits = 0;
  previewResponse = (init) => {
    const { expectedVersion, intent } = sentBody(init);
    if (intent.kind !== "undo") return Response.json(previewMove);
    undoPreviews += 1;
    return Response.json({ ...previewUndo, version: expectedVersion, intent, ...(undoPreviews > 1 && { previewFingerprint: freshFingerprint }) });
  };
  commitResponse = (_, init) => {
    if (sentBody(init).intent.kind !== "undo") {
      reservation = movedReservation;
      return Response.json(commitMove);
    }
    undoCommits += 1;
    if (undoCommits === 1) return Response.json({ ok: false, reason: "preview_stale" }, { status: 409 });
    reservation = { ...initialReservation, version: 9 };
    return Response.json(commitUndo);
  };
  renderSchedule();
  await changeStartTime();
  fireEvent.click(within(await undoFromDetail()).getByRole("button", { name: "変更を戻す" }));

  await waitFor(() => expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT, PREVIEW]));
  const again = await screen.findByRole("alertdialog", { name: "変更を戻す" });
  expect(within(again).getByText("保存の前に予約の条件が変わりました。新しい内容を確かめてから、もう一度「変更を戻す」を押してください。")).toBeTruthy();
  expect(within(again).getByText(/^戻した後 /)).toBeTruthy();
  expect(postedBody(4)).toEqual({ contractVersion: "calendar-interactions-v1", expectedVersion: 8, intent: undoOf("operation-1") });
  expect(posts()).toHaveLength(5);
  fireEvent.click(within(again).getByRole("button", { name: "変更を戻す" }));

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("変更を戻しました")).toBeTruthy();
  expect(postedBody(5)).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 8, intent: undoOf("operation-1"),
    previewFingerprint: freshFingerprint, idempotencyKey: expect.stringMatching(calendarKeyPattern(freshFingerprint)),
  });
  expect(postedBody(5).idempotencyKey).not.toBe(postedBody(3).idempotencyKey);
});

it.each([
  { label: "保存の後に別の操作で予約が変わった", lost: false },
  { label: "「確認する」で確かめた保存の後に予約が変わっていた", lost: true },
])("$label ときは、ボタンの代わりに戻せない理由を示す（INT-09-17）", async ({ lost }) => {
  commitResponse = (check) => {
    if (lost && !check) throw new TypeError("connection lost");
    // Another operation moved the booking on to version 9 after this save.
    reservation = { ...movedReservation, version: 9 };
    return Response.json(lost ? { ...commitMove, replayed: true, reservation: { ...commitMove.reservation, version: 9 } } : commitMove);
  };
  renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  if (lost) fireEvent.click(await within(detail).findByRole("button", { name: "確認する" }));

  expect(await within(detail).findByText(VERSION_MOVED)).toBeTruthy();
  expect(within(detail).queryByRole("button", { name: "変更を戻す" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual(lost ? [PREVIEW, COMMIT, `${COMMIT}?mode=check`] : [PREVIEW, COMMIT]);
});

it("ドラッグの保存の後に一覧の版が進んでいたら、予定表の上の知らせでもボタンの代わりに戻せない理由を示す（INT-09-17）", async () => {
  previewResponse = previewHalfHour;
  commitResponse = () => {
    // The day's list, read again after the save, has the booking changed once more.
    listVersion = 6;
    return commitHalfHour();
  };
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await confirmChange();

  const feedback = document.querySelector<HTMLElement>("[data-calendar-feedback]")!;
  expect(await within(feedback).findByText(VERSION_MOVED)).toBeTruthy();
  expect(within(feedback).queryByRole("button", { name: "変更を戻す" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it.each([
  { stage: "preview", reason: "undo_not_available", status: 409, text: VERSION_MOVED },
  { stage: "commit", reason: "version_conflict", status: 409, text: VERSION_MOVED },
  { stage: "commit", reason: "slot_unavailable", status: 409, text: `元の時間にほかの予定が入ったため、変更を戻せません。${CHOOSE_AGAIN}` },
  { stage: "preview", reason: "invalid_time", status: 400, text: `元の開始時刻を過ぎたため、変更を戻せません。${CHOOSE_AGAIN}` },
  { stage: "commit", reason: "store_closed", status: 400, text: `元の時間が営業時間外か休業のため、変更を戻せません。${CHOOSE_AGAIN}` },
  { stage: "commit", reason: "invalid_transition", status: 409, text: "予約の状態が変わったため、変更を戻せません。最新の予約をご確認ください。" },
  { stage: "preview", reason: "forbidden", status: 403, text: "権限がありません。この予約の変更が必要な場合は、管理者にご相談ください。" },
] as const)("戻す $stage が $reason で断られたら、戻せない理由を示して最新の予約を取り直し、ボタンを出し直さない（INT-09-18・19）", async ({ stage, reason, status, text }) => {
  const refusal = () => Response.json({ ok: false, reason }, { status });
  answerUndo(refusal);
  if (stage === "preview") {
    const answer = previewResponse;
    previewResponse = (init) => (sentBody(init).intent.kind === "undo" ? refusal() : answer(init));
  }
  renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
  const reads = detailReads();
  await pressUndoInDetail();
  if (stage === "commit") {
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "変更を戻す" })).getByRole("button", { name: "変更を戻す" }));
  }

  await waitFor(() => expect(announcedAlert()).toBe(text));
  // Shown once in the detail, where the button was; the booking is read again, not put back by the screen.
  expect(within(detail).getByText(text)).toBeTruthy();
  expect(within(detail).queryByRole("button", { name: "変更を戻す" })).toBeNull();
  expect(within(detail).queryByRole("button", { name: "確認する" })).toBeNull();
  await waitFor(() => expect(detailReads()).toBeGreaterThan(reads));
  expect(within(detail).getByText(/11:35–12:30/)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual(stage === "preview" ? [PREVIEW, COMMIT, PREVIEW] : [PREVIEW, COMMIT, PREVIEW, COMMIT]);

  // The reason stays with the detail, opened again.
  fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
  const reopened = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(reopened).findByText(text)).toBeTruthy();
  expect(within(reopened).queryByRole("button", { name: "変更を戻す" })).toBeNull();
});

it.each([
  {
    outcome: "保存済み", text: "保存済みです", next: { expectedVersion: 9, intent: undoOf("operation-undo") },
    check: () => {
      reservation = { ...initialReservation, version: 9 };
      return Response.json({ ...commitUndo, replayed: true });
    },
  },
  {
    outcome: "未適用", text: NOT_APPLIED, next: { expectedVersion: 8, intent: undoOf("operation-1") },
    check: () => Response.json({ ok: false, reason: "operation_not_applied" }, { status: 409 }),
  },
])("戻す保存の応答を失ったら同じキーと本文で照合し、$outcome なら次に戻すのは前の結果に従う（INT-09-12・20、INT-14-T24）", async ({ text, next, check }) => {
  answerUndo((checking) => {
    if (!checking) throw new TypeError("connection lost");
    return check();
  });
  renderSchedule();
  await changeStartTime();
  fireEvent.click(within(await undoFromDetail()).getByRole("button", { name: "変更を戻す" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("保存できたか確認できていません")).toBeTruthy();
  expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "変更を戻す" }).disabled).toBe(true);

  fireEvent.click(within(detail).getByRole("button", { name: "確認する" }));
  expect(await within(detail).findByText(text)).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT, `${COMMIT}?mode=check`]);
  expect(posts()[4][1]?.body).toBe(posts()[3][1]?.body);
  await undoFromDetail();
  expect(postedBody(5)).toEqual({ contractVersion: "calendar-interactions-v1", ...next });
});

it.each(["閉じた", "24時間が過ぎた"])("戻す保存の結果が分からないまま照合を%sら、その戻しも前の変更も戻す対象にしない（INT-09-20）", async (end) => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(100);
  answerUndo(() => { throw new TypeError("connection lost"); });
  renderSchedule();
  await changeStartTime();
  fireEvent.click(within(await undoFromDetail()).getByRole("button", { name: "変更を戻す" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("保存できたか確認できていません")).toBeTruthy();

  if (end === "閉じた") {
    fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));
    fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
  } else {
    clock.mockReturnValue(86_400_100);
    fireEvent(document, new Event("visibilitychange"));
  }
  const shown = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(shown).findByText(/11:35–12:30/)).toBeTruthy();
  expect(within(shown).queryByRole("button", { name: "確認する" })).toBeNull();
  expect(within(shown).queryByRole("button", { name: "変更を戻す" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT]);
});

it("占有5分の旧予約の長さを変えた後も、preview の値のとおり施術0分・清掃5分へ戻し、戻す変更だけを送る（API-12・22）", async () => {
  reservation = { ...initialReservation, endAt: "2026-11-23T02:05:00.000Z" };
  const legacy = { startAt: START, endAt: "2026-11-23T02:05:00.000Z", treatmentEndAt: START, occupancyMinutes: 5, treatmentMinutes: 0 };
  const longer = { startAt: START, endAt: "2026-11-23T02:20:00.000Z", treatmentEndAt: "2026-11-23T02:15:00.000Z", occupancyMinutes: 20, treatmentMinutes: 15 };
  const unchanged = { kind: "none", reason: "start_unchanged" };
  previewResponse = (init) => {
    const { expectedVersion, intent } = sentBody(init);
    const undo = intent.kind === "undo";
    return Response.json({
      ...previewMove, version: expectedVersion, intent, notificationPlan: unchanged, before: undo ? longer : legacy, after: undo ? legacy : longer,
    });
  };
  commitResponse = (_, init) => {
    const undo = sentBody(init).intent.kind === "undo";
    const after = undo ? legacy : longer;
    reservation = { ...initialReservation, version: undo ? 9 : 8, endAt: after.endAt };
    return Response.json({
      ...commitMove, operationId: undo ? "operation-undo" : "operation-1",
      change: { beforeVersion: undo ? 8 : 7, appliedVersion: undo ? 9 : 8, before: undo ? longer : legacy, after },
      reservation: { ...commitMove.reservation, version: undo ? 9 : 8, startAt: START, endAt: after.endAt, occupancyMinutes: after.occupancyMinutes },
      effects: { ...commitMove.effects, notification: unchanged },
    });
  };
  renderSchedule();
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
  fireEvent.click(await screen.findByRole("button", { name: "長さを変更" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "新しい施術時間（分）" }), { target: { value: "15" } });
  fireEvent.click(screen.getByRole("button", { name: "この長さに変更" }));
  await confirmChange();

  const confirm = await undoFromDetail();
  expect(within(confirm).getByText("戻した後 11月23日（月）、11:00から11:00（施術 0分・清掃 5分、枠の解放 11:05）")).toBeTruthy();
  expect(within(confirm).getByText("開始日時は変わらないため、お客様へのLINE通知はありません。")).toBeTruthy();
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を戻す" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:00–11:00/)).toBeTruthy();
  // Only the Undo is sent: the server restores the saved five minutes, no 0-minute length is entered (contract §8).
  expect(postedBody(3)).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 8, intent: undoOf("operation-1"),
    previewFingerprint: FINGERPRINT, idempotencyKey: expect.stringMatching(calendarKeyPattern(FINGERPRINT)),
  });
});

it.each([
  { label: "LINE で知らせた変更", notified: true },
  { label: "LINE で知らせていない変更", notified: false },
])("$label を戻す確認は preview の通知予定のとおり改めて知らせるかを示し、先の知らせが取り消されないことは知らせたときだけ添える（INT-09-20、API-21）", async ({ notified }) => {
  const plan = notified ? { kind: "time_changed", reason: "start_changed" } : { kind: "none", reason: "no_line_identity" };
  previewResponse = (init) => {
    const { expectedVersion, intent } = sentBody(init);
    return Response.json(intent.kind === "undo"
      ? { ...previewUndo, version: expectedVersion, intent, notificationPlan: plan }
      : { ...previewMove, notificationPlan: plan });
  };
  commitResponse = (_, init) => {
    const undo = sentBody(init).intent.kind === "undo";
    reservation = undo ? { ...initialReservation, version: 9 } : movedReservation;
    const notification = { ...plan, ...(notified && { jobId: undo ? "undo-notice-job" : "notice-job", status: "queued" }) };
    return Response.json({ ...(undo ? commitUndo : commitMove), effects: { ...commitMove.effects, notification } });
  };
  renderSchedule();
  await changeStartTime();
  const confirm = await undoFromDetail();

  const line = notified
    ? "戻した開始日時をお客様へLINEで改めてお知らせします。"
    : "この予約はLINEと紐付いていないため、お客様へのLINE通知はありません。必要に応じて、変更をお客様へお伝えください。";
  expect(within(confirm).getByText(line)).toBeTruthy();
  expect(within(confirm).queryByText("先ほどの変更のお知らせは取り消されません。") !== null).toBe(notified);
  // Contract §7: a notice already queued is not said to be sent, nor taken back.
  expect(confirm.textContent).not.toMatch(/送信済み|取り消しました/);
  fireEvent.click(within(confirm).getByRole("button", { name: "変更を戻す" }));

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("変更を戻しました")).toBeTruthy();
  expect(within(detail).getByText(notified ? "お客様へのLINE通知は送信待ちです。" : line)).toBeTruthy();
});

it.each([
  { label: "適用した版がない", change: undefined },
  { label: "この保存では付かない版の", change: { ...commitMove.change, appliedVersion: 9 } },
])("$label 成功は保存済みと示しても、戻す対象にしない（契約 §8）", async ({ change }) => {
  commitResponse = () => {
    reservation = movedReservation;
    return Response.json({ ...commitMove, change });
  };
  renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText("予約を変更しました")).toBeTruthy();
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
  expect(within(detail).queryByRole("button", { name: "変更を戻す" })).toBeNull();
  expect(within(detail).queryByText(VERSION_MOVED)).toBeNull();
});

it("ログインが変わったら、戻す候補を引き継がない（API-24）", async () => {
  answerUndo();
  const { client } = renderSchedule();
  await changeStartTime();
  expect(await within(await screen.findByRole("dialog", { name: "予約詳細" })).findByRole("button", { name: "変更を戻す" })).toBeTruthy();

  adminEmail = "other-owner@example.invalid";
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull());
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(await within(detail).findByText(/11:35–12:30/)).toBeTruthy();
  expect(within(detail).queryByRole("button", { name: "変更を戻す" })).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

it("切り替えがオフになったら「変更を戻す」を押せず、日時を変更できないと示す（plan.md:31）", async () => {
  answerUndo();
  const { client } = renderSchedule();
  await changeStartTime();
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  const undo = await within(detail).findByRole<HTMLButtonElement>("button", { name: "変更を戻す" });

  calendarV2 = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  expect(await within(detail).findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(undo.disabled).toBe(true);
  fireEvent.click(undo);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

// Wide density: one hour is 96px, so the same minutes take twice the pixels (T014c).
const WIDE_HOUR_PX = 96;

it("広い表示でも、マウスで同じ30分を下へ動かすと、同じ開始へ確認する", async () => {
  localStorage.setItem("admin-calendar-density", "wide");
  const startAt = "2026-11-23T02:30:00.000Z";
  const endAt = "2026-11-23T03:30:00.000Z";
  const after = { startAt, endAt, treatmentEndAt: "2026-11-23T03:25:00.000Z", occupancyMinutes: 60, treatmentMinutes: 55 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent: { kind: "move", startAt }, after });
  renderSchedule();
  const { booking } = await openTimeGrid(WIDE_HOUR_PX);

  // 48px is 30 minutes here (it is 24px at 48px an hour).
  pointer("pointerDown", booking, 490);
  pointer("pointerMove", booking, 538);
  pointer("pointerUp", booking, 538);

  await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({
    contractVersion: "calendar-interactions-v1", expectedVersion: 4, intent: { kind: "move", startAt },
  });
});

it("広い表示でも、下端を動かすと、同じ分数だけ施術時間を変える", async () => {
  localStorage.setItem("admin-calendar-density", "wide");
  const endAt = "2026-11-23T03:15:00.000Z";
  const after = { startAt: START, endAt, treatmentEndAt: "2026-11-23T03:10:00.000Z", occupancyMinutes: 75, treatmentMinutes: 70 };
  const intent = { kind: "resize", treatmentMinutes: 70 };
  previewResponse = () => Response.json({ ...previewMove, version: 4, intent, after, notificationPlan: { kind: "none", reason: "start_unchanged" } });
  renderSchedule();
  const { booking } = await openTimeGrid(WIDE_HOUR_PX);
  const grip = booking.querySelector("[data-calendar-resize-grip]")!;

  // 26px is 16.25 minutes: 13px at 48px an hour, as the test above.
  pointer("pointerDown", grip, 580);
  pointer("pointerMove", grip, 606);
  pointer("pointerUp", grip, 606);

  await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({ contractVersion: "calendar-interactions-v1", expectedVersion: 4, intent });
});

it("広い表示でも、空き範囲の選択は同じ時刻を作成フォームへ渡す", async () => {
  localStorage.setItem("admin-calendar-density", "wide");
  renderSchedule();
  const { column } = await openTimeGrid(WIDE_HOUR_PX);
  const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });

  // 10:00 and 10:30 are 960px and 1008px below the day's top.
  pointer("pointerDown", slot, 384);
  pointer("pointerMove", slot, 432);
  pointer("pointerUp", slot, 432);
  fireEvent.click(slot, { detail: 1 });

  const create = await screen.findByRole("dialog", { name: "予約作成" });
  expect(within(create).getByText("ご希望の時間帯は 2026-11-23 10:00〜10:30 です。")).toBeTruthy();
});

it("広い表示で、予約と空き枠は倍の位置と高さに描き、詰めた表示の位置は変えない", async () => {
  renderSchedule();
  const compact = await openTimeGrid();
  const compactBox = [compact.booking.style.top, compact.booking.style.height];
  expect(within(compact.column).getByRole("button", { name: /10:00 本店に予約を追加/ }).style.top).toBe(`${600 * (48 / 60)}px`);
  cleanup();
  localStorage.setItem("admin-calendar-density", "wide");
  renderSchedule();
  const wide = await openTimeGrid(WIDE_HOUR_PX);
  expect([wide.booking.style.top, wide.booking.style.height]).toEqual([`${660 * (WIDE_HOUR_PX / 60)}px`, `${60 * (WIDE_HOUR_PX / 60)}px`]);
  expect(compactBox).toEqual([`${660 * (48 / 60)}px`, `${60 * (48 / 60)}px`]);
  expect(within(wide.column).getByRole("button", { name: /10:00 本店に予約を追加/ }).style.top).toBe(`${600 * (WIDE_HOUR_PX / 60)}px`);
});

// T019 coverage (API-01/03/11, INT-14-T09/T10/T11/T17/T22): what must never reach the server.
const PREVIEW_DETAIL = { contractVersion: "calendar-interactions-v1", expectedVersion: 4, intent: { kind: "move", startAt: MOVED_HALF_HOUR } };

it("日付の移動（ボタンと wheel）は、予約を変える API を一度も呼ばない（API-01）", async () => {
  renderSchedule();
  const { scroller } = await openTimeGrid();
  const heading = () => screen.getByRole("heading", { level: 1 }).textContent;
  fireEvent.click(screen.getByRole("button", { name: "次の日" }));
  expect(heading()).toBe("11/24（火）");
  fireEvent.click(screen.getByRole("button", { name: "前の日" }));
  expect(heading()).toBe("11/23（月）");
  fireEvent.wheel(scroller, { deltaX: 100, deltaY: 0 });
  expect(heading()).toBe("11/24（火）");
  expect(posts()).toHaveLength(0);
});

it.each([
  ["確認の API が404 not_found", 404, { ok: false, reason: "not_found" }],
  ["確認の API が405", 405, { ok: false, reason: "method_not_allowed" }],
  ["確認の API が契約を満たさない応答", 200, { ok: true }],
])("保存の経路（commit）が %s のとき、旧 reschedule へ送り直さない（API-03）", async (_label, status, body) => {
  previewResponse = previewHalfHour;
  commitResponse = () => Response.json(body, { status });
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await confirmChange();
  // The dialog closes once the commit failure is handled; only then is the POST list final.
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(posts().map(([url]) => String(url))).toEqual([PREVIEW, COMMIT]);
});

it("横へ大きく動かしても、previewは店舗・リソースを含めず、同じ列の開始だけを送る（API-11、INT-14-T17）", async () => {
  previewResponse = previewHalfHour;
  renderSchedule();
  const { booking } = await openTimeGrid();
  pointer("pointerDown", booking, 250, 150);
  pointer("pointerMove", booking, 274, 340);
  pointer("pointerUp", booking, 274, 340);
  await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual(PREVIEW_DETAIL);
});

it("掴む動きが最小の幅に満たなければ、確認も preview も出さない（INT-14-T10）", async () => {
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 251);
  // Checked before the release, which would clear a candidate anyway.
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  pointer("pointerUp", booking, 251);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(posts()).toHaveLength(0);
  // Control: past the 4px threshold the same press draws a candidate.
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 256);
  expect(scroller.querySelector("[data-calendar-candidate]")).not.toBeNull();
  fireEvent.pointerCancel(booking, { pointerId: 1, pointerType: "mouse" });
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(posts()).toHaveLength(0);
});

it("pointercancel・ほかの指・ウィンドウの blur・画面が隠れると、掴んだ予約は何も送らずに戻る（INT-14-T09）", async () => {
  renderSchedule();
  const { booking, scroller } = await openTimeGrid();
  let move: HTMLElement;
  const aborts: Array<[string, () => void]> = [
    ["pointercancel", () => fireEvent.pointerCancel(move, { pointerId: 1, pointerType: "touch" })],
    ["ほかの指", () => fireEvent.pointerDown(move, { pointerId: 2, isPrimary: false, pointerType: "touch", button: 0, clientX: 150, clientY: 330 })],
    ["blur", () => act(() => { window.dispatchEvent(new Event("blur")); })],
    ["hidden", () => {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    }],
  ];
  // A touch drag begins on a selected booking's handle, so select it first.
  pointer("pointerDown", booking, 250, 150, "touch");
  pointer("pointerUp", booking, 250, 150, "touch");
  fireEvent.click(booking, { detail: 1 });
  fireEvent.click(within(await screen.findByRole("dialog", { name: "予約詳細" })).getByRole("button", { name: "閉じる" }));
  move = await screen.findByRole("button", { name: "予約を移動" });
  for (const [label, abort] of aborts) {
    pointer("pointerDown", move, 290, 150, "touch");
    pointer("pointerMove", move, 314, 150, "touch");
    expect(scroller.querySelector("[data-calendar-candidate]"), label).not.toBeNull();
    abort();
    expect(scroller.querySelector("[data-calendar-candidate]"), label).toBeNull();
    pointer("pointerUp", move, 314, 150, "touch");
    expect(scroller.querySelector("[data-calendar-candidate]"), label).toBeNull();
    expect(posts(), label).toHaveLength(0);
  }
});

it("確認の保存を続けて2回押しても、commit は1回だけ送る（INT-14-T11）", async () => {
  previewResponse = previewHalfHour;
  commitResponse = commitHalfHour;
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  const confirm = await screen.findByRole("alertdialog", { name: "予約の変更を確認" });
  const save = within(confirm).getByRole("button", { name: "変更を保存" });
  fireEvent.click(save);
  fireEvent.click(save);
  await screen.findByText("予約を変更しました");
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
});

async function previewMenuChange() {
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }, { timeout: 4000 }));
  const entry = await screen.findByRole<HTMLButtonElement>("button", { name: "メニューを変更" });
  await waitFor(() => expect(entry.disabled).toBe(false));
  fireEvent.click(entry);
  const preview = await screen.findByRole<HTMLButtonElement>("button", { name: "確認" });
  await waitFor(() => expect(preview.disabled).toBe(false));
  fireEvent.click(preview);
  return screen.findByRole("button", { name: "変更する" });
}

it("予約管理に移ってもメニュー変更の照合と承認・却下の保留が続く", async () => {
  menuChange = true;
  reservation = { ...initialReservation, status: "pending_approval" };
  pendingReservations = [reservation, { ...reservation, id: "res-2", customerDisplayName: "別のお客様" }];
  const { client } = renderSchedule();
  fireEvent.click(await previewMenuChange());
  await screen.findByRole("button", { name: "確認する" });
  calendarV2 = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  expect(document.querySelector("[data-calendar-period-heading]")).toBeTruthy();

  fireEvent.click(screen.getByText("予約管理へ"));

  const row = within((await screen.findByText(CUSTOMER, {}, { timeout: 4000 })).closest("li")!);
  for (const name of ["承認", "却下"]) {
    const button = row.getByRole<HTMLButtonElement>("button", { name });
    expect(button.disabled).toBe(true);
    expect(row.getByRole("button", { name, description: MENU_CHANGE_APPROVAL_BLOCKED_REASON })).toBe(button);
  }

  fireEvent.click(screen.getByRole("button", { name: /まとめて承認/ }));
  const bulk = within(screen.getByRole("alertdialog"));
  expect(bulk.getByRole("list", { name: "承認対象外" }).textContent).toContain(CUSTOMER);
  fireEvent.click(bulk.getByRole("button", { name: "1 件を承認する" }));
  await bulk.findByText("成功 1 件 / 失敗 0 件");
  expect(posts().filter(([url]) => url.endsWith("/approve")).map(([url]) => url)).toEqual(["/api/admin/reservations/res-2/approve"]);
  fireEvent.click(bulk.getByRole("button", { name: "閉じる" }));

  fireEvent.click(row.getByRole("button", { name: new RegExp(CUSTOMER) }));
  fireEvent.click(await screen.findByRole("button", { name: "確認する" }));
  const menuPosts = posts().filter(([url]) => url.includes("/menu-change/commit"));
  expect(menuPosts.map(([url]) => url)).toEqual([`${DETAIL}/menu-change/commit`, `${DETAIL}/menu-change/commit?mode=check`]);
  expect(menuPosts[1][1]?.body).toBe(menuPosts[0][1]?.body);
});

// The new calendar writes nothing from the grid while a menu-change key is held, a key carried in from another page included.
it("新しい予定表は、ほかのページから持ち越した鍵のあいだ「予約を追加」で作成を開かない", async () => {
  menuChange = true;
  calendarV2 = true;
  renderSchedule();
  fireEvent.click(await previewMenuChange());
  await screen.findByRole("button", { name: "確認する" });
  fireEvent.click(screen.getByText("予約管理へ"));
  await screen.findByRole("region", { name: "承認待ちの予約" }, { timeout: 4000 });
  fireEvent.click(screen.getByText("予定表へ"));

  const buttons = await screen.findAllByRole<HTMLButtonElement>("button", { name: "予約を追加" }, { timeout: 4000 });
  const reason = "メニューの変更の保存が終わるまで、予定表から予約を作ったり動かしたりできません。結果が分からないときは、その予約の詳細で「確認する」を押してください。";
  for (const button of buttons) {
    expect(button.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "予約を追加", description: reason })).toBeTruthy();
    fireEvent.click(button);
  }
  expect(screen.queryByRole("dialog", { name: /予約作成/ })).toBeNull();
});

it("新しい予定表は、持ち越した鍵のあいだ次回予約の作成を開かずに捨て、鍵が解けても後から開かない", async () => {
  const user = userEvent.setup();
  menuChange = true;
  renderSchedule();
  fireEvent.click(await previewMenuChange());
  await screen.findByRole("button", { name: "確認する" });
  fireEvent.click(screen.getByText("予約管理へ"));
  await screen.findByRole("region", { name: "承認待ちの予約" }, { timeout: 4000 });
  fireEvent.click(screen.getByText("次回予約で予定表へ"));
  await waitFor(() => expect(document.querySelector("[data-calendar-period-heading]")).toBeTruthy(), { timeout: 4000 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(screen.queryByRole("dialog", { name: /予約作成/ })).toBeNull();
  expect(screen.getByText(/メニューの変更の保存が終わるまで、予定表から予約を作ったり動かしたりできません。/)).toBeTruthy();

  fireEvent.click(await screen.findByRole("button", { name: "詳細" }, { timeout: 4000 }));
  fireEvent.click(await screen.findByRole("button", { name: "確認する" }));
  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  await within(detail).findByText("保存されていません。この変更はこの後も保存されません。");
  expect(screen.queryByRole("dialog", { name: /予約作成/ })).toBeNull();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(screen.queryByRole("dialog", { name: /予約作成/ })).toBeNull();
});

it("予定表を離れたら、送っていないメニュー変更の確認は破棄する", async () => {
  menuChange = true;
  renderSchedule();
  await previewMenuChange();
  fireEvent.click(screen.getByText("予約管理へ"));
  await screen.findByRole("region", { name: "承認待ちの予約" }, { timeout: 4000 });
  fireEvent.click(screen.getByText("予定表へ"));

  fireEvent.click(await screen.findByRole("button", { name: "詳細" }, { timeout: 4000 }));
  const entry = await screen.findByRole<HTMLButtonElement>("button", { name: "メニューを変更" });
  await waitFor(() => expect(entry.disabled).toBe(false));
  fireEvent.click(entry);
  expect(screen.getByRole("button", { name: "確認" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "変更する" })).toBeNull();
});

it("予定表を離れたら、照合済みのメニュー変更の通知を消す", async () => {
  menuChange = true;
  renderSchedule();
  fireEvent.click(await previewMenuChange());
  fireEvent.click(await screen.findByRole("button", { name: "確認する" }));
  const notice = "保存されていません。この変更はこの後も保存されません。";
  await within(await screen.findByRole("dialog", { name: "予約詳細" })).findByText(notice);
  fireEvent.click(screen.getByText("予約管理へ"));
  await screen.findByRole("region", { name: "承認待ちの予約" }, { timeout: 4000 });
  fireEvent.click(screen.getByText("予定表へ"));
  fireEvent.click(await screen.findByRole("button", { name: "詳細" }, { timeout: 4000 }));

  const detail = within(await screen.findByRole("dialog", { name: "予約詳細" }));
  await detail.findByRole("button", { name: "メニューを変更" });
  expect(detail.queryByText(notice)).toBeNull();
});

// T020: Direct-manipulation kill switch stops drag/resize/range-select while preserving
// V2 UI and versioned form preview/commit + Undo.
it("T020: 直接操作だけがオフのとき、ドラッグ・リサイズ・長押し・範囲選択を止め、空き枠タップと詳細フォームの版付き保存・戻しは動く", async () => {
  calendarV2 = true;
  calendarV2DirectManipulation = false;
  answerUndo();
  renderSchedule();
  const { booking, scroller, column } = await openTimeGrid();

  // No mouse resize grip on booking cards, and no drag candidate or handles.
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  expect(document.querySelector("[data-calendar-selection]")).toBeNull();

  // Mouse drag on booking does not produce a candidate or preview request.
  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  expect(posts()).toHaveLength(0);

  // Touch long-press does not show selection handles.
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(now);
  pointer("pointerDown", booking, 250, 150, "touch");
  act(() => vi.advanceTimersByTime(450));
  pointer("pointerUp", booking, 250, 150, "touch");
  runFrameThenUseRealTimers();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
  expect(document.querySelector("[data-calendar-selection]")).toBeNull();

  // Empty slot drag suppresses its trailing click and does not trigger range selection; a plain tap opens creation.
  const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
  pointer("pointerDown", slot, 192);
  pointer("pointerMove", slot, 216);
  pointer("pointerUp", slot, 216);
  expect(scroller.querySelector("[data-calendar-candidate]")).toBeNull();
  fireEvent.click(slot, { detail: 1 });
  expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

  pointer("pointerDown", slot, 192);
  pointer("pointerUp", slot, 192);
  fireEvent.click(slot, { detail: 1 });
  const create = await screen.findByRole("dialog", { name: "予約作成" });
  expect(within(create).queryByText(/ご希望の時間帯は/)).toBeNull();
  expect(within(create).getByLabelText<HTMLInputElement>("時間").value).toBe("10:00");
  fireEvent.click(within(create).getByRole("button", { name: "閉じる" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull());

  // Clicking booking still opens detail, versioned start-time form & Undo both work, and closing clears aria-current.
  fireEvent.click(booking);
  const openedDetail = await screen.findByRole("dialog", { name: "予約詳細" });
  expect(booking.getAttribute("aria-current")).toBe("true");
  fireEvent.click(await within(openedDetail).findByRole("button", { name: "開始時刻を変更" }));
  fireEvent.change(screen.getByLabelText("時間"), { target: { value: "11:35" } });
  saveStartTime();
  await confirmChange();
  expect(await within(openedDetail).findByText("予約を変更しました")).toBeTruthy();

  const undoDialog = await undoFromDetail();
  fireEvent.click(within(undoDialog).getByRole("button", { name: "変更を戻す" }));
  expect(await within(openedDetail).findByText("変更を戻しました")).toBeTruthy();

  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, PREVIEW, COMMIT]);
  expect(sentBody(posts()[1][1])).toMatchObject({ expectedVersion: 7, intent: { kind: "move" } });

  fireEvent.click(within(openedDetail).getByRole("button", { name: "閉じる" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull());
  expect(booking.getAttribute("aria-current")).toBeNull();
});

it("T020: /me の再取得で直接操作がオフになると、選択ハンドルから元の予約へフォーカスを戻し、確認待ちのドラッグ変更だけを取り消す", async () => {
  const { client } = renderSchedule();
  const { booking } = await openTimeGrid();
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(now);

  pointer("pointerDown", booking, 250, 150, "touch");
  act(() => vi.advanceTimersByTime(450));
  pointer("pointerUp", booking, 250, 150, "touch");
  runFrameThenUseRealTimers();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const moveHandle = screen.getByRole("button", { name: "予約を移動" });
  moveHandle.focus();
  expect(document.activeElement).toBe(moveHandle);
  expect(booking.getAttribute("aria-current")).toBe("true");

  // P3: disabling direct manipulation returns focus from the vanished handle to the booking card (not body).
  calendarV2DirectManipulation = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  await waitFor(() => {
    expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull();
    expect(booking.getAttribute("aria-current")).toBeNull();
    expect(document.activeElement).toBe(booking);
  });

  // P2: an unsent confirmation from a drag drop cancels when direct manipulation turns off, without sending commit.
  previewResponse = previewHalfHour;
  calendarV2DirectManipulation = true;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy());

  dropHalfHourDown(booking);
  expect(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).toBeTruthy();

  calendarV2DirectManipulation = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog", { name: "予約の変更を確認" })).toBeNull();
  });
  expect(announcedAlert()).toBe("現在、ドラッグでの変更は停止しています。予約詳細のフォームから変更してください。");
  expect(posts().map(([url]) => url)).toEqual([PREVIEW]);

  // Form confirmations remain active and still save with expectedVersion while only direct manipulation is off.
  previewResponse = () => Response.json(previewMove);
  fireEvent.click(booking);
  const openedDetail = await screen.findByRole("dialog", { name: "予約詳細" });
  fireEvent.click(await within(openedDetail).findByRole("button", { name: "開始時刻を変更" }));
  fireEvent.change(screen.getByLabelText("時間"), { target: { value: "11:35" } });
  saveStartTime();
  await confirmChange();
  expect(await within(openedDetail).findByText("予約を変更しました")).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, PREVIEW, COMMIT]);
});

const interactionHeader = (init?: RequestInit) =>
  (init?.headers as Record<string, string> | undefined)?.["X-Calendar-Interaction"];

it("T020: サーバーの preview / commit が 404 direct_manipulation_disabled を返すと、/me の再取得なしで即座にドラッグを止めフォームと戻しを維持する", async () => {
  answerUndo();
  previewResponse = previewHalfHour;
  commitResponse = () => Response.json({ ok: false, reason: "direct_manipulation_disabled" }, { status: 404 });
  renderSchedule();
  const { booking } = await openTimeGrid();

  // Drag preview & commit carry X-Calendar-Interaction: direct.
  dropHalfHourDown(booking);
  await confirmChange();
  expect(await screen.findByText("現在、ドラッグでの変更は停止しています。予約詳細のフォームから変更してください。")).toBeTruthy();
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT]);
  expect(interactionHeader(posts()[0][1])).toBe("direct");
  expect(interactionHeader(posts()[1][1])).toBe("direct");

  // Forms and Undo explicitly carry X-Calendar-Interaction: form and keep working while direct manipulation is stopped.
  answerUndo();
  reservation = initialReservation;
  fireEvent.click(booking);
  const openedDetail = await screen.findByRole("dialog", { name: "予約詳細" });
  fireEvent.click(await within(openedDetail).findByRole("button", { name: "開始時刻を変更" }));
  fireEvent.change(screen.getByLabelText("時間"), { target: { value: "11:35" } });
  saveStartTime();
  await confirmChange();
  expect(await within(openedDetail).findByText("予約を変更しました")).toBeTruthy();

  const undoDialog = await undoFromDetail();
  fireEvent.click(within(undoDialog).getByRole("button", { name: "変更を戻す" }));
  expect(await within(openedDetail).findByText("変更を戻しました")).toBeTruthy();

  expect(posts().slice(2).map(([, init]) => interactionHeader(init))).toEqual(["form", "form", "form", "form"]);
  expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url), "http://admin.test").pathname === "/api/admin/me")).toHaveLength(1);
});

it("T020: 結果不明のドラッグ保存を ?mode=check で確認中に 404 direct_manipulation_disabled が返っても照合を維持しつつ直接操作を止める", async () => {
  previewResponse = previewHalfHour;
  commitResponse = (check) => {
    if (!check) throw new TypeError("connection lost");
    return Response.json({ ok: false, reason: "direct_manipulation_disabled" }, { status: 404 });
  };
  renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await confirmChange();

  const detail = await screen.findByRole("dialog", { name: "予約詳細" });
  await within(detail).findByText("予約情報");
  await within(detail).findByText("保存できたか確認できていません");
  fireEvent.click(within(detail).getByRole("button", { name: "確認する" }));

  await waitFor(() => {
    expect(posts()).toHaveLength(3);
    expect(within(detail).getByRole<HTMLButtonElement>("button", { name: "確認する" }).disabled).toBe(false);
  });
  expect(within(detail).getByText("保存できたか確認できていません")).toBeTruthy();
  expect(within(detail).getByRole("button", { name: "確認する" })).toBeTruthy();
  expect(posts().map(([url]) => url)).toEqual([PREVIEW, COMMIT, `${COMMIT}?mode=check`]);
  expect(posts().map(([, init]) => interactionHeader(init))).toEqual(["direct", "direct", "direct"]);
  expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url), "http://admin.test").pathname === "/api/admin/me")).toHaveLength(1);

  // Closing reconciliation still keeps direct manipulation disabled on the grid.
  fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull());
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
});

it("T020: 開いたままの予定表で範囲選択しようとしたとき /settings で直接操作が停止されていれば範囲選択だけを止め、空き枠タップは維持する", async () => {
  let settingsDirect = true;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      return Response.json({
        ok: true,
        calendarV2DirectManipulation: settingsDirect,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    renderSchedule();
    const { booking, column } = await openTimeGrid();
    expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy();

    // Admin disables direct manipulation after this tab loaded.
    settingsDirect = false;
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });

    expect(await screen.findByText("現在、予定表の直接操作は停止しています。空き枠のタップや「予約を追加」から作成してください。")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
    expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url), "http://admin.test").pathname === "/api/admin/me")).toHaveLength(1);

    // Tapping an empty slot directly still opens reservation creation without range selection.
    fireEvent.click(slot, { detail: 1 });
    const create = await screen.findByRole("dialog", { name: "予約作成" });
    expect(within(create).queryByText(/ご希望の時間帯は/)).toBeNull();
    expect(within(create).getByLabelText<HTMLInputElement>("時間").value).toBe("10:00");
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it.each([
  [403, { ok: false, reason: "admin_auth_failed" }],
  [500, { ok: false, reason: "internal_error" }],
])("T020: 範囲選択の /settings 確認が %i で一時失敗しても AuthProvider をアンマウントせず既存の作業を保つ", async (status, body) => {
  let failSettings = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && failSettings) {
      return Response.json(body, { status });
    }
    return baseFetch(String(url), init);
  });
  try {
    renderSchedule();
    const { booking, column } = await openTimeGrid();
    const settingsCallsBefore = fetchMock.mock.calls.filter(([url]) => new URL(String(url), "http://admin.test").pathname === "/api/admin/settings").length;

    failSettings = true;
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });

    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url), "http://admin.test").pathname === "/api/admin/settings").length).toBeGreaterThan(settingsCallsBefore);
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "ログイン・権限を確認してください" })).toBeNull();
    expect(booking).toBeTruthy();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 停止中のタブでも /settings が true へ復帰すると直接操作が戻り、逆に /settings からフラグが消えると範囲選択を止める（フェイルクローズド）", async () => {
  calendarV2DirectManipulation = false;
  let settingsDirect: boolean | undefined = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      return Response.json({
        ok: true,
        ...(settingsDirect !== undefined ? { calendarV2DirectManipulation: settingsDirect } : {}),
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    const { client } = renderSchedule();
    const { booking, column } = await openTimeGrid();
    expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();

    // Direct manipulation re-enabled in /settings while /me stays cached at false -> grips & range recover.
    settingsDirect = true;
    await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
    await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy());

    // Rollback to an older Worker omitting calendarV2DirectManipulation from /settings (while /me says true) fails closed.
    calendarV2DirectManipulation = true;
    await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
    await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy());
    settingsDirect = undefined;
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });

    expect(await screen.findByText("現在、予定表の直接操作は停止しています。空き枠のタップや「予約を追加」から作成してください。")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
    expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 範囲選択の /settings 確認中に次の予約ドラッグを始めると、遅延した範囲応答で予約作成を開かない", async () => {
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && holdNextSettings) {
      holdNextSettings = false;
      return new Promise<Response>((resolve) => {
        releaseSettings = resolve;
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    renderSchedule();
    const { booking, column } = await openTimeGrid();
    holdNextSettings = true;

    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    // Start dragging an existing booking before the held /settings refetch settles.
    previewResponse = previewHalfHour;
    dropHalfHourDown(booking);
    expect(await screen.findByRole("alertdialog", { name: "予約の変更を確認" })).toBeTruthy();

    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 範囲選択の /settings 再取得で稼働リソースが無効になっていたら予約作成を開かず案内する", async () => {
  let activeResource = true;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      return Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: {
          ...settings,
          resources: settings.resources.map((resource) => ({ ...resource, active: activeResource })),
          stores: settings.stores.map((store) => ({ ...store, googleCalendarId })),
        },
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    renderSchedule();
    const { column } = await openTimeGrid();
    activeResource = false;

    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });

    expect(await within(document.querySelector<HTMLElement>("[data-calendar-feedback]")!).findByText("本店には予約を受ける枠（リソース）がありません。設定で追加すると、空いた時間から予約を作れます。")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 範囲選択の /settings 確認中に /me が停止を通知した場合も、別画面からの復帰時に /me が新しければ直接操作を止める", async () => {
  const { client } = renderSchedule();
  const { booking, column } = await openTimeGrid();

  // Case 1: While createFromRange's /settings refetch is pending, /me flips direct manipulation off -> delayed true /settings must not open 予約作成.
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && holdNextSettings) {
      holdNextSettings = false;
      return new Promise<Response>((resolve) => {
        releaseSettings = resolve;
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    holdNextSettings = true;
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    calendarV2DirectManipulation = false;
    await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
    await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull());

    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 範囲選択の /settings 確認中に window blur またはタブ非表示になったら保留中の範囲選択を取り消す", async () => {
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && holdNextSettings) {
      holdNextSettings = false;
      return new Promise<Response>((resolve) => {
        releaseSettings = resolve;
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    renderSchedule();
    const { column } = await openTimeGrid();
    holdNextSettings = true;

    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: preview 中に /settings 更新が走った後で 404 direct_manipulation_disabled が届いても、その時点の取得版で直接操作を止める", async () => {
  let releasePreview: ((res: Response) => void) | undefined;
  previewResponse = () => new Promise<Response>((resolve) => {
    releasePreview = resolve;
  });
  const { client } = renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await waitFor(() => expect(releasePreview).toBeTypeOf("function"));

  // A routine /settings poll lands while preview is still in flight.
  await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
  await act(async () => {
    releasePreview?.(Response.json({ ok: false, reason: "direct_manipulation_disabled" }, { status: 404 }));
  });

  await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull());
});

it("T020: 別画面で /settings のキャッシュ後に /me が停止を返してから予定表へ戻ると、新しい /me の停止を優先する", async () => {
  menuChange = true;
  const client = createTestQueryClient();
  // Pre-seed cached /settings (true, older timestamp) and newer /me (false) as happens on /reservations before returning to /.
  renderSchedule(client);
  await openTimeGrid();
  fireEvent.click(screen.getByText("予約管理へ"));
  await screen.findByRole("region", { name: "承認待ちの予約" }, { timeout: 4000 });

  vi.setSystemTime(new Date("2026-11-23T01:05:00.000Z"));
  calendarV2DirectManipulation = false;
  await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });

  fireEvent.click(screen.getByText("予定表へ"));
  const { booking } = await openTimeGrid();
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
});

it("T020: 404 direct_manipulation_disabled より前に開始した /settings 取得が遅れて true を返しても停止を維持し、404 後の再取得で復帰する", async () => {
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  let settingsDirect = true;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      if (holdNextSettings) {
        holdNextSettings = false;
        return new Promise<Response>((resolve) => {
          releaseSettings = resolve;
        });
      }
      return Response.json({
        ok: true,
        calendarV2DirectManipulation: settingsDirect,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    const { client } = renderSchedule();
    const { booking } = await openTimeGrid();
    expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy();

    // Start /settings refetch before 404 arrives.
    holdNextSettings = true;
    const staleInvalidate = client.invalidateQueries({ queryKey: ["settings"] });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    // Receive 404 direct_manipulation_disabled from drag preview while stale /settings is still in flight.
    previewResponse = () => Response.json({ ok: false, reason: "direct_manipulation_disabled" }, { status: 404 });
    dropHalfHourDown(booking);
    await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull());

    // Pre-404 /settings resolves with cached true -> must NOT clear the latch.
    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
      await staleInvalidate;
    });
    expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();

    // A fresh /settings fetch started strictly after the 404 DOES clear the latch.
    settingsDirect = true;
    await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
    await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy());
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 404 direct_manipulation_disabled の後に別画面へ移動して戻っても、新しい取得までは直接操作の停止を維持する", async () => {
  menuChange = true;
  const client = createTestQueryClient();
  renderSchedule(client);
  const { booking } = await openTimeGrid();
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy();

  previewResponse = () => Response.json({ ok: false, reason: "direct_manipulation_disabled" }, { status: 404 });
  dropHalfHourDown(booking);
  await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull());

  // Navigate to /reservations and back without invalidating fresh /me or /settings caches.
  fireEvent.click(screen.getByText("予約管理へ"));
  await screen.findByRole("region", { name: "承認待ちの予約" }, { timeout: 4000 });
  fireEvent.click(screen.getByText("予定表へ"));
  const { booking: bookingAfterReturn } = await openTimeGrid();
  expect(bookingAfterReturn.querySelector("[data-calendar-resize-grip]")).toBeNull();

  // Only a post-404 /settings refetch restores the handles.
  await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
  await waitFor(() => expect(bookingAfterReturn.querySelector("[data-calendar-resize-grip]")).toBeTruthy());
});

it("T020: 範囲選択の /settings 確認中に ⌘K でページ移動を開くと、遅延した応答で予約作成を重ねない", async () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && holdNextSettings) {
      holdNextSettings = false;
      return new Promise<Response>((resolve) => {
        releaseSettings = resolve;
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    const [{ default: RealAppShellV2 }, { ReservationMenuChangeProvider }, { default: ScheduleV2Page }] = await Promise.all([
      vi.importActual<typeof import("@/components/shell-v2/app-shell-v2")>("@/components/shell-v2/app-shell-v2"),
      import("@/providers/reservation-menu-change-provider"),
      import("./schedule-v2"),
    ]);
    const client = createTestQueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/"]}>
          <AuthProvider>
            <ReservationMenuChangeProvider>
              <Routes>
                <Route element={<RealAppShellV2 />}>
                  <Route path="/" element={<ScheduleV2Page />} />
                </Route>
              </Routes>
            </ReservationMenuChangeProvider>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const { column } = await openTimeGrid();
    holdNextSettings = true;

    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    // Open CommandPalette via Meta+k before the held /settings refetch settles.
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(await screen.findByRole("dialog", { name: "ページ移動" })).toBeTruthy();

    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "ページ移動" })).toBeTruthy();
  } finally {
    fetchMock.mockImplementation(baseFetch);
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  }
});

it("T020: 範囲選択の /settings 確認中にキーボードで日付選択を開くと、遅延した応答で予約作成を開かない", async () => {
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && holdNextSettings) {
      holdNextSettings = false;
      return new Promise<Response>((resolve) => {
        releaseSettings = resolve;
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    renderSchedule();
    const { column } = await openTimeGrid();
    holdNextSettings = true;

    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    // Keyboard open of the top-bar date picker while /settings check is still pending.
    const pickerTrigger = document.querySelector<HTMLButtonElement>("[data-calendar-period-heading] button")!;
    pickerTrigger.focus();
    fireEvent.keyDown(pickerTrigger, { key: "Enter" });
    fireEvent.click(pickerTrigger);
    expect(await screen.findByRole("dialog", { name: "日付選択" })).toBeTruthy();

    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "日付選択" })).toBeTruthy();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: オフライン中の範囲選択は案内を出して終了し、再接続後に古い範囲で予約作成を開かない", async () => {
  const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  let settingsCalls = 0;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      settingsCalls += 1;
      if (holdNextSettings) {
        holdNextSettings = false;
        return new Promise<Response>((resolve) => {
          releaseSettings = resolve;
        });
      }
    }
    return baseFetch(String(url), init);
  });
  const setOnLine = (value: boolean) => {
    Object.defineProperty(navigator, "onLine", { configurable: true, value });
    onlineManager.setOnline(value);
    window.dispatchEvent(new Event(value ? "online" : "offline"));
  };
  try {
    renderSchedule();
    const { column } = await openTimeGrid();
    const callsAfterMount = settingsCalls;

    // Case 1: Drag empty range while already offline -> immediate feedback, zero /settings refetch.
    act(() => { setOnLine(false); });
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });

    expect(within(document.querySelector<HTMLElement>("[data-calendar-feedback]")!).getByText("オフラインのため、範囲選択で予約を作成できません。通信が回復してからもう一度お試しください。")).toBeTruthy();
    expect(settingsCalls).toBe(callsAfterMount);
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

    // Case 2: Reconnect online -> old offline drag does NOT open 予約作成, and a new online drag succeeds.
    await act(async () => { setOnLine(true); });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

    // Case 3: Go offline while settings refetch is in flight -> guidance appears, and reconnecting/settling does not open 予約作成.
    holdNextSettings = true;
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    act(() => { setOnLine(false); });
    expect(within(document.querySelector<HTMLElement>("[data-calendar-feedback]")!).getByText("オフラインのため、範囲選択で予約を作成できません。通信が回復してからもう一度お試しください。")).toBeTruthy();

    await act(async () => {
      setOnLine(true);
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

    // New drag after reconnecting opens 予約作成 normally.
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    expect(await screen.findByRole("dialog", { name: "予約作成" })).toBeTruthy();
  } finally {
    if (originalOnLine) Object.defineProperty(navigator, "onLine", originalOnLine);
    else Reflect.deleteProperty(navigator, "onLine");
    onlineManager.setOnline(true);
    window.dispatchEvent(new Event("online"));
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 選択中の予約ハンドルから ⌘K でページ移動を開いて閉じたとき、フォーカスをハンドルへ戻す", async () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  try {
    const [{ default: RealAppShellV2 }, { ReservationMenuChangeProvider }, { default: ScheduleV2Page }] = await Promise.all([
      vi.importActual<typeof import("@/components/shell-v2/app-shell-v2")>("@/components/shell-v2/app-shell-v2"),
      import("@/providers/reservation-menu-change-provider"),
      import("./schedule-v2"),
    ]);
    const client = createTestQueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/"]}>
          <AuthProvider>
            <ReservationMenuChangeProvider>
              <Routes>
                <Route element={<RealAppShellV2 />}>
                  <Route path="/" element={<ScheduleV2Page />} />
                </Route>
              </Routes>
            </ReservationMenuChangeProvider>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const { booking } = await openTimeGrid();

    // Open detail via click and close to select the booking with direct-manipulation handles.
    fireEvent.click(booking, { detail: 1 });
    const detail = await screen.findByRole("dialog", { name: "予約詳細" });
    fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));
    const moveHandle = await screen.findByRole("button", { name: "予約を移動" });
    moveHandle.focus();
    expect(document.activeElement).toBe(moveHandle);

    // Open CommandPalette with Meta+k and close it without navigating -> focus returns to the handle.
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(await screen.findByRole("dialog", { name: "ページ移動" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "k", metaKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "ページ移動" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(moveHandle));
  } finally {
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  }
});

it("T020: 範囲選択の /settings 確認中にホイールで閲覧を再開すると保留中の範囲選択を取り消し、閉じたダイアログ残存要素は妨げにしない", async () => {
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && holdNextSettings) {
      holdNextSettings = false;
      return new Promise<Response>((resolve) => {
        releaseSettings = resolve;
      });
    }
    return baseFetch(String(url), init);
  });
  const closingDialog = document.createElement("div");
  closingDialog.setAttribute("role", "dialog");
  closingDialog.setAttribute("data-state", "closed");
  try {
    renderSchedule();
    const { column, scroller } = await openTimeGrid();
    holdNextSettings = true;

    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    // Wheel scroll during pending /settings cancels the range selection.
    fireEvent.wheel(scroller, { deltaY: 120 });
    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

    // Closing-animation element with data-state="closed" must NOT block a fresh range selection.
    document.body.append(closingDialog);
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    expect(await screen.findByRole("dialog", { name: "予約作成" })).toBeTruthy();
  } finally {
    closingDialog.remove();
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 範囲選択の確認中は空き状況の確認中表示を出し、カレンダー外の押下・リサイズ・閉じかけダイアログ終了時のフォーカス復帰も正しく扱う", async () => {
  let releaseSettings: ((res: Response) => void) | undefined;
  let holdNextSettings = false;
  let settingsDirect = true;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      if (holdNextSettings) {
        holdNextSettings = false;
        return new Promise<Response>((resolve) => {
          releaseSettings = resolve;
        });
      }
      return Response.json({
        ok: true,
        calendarV2DirectManipulation: settingsDirect,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      });
    }
    return baseFetch(String(url), init);
  });
  const closingDialog = document.createElement("div");
  closingDialog.setAttribute("role", "dialog");
  closingDialog.setAttribute("data-state", "closed");
  try {
    const { client } = renderSchedule();
    const { booking, column } = await openTimeGrid();
    const feedback = document.querySelector<HTMLElement>("[data-calendar-feedback]")!;

    // 1. Range check displays status announcement and clears when a pointerdown happens outside rootRef (e.g. sidebar).
    holdNextSettings = true;
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));
    expect(within(feedback).getByText("空き状況を確認しています…")).toBeTruthy();
    expect(feedback.className).not.toContain("sr-only");

    fireEvent.pointerDown(document.body);
    expect(within(feedback).queryByText("空き状況を確認しています…")).toBeNull();
    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

    // 2. Window resize cancels pending range check too.
    releaseSettings = undefined;
    holdNextSettings = true;
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));
    expect(within(feedback).getByText("空き状況を確認しています…")).toBeTruthy();

    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(within(feedback).queryByText("空き状況を確認しています…")).toBeNull();
    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

    // 3. Closing-animation [role="dialog"][data-state="closed"] must not prevent focus return when direct manipulation shuts off.
    fireEvent.click(booking, { detail: 1 });
    const detail = await screen.findByRole("dialog", { name: "予約詳細" });
    fireEvent.click(within(detail).getByRole("button", { name: "閉じる" }));
    const moveHandle = await screen.findByRole("button", { name: "予約を移動" });
    moveHandle.focus();
    expect(document.activeElement).toBe(moveHandle);

    document.body.append(closingDialog);
    settingsDirect = false;
    await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
    await waitFor(() => expect(screen.queryByRole("button", { name: "予約を移動" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(booking));
  } finally {
    closingDialog.remove();
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T020: 直接操作が停止中でもドラッグ直後のクリックを抑止して通常クリックを維持し、preview 中の停止通知では理由を表示する", async () => {
  let settingsDirect = false;
  let releasePreview: ((res: Response) => void) | undefined;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      return Response.json({
        ok: true,
        calendarV2DirectManipulation: settingsDirect,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    calendarV2DirectManipulation = false;
    const { client } = renderSchedule();
    const { booking, column } = await openTimeGrid();

    // 1. Direct manipulation off: drag >= 4px on slot or booking suppresses synthetic trailing click.
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();

    pointer("pointerDown", booking, 250);
    pointer("pointerMove", booking, 274);
    pointer("pointerUp", booking, 274);
    fireEvent.click(booking, { detail: 1 });
    expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull();

    // Plain clicks still open booking detail and slot creation.
    pointer("pointerDown", booking, 250);
    pointer("pointerUp", booking, 250);
    fireEvent.click(booking, { detail: 1 });
    const openedDetail = await screen.findByRole("dialog", { name: "予約詳細" });
    fireEvent.click(within(openedDetail).getByRole("button", { name: "閉じる" }));

    pointer("pointerDown", slot, 192);
    pointer("pointerUp", slot, 192);
    fireEvent.click(slot, { detail: 1 });
    const createDialog = await screen.findByRole("dialog", { name: "予約作成" });
    fireEvent.click(within(createDialog).getByRole("button", { name: "閉じる" }));

    // 2. While a drag preview is in flight, /settings flipping direct manipulation off announces cancellation.
    settingsDirect = true;
    await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
    await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy());

    previewResponse = () => new Promise<Response>((resolve) => {
      releasePreview = resolve;
    });
    dropHalfHourDown(booking);
    await waitFor(() => expect(releasePreview).toBeTypeOf("function"));

    settingsDirect = false;
    await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
    await waitFor(() => {
      expect(announcedAlert()).toBe("現在、ドラッグでの変更は停止しています。予約詳細のフォームから変更してください。");
    });

    await act(async () => {
      releasePreview?.(previewHalfHour());
    });
    expect(screen.queryByRole("alertdialog", { name: "予約の変更を確認" })).toBeNull();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T021: 変更機能の停止ラッチ後、visibilitychange で /me が復旧を返すと直接操作が復帰する", async () => {
  previewResponse = () => Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 });
  renderSchedule();
  const { booking } = await openTimeGrid();

  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);

  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();

  wake("2026-11-23T01:05:00.000Z");

  await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy());
  expect(screen.queryByText("現在、予約の日時を変更できません。")).toBeNull();
});

async function openNotesWhileMeRetrying() {
  previewResponse = () => Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 });
  const { client } = renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();

  detailResponse = () => Response.json({ ok: true, reservation: {
    ...reservation,
    visits: [{ id: "visit-1", visitedAt: START, visitSource: "reservation", status: "valid", treatmentNotes: "保存済みメモ" }],
  } });
  fireEvent.click(booking);
  fireEvent.click(await screen.findByRole("button", { name: "編集" }));
  return { client, notes: screen.getByRole("textbox", { name: "施術メモ" }) };
}

it.each(["保存", "キャンセル"])("T021: 施術メモの下書きがある間は /me の自動再取得を止め、%s すると再開する", async (action) => {
  const { client, notes } = await openNotesWhileMeRetrying();
  const putNotes = "/api/admin/customers/c1/visits/visit-1/notes";
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (url === putNotes && init?.method === "PUT") return Response.json({ ok: true });
    return baseFetch(url, init);
  });
  try {
    fireEvent.change(notes, { target: { value: "未保存の施術メモ" } });
    const meReads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/admin/me").length;
    const readsBeforeWake = meReads();

    calendarV2 = false;
    wake("2026-11-23T01:05:00.000Z");
    expect(meReads()).toBe(readsBeforeWake);
    expect(notes).toHaveProperty("value", "未保存の施術メモ");

    const notesSection = screen.getByRole("heading", { name: "施術メモ" }).parentElement!;
    fireEvent.click(within(notesSection).getByRole("button", { name: action }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "施術メモ" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "予約詳細" })).toBeTruthy();

    wake("2026-11-23T01:06:00.000Z");
    await waitFor(() => expect(client.getQueryData(["auth", "me"])).toMatchObject({ calendarV2: false }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull());
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T021: 施術メモの入力開始時に進行中の /me 自動再取得を取り消す", async () => {
  const { client, notes } = await openNotesWhileMeRetrying();
  const baseFetch = fetchMock.getMockImplementation()!;
  let reply: (() => void) | undefined;
  fetchMock.mockImplementation(async (url, init) => {
    if (url !== "/api/admin/me") return baseFetch(url, init);
    const response = await baseFetch(url, init);
    return new Promise<Response>((resolve) => { reply = () => resolve(response); });
  });
  try {
    calendarV2 = false;
    // With an unchanged memo the open editor still allows recovery to start.
    wake("2026-11-23T01:05:00.000Z");
    await waitFor(() => expect(reply).toBeTypeOf("function"));

    fireEvent.change(notes, { target: { value: "未保存の施術メモ" } });
    await act(async () => { reply?.(); });

    expect(client.getQueryData(["auth", "me"])).toMatchObject({ calendarV2: true });
    expect(screen.getByRole("textbox", { name: "施術メモ" })).toHaveProperty("value", "未保存の施術メモ");
  } finally {
    reply?.();
    fetchMock.mockImplementation(baseFetch);
  }
});

it.each(["キャンセル", "閉じる"])("メニュー編集中は /me の自動再取得から下書きを守り、%s で再開する", async (action) => {
  menuChange = true;
  previewResponse = () => Response.json({ ok: false, reason: "feature_disabled" }, { status: 404 });
  const { client } = renderSchedule();
  const { booking } = await openTimeGrid();
  dropHalfHourDown(booking);
  await screen.findByText("現在、予約の日時を変更できません。");
  fireEvent.click(booking);
  const entry = await screen.findByRole<HTMLButtonElement>("button", { name: "メニューを変更" });
  await waitFor(() => expect(entry.disabled).toBe(false));

  const baseFetch = fetchMock.getMockImplementation()!;
  let reply: ((response: Response) => void) | undefined;
  fetchMock.mockImplementationOnce((url, init) =>
    url === "/api/admin/me" ? new Promise<Response>((resolve) => { reply = resolve; }) : baseFetch(url, init),
  );
  const meReads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/admin/me");
  const readsBeforeWake = meReads().length;
  calendarV2 = false;
  wake("2026-11-23T01:05:00.000Z");
  await waitFor(() => expect(reply).toBeTypeOf("function"));
  const retry = meReads()[readsBeforeWake][1]?.signal;

  try {
    fireEvent.click(entry);
    const dialog = within(await screen.findByRole("dialog", { name: "メニューを変更" }));
    fireEvent.click(await dialog.findByRole("checkbox", { name: /カット/, checked: true }));
    expect(retry?.aborted).toBe(true);
    await act(async () => { reply?.(await baseFetch("/api/admin/me")); });

    wake("2026-11-23T01:06:00.000Z");
    expect(meReads()).toHaveLength(readsBeforeWake + 1);
    expect(dialog.getByRole("checkbox", { name: /カット/, checked: false })).toBeTruthy();
    expect(client.getQueryData(["auth", "me"])).toMatchObject({ calendarV2: true });

    fireEvent.click(dialog.getByRole("button", { name: action }));
    expect(screen.queryByRole("dialog", { name: "メニューを変更" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "予約詳細" })).toBeTruthy();

    wake("2026-11-23T01:07:00.000Z");
    await waitFor(() => expect(client.getQueryData(["auth", "me"])).toMatchObject({ calendarV2: false }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "予約詳細" })).toBeNull());
  } finally {
    reply?.(await baseFetch("/api/admin/me"));
  }
});

it("T022: direct_manipulation_disabled の dragError と notice は directAllowed 復帰で自動消去される", async () => {
  let settingsDirect = true;
  let holdNextSettings = false;
  let releaseSettings: ((res: Response) => void) | undefined;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings") {
      if (holdNextSettings) {
        holdNextSettings = false;
        return new Promise<Response>((resolve) => {
          releaseSettings = resolve;
        });
      }
      return Response.json({
        ok: true,
        calendarV2DirectManipulation: settingsDirect,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    const { client } = renderSchedule();
    const { booking, column } = await openTimeGrid();
    const feedback = document.querySelector<HTMLElement>("[data-calendar-feedback]")!;
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });

    // 1. dragError.directDisabled clears when directAllowed becomes true again.
    holdNextSettings = true;
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));

    settingsDirect = false;
    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: false,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(await within(feedback).findByText("現在、予定表の直接操作は停止しています。空き枠のタップや「予約を追加」から作成してください。")).toBeTruthy();

    settingsDirect = true;
    await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
    await waitFor(() => expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy());
    expect(within(feedback).queryByText("現在、予定表の直接操作は停止しています。空き枠のタップや「予約を追加」から作成してください。")).toBeNull();

    // 2. notice.directDisabled from preview clears when directAllowed becomes true again.
    previewResponse = () => Response.json({ ok: false, reason: "direct_manipulation_disabled" }, { status: 404 });
    dropHalfHourDown(booking);
    await waitFor(() => {
      expect(announcedAlert()).toBe("現在、ドラッグでの変更は停止しています。予約詳細のフォームから変更してください。");
    });

    await act(async () => { await client.invalidateQueries({ queryKey: ["settings"] }); });
    await waitFor(() => {
      expect(announcedAlert()).toBeUndefined();
    });
    expect(booking.querySelector("[data-calendar-resize-grip]")).toBeTruthy();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T023: 直接操作停止中のドラッグ中に window.resize が起きても直後の合成クリックを抑止し、通常の単クリックは維持する", async () => {
  calendarV2DirectManipulation = false;
  renderSchedule();
  const { column } = await openTimeGrid();
  const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });

  pointer("pointerDown", slot, 192);
  pointer("pointerMove", slot, 216);
  act(() => { window.dispatchEvent(new Event("resize")); });
  pointer("pointerUp", slot, 216);
  fireEvent.click(slot, { detail: 1 });
  expect(screen.queryByRole("dialog")).toBeNull();

  pointer("pointerDown", slot, 192);
  pointer("pointerUp", slot, 192);
  fireEvent.click(slot, { detail: 1 });
  expect(await screen.findByRole("dialog", { name: "予約作成" })).toBeTruthy();
});

it("T024: 空き範囲の確認中にスクロールが起きると進行中の確認をキャンセルする", async () => {
  let holdNextSettings = false;
  let releaseSettings: ((res: Response) => void) | undefined;
  const baseFetch = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    const path = new URL(String(url), "http://admin.test");
    if (path.pathname === "/api/admin/settings" && holdNextSettings) {
      holdNextSettings = false;
      return new Promise<Response>((resolve) => {
        releaseSettings = resolve;
      });
    }
    return baseFetch(String(url), init);
  });
  try {
    renderSchedule();
    const { scroller, column } = await openTimeGrid();
    const feedback = document.querySelector<HTMLElement>("[data-calendar-feedback]")!;
    const slot = within(column).getByRole("button", { name: /10:00 本店に予約を追加/ });

    holdNextSettings = true;
    pointer("pointerDown", slot, 192);
    pointer("pointerMove", slot, 216);
    pointer("pointerUp", slot, 216);
    fireEvent.click(slot, { detail: 1 });
    await waitFor(() => expect(releaseSettings).toBeTypeOf("function"));
    expect(within(feedback).getByText("空き状況を確認しています…")).toBeTruthy();

    act(() => { fireEvent.scroll(scroller); });
    expect(within(feedback).queryByText("空き状況を確認しています…")).toBeNull();
    await act(async () => {
      releaseSettings?.(Response.json({
        ok: true,
        calendarV2DirectManipulation: true,
        settings: { ...settings, stores: settings.stores.map((store) => ({ ...store, googleCalendarId })) },
      }));
    });
    expect(screen.queryByRole("dialog", { name: "予約作成" })).toBeNull();
  } finally {
    fetchMock.mockImplementation(baseFetch);
  }
});

it("T025: unsupported_contract による停止は visibilitychange で /me が有効を返しても解除しない", async () => {
  previewResponse = () => Response.json({ ok: false, reason: "unsupported_contract" }, { status: 400 });
  const { client } = renderSchedule();
  const { booking } = await openTimeGrid();

  pointer("pointerDown", booking, 250);
  pointer("pointerMove", booking, 274);
  pointer("pointerUp", booking, 274);

  expect(await screen.findByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();

  const meBefore = fetchMock.mock.calls.filter(([url]) => new URL(String(url), "http://admin.test").pathname === "/api/admin/me").length;
  await act(async () => { await client.refetchQueries({ queryKey: ["auth", "me"] }); });
  wake("2026-11-23T01:05:00.000Z");
  await waitFor(() => {
    const meAfter = fetchMock.mock.calls.filter(([url]) => new URL(String(url), "http://admin.test").pathname === "/api/admin/me").length;
    expect(meAfter).toBeGreaterThan(meBefore);
  });

  expect(screen.getByText("現在、予約の日時を変更できません。")).toBeTruthy();
  expect(booking.querySelector("[data-calendar-resize-grip]")).toBeNull();
});
