import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Reservation } from "@/types/api";

// The today's reservations column beside the V2 chart (spec 008 T015c).
const state = vi.hoisted(() => ({
  dates: [] as string[],
  reservations: [] as unknown[],
  pending: false,
  error: false,
  refetch: vi.fn(),
  selectedStoreId: null as string | null,
}));

vi.mock("@/hooks/use-reservations", () => ({
  useReservations: (date: string) => {
    state.dates.push(date);
    return {
      data: state.pending || state.error ? undefined : { ok: true, reservations: state.reservations },
      isPending: state.pending,
      isError: state.error,
      refetch: state.refetch,
    };
  },
}));
vi.mock("@/hooks/use-stores", () => ({ useStores: () => ({ selectedStoreId: state.selectedStoreId }) }));

import { TodayReservations } from "./today-reservations";

const make = (over: Partial<Reservation>): Reservation => ({
  id: "r1", status: "confirmed", source: "web", storeId: "s1", storeName: "新宿店", serviceId: "m1", serviceName: "カット",
  resourceId: "x1", resourceName: "席1", startAt: "2026-12-01T01:00:00Z", endAt: "2026-12-01T02:00:00Z",
  customerId: "c1", customerDisplayName: "山田 花子", lineFriendStatus: null, cancellationFeeUnpaidAt: null, ...over,
});

