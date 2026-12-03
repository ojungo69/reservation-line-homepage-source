import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomerDetail } from "@/types/api";

// The V2 calendar's look of the customer chart (spec 008 T015b). Without the look prop nothing changes.
let customer: CustomerDetail;
const noOp = vi.fn();

vi.mock("react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ isPrivileged: true }) }));
vi.mock("@/hooks/use-reservations", () => ({
  useReservations: () => ({ data: { ok: true, reservations: [] }, isPending: false, isError: false, refetch: vi.fn() }),
}));
vi.mock("@/hooks/use-stores", () => ({ useStores: () => ({ stores: [{ id: "store-1", name: "新宿店" }] }) }));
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
vi.mock("@/components/schedule/reservation-detail-panel", () => ({
  ReservationDetailPanel: ({ look, reservationId }: { look?: string; reservationId: string | null }) =>
    reservationId ? <div data-testid="nested-reservation" data-look={look} /> : null,
}));
vi.mock("@/components/customers/link-line-from-card-dialog", () => ({ LinkLineFromCardDialog: () => null }));

import { CustomerDetailPanel } from "./customer-detail-panel";

const cls = (el: HTMLElement) => el.className;

beforeEach(() => {
  customer = {
    id: "customer-1",
    displayName: "顧客 花子",
    displayNameKana: "コキャク ハナコ",
    phoneNormalized: "09012345678",
    blockStatus: "active",
    memo: "常連",
    birthDate: null,
    gender: null,
    allergyNotes: "金属アレルギー",
    archivedAt: null,
    lineIdentities: [{ officialFriendStatus: "friend" }],
    validVisitCount: 1,
    visits: [{
      id: "visit-1", reservationId: null, storeId: "store-1", visitedAt: "2026-07-23", visitSource: "manual_import",
      status: "valid", treatmentNotes: "前回の施術", recordedBy: "オーナー",
    }],
    reservations: [],
    consentHistory: [],
    consentHistoryNextOffset: null,
    duplicateConsentHistory: [],
    nextReservation: null,
  } as unknown as CustomerDetail;
});

const renderPanel = (look?: "calendar-v2") =>
  render(<CustomerDetailPanel customerId="customer-1" onClose={() => {}} look={look} />);

describe("CustomerDetailPanel look=calendar-v2", () => {
  it("注意事項を最初に、予定表の注意の形で出す", () => {
    renderPanel("calendar-v2");
    const summary = screen.getByText("金属アレルギー").closest("aside") as HTMLElement;
    expect(summary.querySelector("h4")?.textContent).toBe("注意事項");
    const caution = screen.getByText("金属アレルギー").closest("p") as HTMLElement;
    expect(cls(caution)).toContain("text-cal-alert");
    expect(cls(caution)).toContain("border-cal-alert/40");
    expect(cls(caution)).not.toContain("amber");
    expect(caution.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    // 顧客メモと次の予約は、そのあとに続く
    const headings = [...summary.querySelectorAll("h4")].map((h) => h.textContent);
    expect(headings.indexOf("注意事項")).toBe(0);
    expect(headings.indexOf("顧客メモ")).toBe(1);
    expect(headings.at(-1)).toBe("次の予約");
  });

  it("注意事項が無いときは注意の形にしない", () => {
    customer = { ...customer, allergyNotes: null };
    renderPanel("calendar-v2");
    const empty = screen.getByText("登録された注意事項はありません");
    expect(cls(empty)).toContain("text-muted-foreground");
    expect(cls(empty)).not.toContain("text-cal-alert");
    expect(cls(empty)).not.toContain("border");
  });

  it("バッジは文字つきで、LINE連携済みとアーカイブ済みは輪郭、ブロック中は注意の形", () => {
    customer = { ...customer, blockStatus: "blocked", archivedAt: "2026-08-01T00:00:00Z" };
    renderPanel("calendar-v2");
    for (const name of ["LINE連携済み", "アーカイブ済み"]) {
      expect(cls(screen.getByText(name))).toContain("border-cal-outline");
      expect(cls(screen.getByText(name))).toContain("text-cal-text");
    }
    const blocked = screen.getByText("ブロック中");
    expect(cls(blocked)).toContain("text-cal-alert");
    expect(cls(blocked)).toContain("border-cal-alert/40");
    expect(cls(blocked)).not.toContain("bg-destructive");
  });

  it("来店の状態のバッジは輪郭と文字、次の予約の状態は予定表の色", () => {
    customer = {
      ...customer,
      nextReservation: {
        id: "r1", startAt: "2026-12-05T01:00:00Z", status: "confirmed", serviceName: "カット",
        serviceNameSource: "snapshot", storeName: "新宿店",
      },
    } as unknown as CustomerDetail;
    renderPanel("calendar-v2");
    const visit = screen.getByText("来店済み");
    expect(cls(visit)).toContain("border-cal-outline");
    expect(cls(visit)).not.toContain("emerald");
    expect(cls(screen.getByText("確定"))).toContain("bg-cal-confirmed");
  });

  it("主操作は cal-primary、副操作は cal-outline の縁、破壊的な操作はそのまま", () => {
    renderPanel("calendar-v2");
    expect(cls(screen.getByRole("button", { name: "＋ 予約を追加" }))).toContain("bg-cal-primary");
    expect(cls(screen.getByRole("button", { name: "基本情報を編集" }))).toContain("border-cal-outline");
    expect(cls(screen.getByRole("button", { name: "ブロック" }))).toContain("bg-destructive");
    expect(cls(screen.getByRole("button", { name: "完全に削除" }))).toContain("bg-destructive");
  });

  it("保存ボタンは cal-primary で、入力欄は 16px 以上・角丸 8px", async () => {
    const user = userEvent.setup();
    renderPanel("calendar-v2");
    await user.click(screen.getByRole("button", { name: "編集" }));
    const memo = screen.getByRole("textbox", { name: "顧客メモ" });
    expect(cls(memo)).toContain("rounded-[8px]");
    expect(cls(memo)).toContain("text-base");
    expect(cls(memo)).toContain("md:text-base");
    expect(cls(screen.getByRole("button", { name: "保存" }))).toContain("bg-cal-primary");
  });

  it("使っているタブは cal-primary、顧客名は太さ 600、面は角丸 24px と cal-grid の縁", () => {
    renderPanel("calendar-v2");
    expect(cls(screen.getByRole("tab", { name: "来店・施術記録" }))).toContain("data-[state=active]:bg-cal-primary");
    expect(cls(screen.getByRole("tab", { name: "来店・施術記録" }))).toContain("data-[state=active]:text-cal-on-primary");
    const name = screen.getByRole("heading", { level: 1 });
    expect(cls(name)).toContain("font-semibold");
    expect(cls(name)).not.toContain("font-bold");
    const card = screen.getByRole("heading", { name: "履歴" }).parentElement as HTMLElement;
    expect(cls(card)).toContain("rounded-[24px]");
    expect(cls(card)).toContain("border-cal-grid");
    expect(cls(card)).not.toContain("bg-card");
    const root = screen.getByRole("region", { name: "顧客カルテ" });
    expect(root.getAttribute("data-look")).toBe("calendar-v2");
    expect(cls(root)).toContain("text-cal-text");
  });

  it("来店の追加の店舗選択は入力欄の形、施術メモなしは薄くしない、開いた予約詳細にも同じ見た目を渡す", async () => {
    const user = userEvent.setup();
    customer = {
      ...customer,
      visits: [{ ...customer.visits[0], treatmentNotes: null }],
      nextReservation: {
        id: "r1", startAt: "2026-12-05T01:00:00Z", status: "confirmed", serviceName: "カット",
        serviceNameSource: "snapshot", storeName: "新宿店",
      },
    } as unknown as CustomerDetail;
    renderPanel("calendar-v2");
    expect(cls(screen.getByText("施術メモなし"))).not.toContain("/60");
    await user.click(screen.getByRole("button", { name: "来店履歴を追加" }));
    expect(cls(screen.getByRole("combobox", { name: "店舗" }))).toContain("rounded-[8px]");
    await user.click(screen.getByRole("button", { name: "予約詳細を見る →" }));
    expect(screen.getByTestId("nested-reservation").getAttribute("data-look")).toBe("calendar-v2");
  });

  it("今の動きは変えない: 予約詳細に戻るは残り、下書きの確認も出る", async () => {
    const user = userEvent.setup();
    render(<CustomerDetailPanel customerId="customer-1" onClose={() => {}} originReservationId="r1" returnToSchedule look="calendar-v2" />);
    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox"), "書きかけ");
    await user.click(screen.getByRole("button", { name: "予約詳細に戻る" }));
    expect(screen.getByText("書きかけの入力があります")).toBeTruthy();
  });
});

describe("CustomerDetailPanel without the look", () => {
  it("今のクラスのまま", () => {
    customer = { ...customer, blockStatus: "blocked", archivedAt: "2026-08-01T00:00:00Z" };
    renderPanel();
    const region = screen.getByRole("region", { name: "顧客カルテ" });
    expect(region.hasAttribute("data-look")).toBe(false);
    expect(cls(region)).not.toContain("cal-");
    expect(cls(screen.getByText("金属アレルギー").closest("p") as HTMLElement)).toContain("amber");
    expect(cls(screen.getByText("LINE連携済み"))).toContain("emerald");
    expect(cls(screen.getByText("ブロック中"))).toContain("destructive");
    expect(cls(screen.getByRole("heading", { level: 1 }))).toContain("font-bold");
    expect(cls(screen.getByRole("tab", { name: "来店・施術記録" }))).toContain("data-[state=active]:bg-primary");
    const card = screen.getByRole("heading", { name: "履歴" }).parentElement as HTMLElement;
    expect(cls(card)).toContain("rounded-lg");
    expect(cls(card)).toContain("bg-card");
    expect(cls(within(region).getByRole("button", { name: "顧客一覧に戻る" }))).not.toContain("cal-");
  });

  it("入力欄と主操作も今のまま", async () => {
    const user = userEvent.setup();
    renderPanel();
    expect(cls(screen.getByRole("button", { name: "＋ 予約を追加" }))).not.toContain("cal-");
    await user.click(screen.getByRole("button", { name: "編集" }));
    expect(cls(screen.getByRole("textbox", { name: "顧客メモ" }))).not.toContain("rounded-[8px]");
  });
});
