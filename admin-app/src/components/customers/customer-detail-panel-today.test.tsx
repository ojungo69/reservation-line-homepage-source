import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomerDetail } from "@/types/api";

// The today's reservations column beside the V2 chart (spec 008 T015c): the panel's side.
let customer: CustomerDetail;
const noOp = vi.fn();
const requested = vi.hoisted(() => ({ dates: [] as string[] }));

vi.mock("react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ isPrivileged: true }) }));
vi.mock("@/hooks/use-stores", () => ({ useStores: () => ({ stores: [{ id: "store-1", name: "新宿店" }], selectedStoreId: "store-1" }) }));
vi.mock("@/hooks/use-reservations", () => ({
  useReservations: (date: string) => {
    requested.dates.push(date);
    const base = { source: "web", storeId: "store-1", storeName: "新宿店", serviceId: "m", serviceName: "カット", resourceId: "x", resourceName: "席", endAt: "2026-12-01T09:00:00Z", lineFriendStatus: null, cancellationFeeUnpaidAt: null, status: "confirmed" };
    return {
      data: { ok: true, reservations: [
        { ...base, id: "r-self", customerId: "customer-1", customerDisplayName: "顧客 花子", startAt: "2026-12-01T01:00:00Z" },
        { ...base, id: "r-other", customerId: "customer-2", customerDisplayName: "別の 客", startAt: "2026-12-01T02:00:00Z" },
      ] },
      isPending: false, isError: false, refetch: vi.fn(),
    };
  },
}));
vi.mock("@/hooks/use-customers", () => ({
  useCustomerDetail: () => ({ data: { ok: true, customer }, isPending: false, isError: false, refetch: vi.fn() }),
  useCustomerReservationsPage: () => ({ mutate: noOp, isPending: false }),
  useCustomerVisitsPage: () => ({ mutate: noOp, mutateAsync: noOp, isPending: false }),
  useCustomerConsentsPage: () => ({ mutate: noOp, isPending: false }),
  useCustomerReferrerUpdate: () => ({ mutate: noOp, isPending: false }),
  useCustomerMemoUpdate: () => ({ mutate: noOp, isPending: false }),
  useCustomerProfileUpdate: () => ({ mutate: noOp, isPending: false }),
  useCustomerBlockAction: () => ({ mutate: noOp, isPending: false }),
  useCustomerArchiveAction: () => ({ mutate: noOp, isPending: false }),
  useVisitNotesUpdate: () => ({ mutate: noOp, isPending: false }),
  useAddCustomerVisit: () => ({ mutate: noOp, isPending: false }),
  useUpdateCustomerVisit: () => ({ mutate: noOp, isPending: false }),
  useDeleteCustomerVisit: () => ({ mutate: noOp, isPending: false }),
  useCustomerDelete: () => ({ mutate: noOp, isPending: false }),
}));
vi.mock("@/components/schedule/reservation-detail-panel", () => ({ ReservationDetailPanel: () => null }));
vi.mock("@/components/customers/link-line-from-card-dialog", () => ({ LinkLineFromCardDialog: () => null }));

import { CustomerDetailPanel } from "./customer-detail-panel";

const onSwitch = vi.fn();
const renderPanel = (look?: "calendar-v2") =>
  render(<CustomerDetailPanel customerId="customer-1" onClose={() => {}} originReservationId="r-self" look={look} onSwitchCustomer={onSwitch} />);

beforeEach(() => {
  requested.dates = [];
  onSwitch.mockClear();
  customer = {
    id: "customer-1", displayName: "顧客 花子", displayNameKana: null, phoneNormalized: "09012345678", blockStatus: "active",
    memo: "常連", birthDate: null, gender: null, allergyNotes: null, archivedAt: null, lineIdentities: [], validVisitCount: 0,
    visits: [], reservations: [], consentHistory: [], consentHistoryNextOffset: null, duplicateConsentHistory: [], nextReservation: null,
  } as unknown as CustomerDetail;
});

describe("CustomerDetailPanel today's reservations column", () => {
  it("look を渡さないときは列も取得も無い", () => {
    renderPanel();
    expect(screen.queryByRole("heading", { name: "今日の予約" })).toBeNull();
    expect(screen.queryByText("別の 客")).toBeNull();
    expect(requested.dates).toEqual([]);
  });

  it("look を渡すと列を出し、開いているカルテの項目を aria-current にする", () => {
    renderPanel("calendar-v2");
    expect(screen.getByRole("heading", { name: "今日の予約" })).toBeTruthy();
    expect(requested.dates.length).toBeGreaterThan(0);
    const current = screen.getAllByRole("button").filter((b) => b.getAttribute("aria-current") === "true");
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toContain("顧客 花子");
  });

  it("書きかけが無ければ、別の項目を押してすぐ onSwitchCustomer を呼ぶ", async () => {
    const user = userEvent.setup();
    renderPanel("calendar-v2");
    await user.click(screen.getByRole("button", { name: /別の 客/ }));
    expect(onSwitch).toHaveBeenCalledExactlyOnceWith("customer-2", "r-other");
    expect(screen.queryByText("書きかけの入力があります")).toBeNull();
  });

  it("書きかけがあれば破棄確認を開き、確認したときだけ切り替える", async () => {
    const user = userEvent.setup();
    renderPanel("calendar-v2");
    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox"), "書きかけ");
    await user.click(screen.getByRole("button", { name: /別の 客/ }));
    expect(screen.getByText("書きかけの入力があります")).toBeTruthy();
    expect(onSwitch).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "破棄して切り替える" }));
    expect(onSwitch).toHaveBeenCalledExactlyOnceWith("customer-2", "r-other");
  });

  it("確認でやめれば何も変えず、書きかけも残る", async () => {
    const user = userEvent.setup();
    renderPanel("calendar-v2");
    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox"), "書きかけ");
    await user.click(screen.getByRole("button", { name: /別の 客/ }));
    await user.click(screen.getByRole("button", { name: "編集に戻る" }));
    expect(onSwitch).not.toHaveBeenCalled();
    expect(screen.queryByText("書きかけの入力があります")).toBeNull();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain("書きかけ");
  });

  it("開いているカルテ自身の項目を押しても何もしない", async () => {
    const user = userEvent.setup();
    renderPanel("calendar-v2");
    await user.click(screen.getByRole("button", { name: /顧客 花子/ }));
    expect(onSwitch).not.toHaveBeenCalled();
  });
});