const onSelect = vi.fn();
const renderColumn = (props: { customerId?: string; reservationId?: string | null; focusOnOpen?: boolean } = {}) =>
  render(<TodayReservations customerId={props.customerId ?? "c1"} reservationId={props.reservationId ?? null} onSelect={onSelect} focusOnOpen={props.focusOnOpen} />);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T03:00:00Z")); // JST 12:00 Tuesday
  Object.assign(state, { dates: [], pending: false, error: false, selectedStoreId: null, reservations: [] });
  state.refetch.mockClear();
  onSelect.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TodayReservations", () => {
  it("今日の JST の日付で取得し、見出しに日付を出す", () => {
    state.reservations = [make({})];
    renderColumn();
    expect(state.dates.every((d) => d === "2026-12-01")).toBe(true);
    expect(screen.getByRole("heading", { name: "今日の予約" })).toBeTruthy();
    expect(screen.getByText("12月1日 (火)")).toBeTruthy();
  });

  it("開始時刻順に出し、キャンセル・却下・期限切れ・来店なしは出さない", () => {
    state.reservations = [
      make({ id: "late", startAt: "2026-12-01T06:00:00Z", customerDisplayName: "遅い 客" }),
      make({ id: "early", startAt: "2026-12-01T00:30:00Z", customerDisplayName: "早い 客" }),
      ...["cancelled_by_admin", "cancelled_by_customer", "rejected", "expired", "no_show"].map((status) =>
        make({ id: status, status, customerDisplayName: `隠す ${status}` })),
    ];
    renderColumn();
    const names = within(screen.getByRole("list")).getAllByRole("button").map((b) => b.textContent);
    expect(names).toHaveLength(2);
    expect(names[0]).toContain("早い 客");
    expect(names[0]).toContain("09:30");
    expect(names[1]).toContain("遅い 客");
    expect(screen.queryByText(/隠す/)).toBeNull();
  });

  it("選んだ店舗の予約だけを出し、店舗名は付けない", () => {
    state.selectedStoreId = "s1";
    state.reservations = [make({ id: "a" }), make({ id: "b", storeId: "s2", storeName: "渋谷店", customerDisplayName: "他店 客" })];
    renderColumn();
    expect(screen.queryByText(/他店/)).toBeNull();
    expect(screen.queryByText("新宿店")).toBeNull();
  });

  it("全店舗のときは全店舗を出し、各項目に店舗名を付ける", () => {
    state.reservations = [make({ id: "a" }), make({ id: "b", storeId: "s2", storeName: "渋谷店", customerDisplayName: "他店 客" })];
    renderColumn();
    expect(screen.getByText("新宿店")).toBeTruthy();
    expect(screen.getByText("渋谷店")).toBeTruthy();
  });

  it("顧客名は太さ 600、メニュー名を出す。確定以外は状態を文字で言うバッジを付ける", () => {
    state.reservations = [
      make({ id: "a", customerDisplayName: "確定 客" }),
      make({ id: "b", status: "pending_approval", customerDisplayName: "待ち 客" }),
      make({ id: "c", status: "completed", customerDisplayName: "完了 客" }),
    ];
    renderColumn();
    expect(screen.getByText("確定 客").className).toContain("font-semibold");
    expect(screen.getAllByText("カット")).toHaveLength(3);
    expect(screen.queryByText("確定")).toBeNull();
    expect(screen.getByText("承認待ち").className).toContain("bg-cal-pending");
    expect(screen.getByText("完了").className).toContain("text-cal-text");
  });

  it("起点の予約を aria-current にし、起点が無ければ開いている顧客の最初の予約を使う", () => {
    state.reservations = [
      make({ id: "a", customerId: "c2", customerDisplayName: "他 客", startAt: "2026-12-01T00:00:00Z" }),
      make({ id: "b", startAt: "2026-12-01T05:00:00Z" }),
      make({ id: "c", startAt: "2026-12-01T02:00:00Z" }),
    ];
    const { unmount } = renderColumn({ reservationId: "b" });
    const current = () => screen.getAllByRole("button").filter((b) => b.getAttribute("aria-current") === "true");
    expect(current()).toHaveLength(1);
    expect(current()[0].textContent).toContain("14:00");
    expect(current()[0].className).toContain("bg-cal-selected");
    unmount();
    renderColumn();
    expect(current()).toHaveLength(1);
    expect(current()[0].textContent).toContain("11:00");
  });

  it("別の項目を押すと顧客と予約の ID で onSelect を呼び、開いている項目では呼ばない", async () => {
    vi.useRealTimers();
    state.reservations = [make({ id: "a", customerId: "c2", customerDisplayName: "他 客" }), make({ id: "b", startAt: "2026-12-01T05:00:00Z" })];
    renderColumn({ reservationId: "b" });
    await userEvent.click(screen.getByRole("button", { name: /他 客/ }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("c2", "a");
    onSelect.mockClear();
    await userEvent.click(screen.getByRole("button", { name: /山田 花子/ }));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("起点が無いときは、開いている顧客の強調した項目を押すと、その予約を起点にする", async () => {
    vi.useRealTimers();
    state.reservations = [make({ id: "b", startAt: "2026-12-01T05:00:00Z" })];
    renderColumn();
    const item = screen.getByRole("button", { name: /山田 花子/ });
    expect(item.getAttribute("aria-current")).toBe("true");
    await userEvent.click(item);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("c1", "b");
  });

  it("顧客の無い項目はボタンにしない", () => {
    state.reservations = [make({ customerId: "" as string, customerDisplayName: "顧客なし" })];
    renderColumn();
    expect(screen.queryByRole("button", { name: /顧客なし/ })).toBeNull();
    expect(screen.getByText("顧客なし")).toBeTruthy();
  });

  it("狭い画面の切替ボタンは件数を出し、aria-expanded で畳み、リストを出し入れする", async () => {
    vi.useRealTimers();
    state.reservations = [make({ id: "a" }), make({ id: "b", customerDisplayName: "二人目" })];
    renderColumn();
    const toggle = screen.getByRole("button", { name: "今日の予約（2件）" });
    const panel = document.getElementById(toggle.getAttribute("aria-controls") ?? "") as HTMLElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.className).toContain("hidden");
    expect(panel.className).toContain("lg:block");
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("現在の項目には hover の薄い色を付けず、ほかの項目には付ける", () => {
    state.reservations = [make({ id: "a", customerId: "c2", customerDisplayName: "他 客" }), make({ id: "b", startAt: "2026-12-01T05:00:00Z" })];
    renderColumn({ reservationId: "b" });
    expect(screen.getByRole("button", { name: /山田 花子/ }).className).not.toContain("hover:bg-cal-selected/10");
    expect(screen.getByRole("button", { name: /他 客/ }).className).toContain("hover:bg-cal-selected/10");
  });

  it("狭い画面では、開いている項目を押してもリストを畳む（onSelect は呼ばない）", async () => {
    vi.useRealTimers();
    state.reservations = [make({ id: "b", startAt: "2026-12-01T05:00:00Z" })];
    renderColumn({ reservationId: "b" });
    const toggle = screen.getByRole("button", { name: "今日の予約（1件）" });
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: /山田 花子/ }));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(onSelect).not.toHaveBeenCalled();
    // The picked button is hidden with the list, so focus goes to the toggle, not to the page body.
    expect(document.activeElement).toBe(toggle);
  });

  it("狭い画面で同じ顧客の別の予約を選んでも、フォーカスは切替ボタンへ移る", async () => {
    vi.useRealTimers();
    state.reservations = [make({ id: "a" }), make({ id: "b", startAt: "2026-12-01T05:00:00Z" })];
    renderColumn({ reservationId: "b" });
    const toggle = screen.getByRole("button", { name: "今日の予約（2件）" });
    await userEvent.click(toggle);
    await userEvent.click(screen.getAllByRole("button", { name: /山田 花子/ })[0]);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("c1", "a");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);
  });

  it("別の顧客の予約から開き直したときは、狭い画面では切替ボタンへフォーカスを移す", () => {
    state.reservations = [make({ id: "a" })];
    renderColumn({ reservationId: "a", focusOnOpen: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "今日の予約（1件）" }));
  });

  it("広い画面では（切替ボタンが隠れている）、選んだ今の項目へフォーカスを移す", () => {
    // From lg up the toggle is display:none, which focus() skips. jsdom has no layout, so stand in for it.
    const focus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.hasAttribute("aria-controls")) focus.call(this, options);
    });
    state.reservations = [make({ id: "a" }), make({ id: "b", customerId: "c2", customerDisplayName: "他 客", startAt: "2026-12-01T05:00:00Z" })];
    renderColumn({ customerId: "c2", reservationId: "b", focusOnOpen: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /他 客/ }));
  });

  it("読み込みの途中ではフォーカスを動かさず、読み込めたら一度だけ移す", () => {
    state.pending = true;
    state.reservations = [make({ id: "a" })];
    const { rerender } = renderColumn({ reservationId: "a", focusOnOpen: true });
    expect(document.activeElement).toBe(document.body);
    state.pending = false;
    rerender(<TodayReservations customerId="c1" reservationId="a" onSelect={onSelect} focusOnOpen />);
    const toggle = screen.getByRole("button", { name: "今日の予約（1件）" });
    expect(document.activeElement).toBe(toggle);
    toggle.blur();
    rerender(<TodayReservations customerId="c1" reservationId="a" onSelect={onSelect} focusOnOpen />);
    expect(document.activeElement).toBe(document.body);
  });

  it("広い画面で取得に失敗したとき・選んだ項目が無いときは、列そのものへフォーカスを移す", () => {
    const focus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.hasAttribute("aria-controls")) focus.call(this, options);
    });
    state.error = true;
    const failed = renderColumn({ reservationId: "a", focusOnOpen: true });
    expect(document.activeElement).toBe(screen.getByRole("complementary", { name: "今日の予約" }));
    failed.unmount();
    state.error = false;
    state.reservations = [make({ id: "a", customerId: "c2", customerDisplayName: "他 客" })];
    renderColumn({ reservationId: "gone", focusOnOpen: true });
    expect(document.activeElement).toBe(screen.getByRole("complementary", { name: "今日の予約" }));
  });

  it("読み込みの間に利用者が別の所へ移ったら、フォーカスを奪わない", () => {
    state.pending = true;
    state.reservations = [make({ id: "a" })];
    const { rerender } = renderColumn({ reservationId: "a", focusOnOpen: true });
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    elsewhere.focus();
    state.pending = false;
    rerender(<TodayReservations customerId="c1" reservationId="a" onSelect={onSelect} focusOnOpen />);
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("読み込みの間に利用者がどこかを押したら、フォーカスが本文に戻っていても、あとから動かさない", () => {
    state.pending = true;
    state.reservations = [make({ id: "a" })];
    const { rerender } = renderColumn({ reservationId: "a", focusOnOpen: true });
    // A press on something that cannot take focus leaves focus on the body.
    fireEvent.pointerDown(document.body);
    state.pending = false;
    rerender(<TodayReservations customerId="c1" reservationId="a" onSelect={onSelect} focusOnOpen />);
    expect(document.activeElement).toBe(document.body);
  });

  it("ふつうに開いたときはフォーカスを動かさない", () => {
    state.reservations = [make({ id: "a" })];
    renderColumn({ reservationId: "a" });
    expect(document.activeElement).toBe(document.body);
  });

  it("読み込み中は文を出し、件数は出さない", () => {
    state.pending = true;
    renderColumn();
    expect(screen.getByText("読み込み中…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "今日の予約" })).toBeTruthy();
  });

  it("取得に失敗したら、もう一度試すボタンで再取得する", async () => {
    vi.useRealTimers();
    state.error = true;
    renderColumn();
    expect(screen.getByText("今日の予約を取得できませんでした。")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "もう一度試す" }));
    expect(state.refetch).toHaveBeenCalledTimes(1);
  });

  it("今日の予約が無いときは空の文を出す", () => {
    renderColumn();
    expect(screen.getByText("今日の予約はありません")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });
});
