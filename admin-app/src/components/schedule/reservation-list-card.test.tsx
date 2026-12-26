import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ReservationListCard } from "./reservation-list-card";
import { statusColor } from "@/lib/timeline";

const reservation = {
  id: "reservation-1",
  status: "confirmed",
  startAt: "2026-07-24T23:45:00+09:00",
  endAt: "2026-07-25T00:30:00+09:00",
  customerDisplayName: "山田 花子",
  serviceName: "カット / カラー",
  storeName: "渋谷店",
  resourceName: "担当 佐藤",
  cancellationFeeUnpaidAt: "2026-07-24T23:50:00+09:00",
};

describe("ReservationListCard", () => {
  it("深夜を跨ぐ予約の終了日と店舗・状態を読み、詳細を開ける", () => {
    const onDetails = vi.fn();
    render(<ReservationListCard reservation={reservation} onDetails={onDetails} />);

    const card = screen.getByRole("article");
    // 保存された終わりは 00:30。片付けの 5 分を除いた、施術の終わりを出す。
    expect(card.textContent).toContain("23:45–翌日 00:25");
    expect(card.textContent).toContain("山田 花子");
    expect(card.textContent).toContain("カット / カラー");
    expect(card.textContent).toContain("渋谷店");
    expect(card.textContent).not.toContain("担当 佐藤");
    expect(card.textContent).not.toContain(" · ");
    expect(card.textContent).toContain("確定");
    expect(card.textContent).toContain("キャンセル料未納");
    fireEvent.click(screen.getByRole("button", { name: "詳細" }));
    expect(onDetails).toHaveBeenCalledWith("reservation-1");
  });

  it("予約管理から顧客導線と既存操作ボタンを渡せる", () => {
    const onCustomerClick = vi.fn();
    const onApprove = vi.fn();
    render(
      <ReservationListCard
        reservation={{ ...reservation, status: "pending_approval" }}
        showDate
        onDetails={() => {}}
        onCustomerClick={onCustomerClick}
        actions={<button type="button" onClick={onApprove}>承認</button>}
      />,
    );

    expect(screen.getByRole("article").textContent).toContain("7月24日");
    fireEvent.click(screen.getByRole("button", { name: "山田 花子の顧客情報を開く" }));
    fireEvent.click(screen.getByRole("button", { name: "承認" }));
    expect(onCustomerClick).toHaveBeenCalledOnce();
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it("showStoreName を false にすると、店舗名もリソース名も出ず、店舗の行そのものが無い", () => {
    const { container } = render(<ReservationListCard reservation={reservation} showStoreName={false} onDetails={() => {}} />);

    const card = screen.getByRole("article");
    expect(card.textContent).not.toContain("渋谷店");
    expect(card.textContent).not.toContain("担当 佐藤");
    expect(container.querySelectorAll("p")).toHaveLength(3);
  });

  it("showStoreName を渡さないときは店舗名が出る", () => {
    render(<ReservationListCard reservation={reservation} onDetails={() => {}} />);

    expect(screen.getByText("渋谷店")).toBeTruthy();
  });
});

// Spec 008 T015a: the V2 calendar's look of the list card, chosen by the look prop.
describe("ReservationListCard look", () => {
  const COLOUR_CLASS = /\b(?:bg|text|border|ring)-(?:emerald|amber|red|green|blue|slate|gray|yellow|rose|zinc)-/;
  const v2 = (status: string, extra: Partial<typeof reservation> = {}, props: Record<string, unknown> = {}) =>
    render(<ReservationListCard reservation={{ ...reservation, status, cancellationFeeUnpaidAt: null, ...extra }} look="calendar-v2" onDetails={() => {}} {...props} />);

  it("確定と承認待ちは予定表の色、そのほかは色を使わない輪郭と文字のバッジで、ラベルを出す", () => {
    const { unmount } = v2("confirmed");
    expect(screen.getByText("確定").className).toContain("bg-cal-confirmed");
    expect(screen.getByText("確定").className).toContain("text-cal-on-confirmed");
    unmount();
    const pending = v2("pending_approval");
    const pendingClass = screen.getByText("承認待ち").className;
    expect(pendingClass).toContain("bg-cal-pending");
    expect(pendingClass).toContain("text-cal-on-pending");
    expect(pendingClass).toContain("border-cal-outline");
    pending.unmount();
    v2("cancelled_by_customer");
    const hidden = screen.getByText("顧客キャンセル").className;
    expect(hidden).toContain("border-cal-outline");
    expect(hidden).toContain("text-cal-text");
    expect(hidden).not.toMatch(/\bbg-cal-/);
    expect(hidden).not.toMatch(COLOUR_CLASS);
  });

  it("顧客名は太さ 600（押せるときも）、面は角丸 24px、キャンセル料未納は文字付きの注意の形", () => {
    const { unmount } = v2("confirmed", { cancellationFeeUnpaidAt: "2026-07-24T23:50:00+09:00" });
    const card = screen.getByRole("article");
    expect(card.dataset.look).toBe("calendar-v2");
    expect(card.className).toContain("rounded-[24px]");
    expect(screen.getByText("山田 花子").className).toContain("font-semibold");
    expect(screen.getByText("キャンセル料未納").className).toContain("text-cal-alert");
    unmount();
    v2("confirmed", {}, { onCustomerClick: () => {} });
    expect(screen.getByRole("button", { name: "山田 花子の顧客情報を開く" }).className).toContain("font-semibold");
  });

  it("詳細のボタンは今までのまま押せる", () => {
    const onDetails = vi.fn();
    render(<ReservationListCard reservation={reservation} look="calendar-v2" onDetails={onDetails} />);
    fireEvent.click(screen.getByRole("button", { name: "詳細" }));
    expect(onDetails).toHaveBeenCalledWith("reservation-1");
  });

  it("look を渡さないと、今までの色と形のまま", () => {
    render(<ReservationListCard reservation={reservation} onDetails={() => {}} />);
    const card = screen.getByRole("article");
    expect(card.dataset.look).toBeUndefined();
    expect(card.className).toBe("min-w-0 space-y-2 rounded-md border p-3");
    expect(card.innerHTML).not.toMatch(/\b(?:bg|text|border|ring)-cal-/);
    expect(screen.getByText("確定").className).toContain(statusColor("confirmed"));
  });
});
