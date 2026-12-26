import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReservationDetail } from "@/types/api";
import type { CalendarReschedule } from "@/hooks/use-calendar-reschedule";
import { api, ApiError, ApiOutcomeUnknownError } from "@/lib/api-client";
import { useReservationMenuChange } from "@/hooks/use-reservation-menu-change";
import { statusColor } from "@/lib/timeline";
import { createQueryWrapper, createTestQueryClient } from "@/test-utils/query-client";

const runAction = vi.fn();
const saveNotes = vi.fn();
const refetchReservation = vi.fn();
const updateCancellationFee = vi.fn();
let reservation: ReservationDetail;
let privileged = true;
let feePending = false;
let fetching = false;
let paused = false;
// The detail read failing while the booking is still shown, or the booking not shown at all (still loading, or failed).
let queryFailed = false;
let detailRead: "ready" | "pending" | "failed" = "ready";

vi.mock("@/hooks/use-reservations", () => ({
  useReservationDetail: () => detailRead === "ready"
    ? {
      data: { ok: true, reservation },
      isPending: false,
      isFetching: fetching,
      isPaused: paused,
      isError: queryFailed,
      refetch: refetchReservation,
    }
    : {
      data: undefined,
      isPending: detailRead === "pending",
      isFetching: false,
      isError: detailRead === "failed",
      refetch: refetchReservation,
    },
  useReservationAction: () => ({ mutate: runAction, isPending: false }),
  useUpdateTreatmentNotes: () => ({ mutate: saveNotes, isPending: false }),
  useReservationCancellationFee: () => ({
    mutate: updateCancellationFee,
    isPending: feePending,
  }),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ isPrivileged: privileged }),
}));

// 設定は試験ごとに差し替える（取得中・失敗は data を undefined にして表す）。
const settingsMock = vi.hoisted(() => ({
  result: { data: undefined as unknown, isPending: false, isError: false },
}));
vi.mock("@/hooks/use-settings", () => ({
  useSettings: () => settingsMock.result,
  // The save result's Google line reads the stores; these tests show no saved change.
  useSettingsSelect: () => ({ data: undefined }),
}));

const resourceRow = (id: string, active = true) => ({
  id,
  storeId: "store-1",
  name: id,
  resourceType: "chair",
  active,
});
function givenResources(resources: ReturnType<typeof resourceRow>[]) {
  settingsMock.result = { data: { ok: true, settings: { resources } }, isPending: false, isError: false };
}

vi.mock("./reservation-reschedule-dialog", () => ({
  ReservationRescheduleDialog: () => null,
}));

vi.mock("./reservation-duration-dialog", () => ({
  ReservationDurationDialog: () => null,
}));

// The real dialog is spec 011 T028; this stub shows that the panel opens it for the booking, and gives the
// two buttons and the refusal the panel's own tests need (T066, T072): what the dialog is handed is the panel's.
vi.mock("./reservation-menu-dialog", () => ({
  ReservationMenuDialog: ({ reservation, change, onClose }: {
    reservation: { id: string } | null;
    change?: { preview?: (serviceIds: string[]) => void; commit?: () => void; confirmation?: unknown; notice?: { text: string; error?: boolean } };
    onClose?: () => void;
  }) =>
    reservation ? (
      <div role="dialog" aria-label="メニュー変更ダイアログ（試験用）" data-reservation={reservation.id}>
        {/* The real dialog's キャンセル and Escape both call onClose (reservation-menu-dialog.test.tsx). */}
        <button type="button" onClick={() => onClose?.()}>閉じる（試験用）</button>
        <button type="button" onClick={() => change?.preview?.(["service-1"])}>確認（試験用）</button>
        {change?.confirmation !== undefined && <button type="button" onClick={() => change?.commit?.()}>変更する（試験用）</button>}
        {change?.notice?.error && <p role="alert">{change.notice.text}</p>}
      </div>
    ) : null,
}));

import { ReservationDetailPanel } from "./reservation-detail-panel";

// The announcement region (data-menu-change-announcement) repeats these words for assistive tech; the tests that use
// this are about what the detail shows.
const shown = (text: string) => screen.queryAllByText(text).filter((node) => !node.closest("[data-menu-change-announcement]"));

beforeEach(() => {
  runAction.mockReset();
  saveNotes.mockReset();
  refetchReservation.mockReset();
  refetchReservation.mockImplementation(async () => ({ data: { ok: true, reservation } }));
  updateCancellationFee.mockReset();
  privileged = true;
  feePending = false;
  fetching = false;
  paused = false;
  queryFailed = false;
  detailRead = "ready";
  givenResources([resourceRow("resource-1"), resourceRow("resource-2")]);
  reservation = {
    id: "reservation-1",
    status: "no_show",
    source: "admin",
    storeId: "store-1",
    storeName: "新宿店",
    serviceId: "service-1",
    serviceIds: ["service-1"],
    serviceName: "基本メニュー",
    resourceId: "resource-1",
    resourceName: "担当A",
    startAt: "2026-07-24T10:00:00+09:00",
    endAt: "2026-07-24T11:00:00+09:00",
    customerId: "customer-1",
    customerDisplayName: "予約 花子",
    customerDisplayNameKana: "ヨヤク ハナコ",
    phoneNormalized: "09012345678",
    lineFriendStatus: null,
    cancellationFeeUnpaidAt: null,
    googleSyncState: null,
    googleEventId: null,
    version: 1,
    reservationOrigin: "phone",
    customerMemo: null,
    customerAllergyNotes: null,
    customerPastNotes: [],
    customerPastNotesTruncated: false,
    visits: [{
      id: "visit-1",
      visitedAt: "2026-07-24",
      visitSource: "reservation",
      // DB の CHECK 上ありうるのは valid / voided だけ。実在しない値を使っていたため
      // 「バッジに英単語が出る」バグがテストを素通りしていた。
      status: "valid",
      treatmentNotes: "施術済み",
    }],
    audit: [],
    notifications: [],
    calendarSync: [],
    duplicateConsent: null,
  };
});

describe("ReservationDetailPanel", () => {
  it("予定表と同じ施術の終わりを出し、片付けを含む枠の解放を添える", () => {
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText(/10:00–10:55（枠の解放 11:00）$/)).toBeTruthy();
  });

  it("承認確認中に予約状態が変わった場合は理由を示して送信を止める", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval", lineFriendStatus: "friend" };
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "承認" }));
    reservation = { ...reservation, status: "confirmed" };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByRole("button", { name: "予約を承認する" })).toHaveProperty("disabled", true);
    expect(dialog.getByText("承認待ちではないため、承認できません。")).toBeTruthy();
    await user.click(dialog.getByRole("button", { name: "予約を承認する" }));
    expect(runAction).not.toHaveBeenCalled();
  });

  it("承認のinvalid_transitionでは確認ダイアログに確認点を残す", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval", lineFriendStatus: "friend" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "承認" }));
    await user.click(screen.getByRole("button", { name: "予約を承認する" }));
    await act(async () => { runAction.mock.calls[0]?.[1]?.onError?.(new ApiError(409, { reason: "invalid_transition" })); });
    expect(within(screen.getByRole("alertdialog")).getByRole("alert").textContent)
      .toBe("承認できません。LINEの友だち状態・承認期限・予約状態を再確認してください。");
  });

  it("承認が断られ、新しい版を読んで確認が閉じても、確認点は残る", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval", lineFriendStatus: "friend", version: 7 };
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "承認" }));
    await user.click(screen.getByRole("button", { name: "予約を承認する" }));
    await act(async () => { runAction.mock.calls[0]?.[1]?.onError?.(new ApiError(409, { reason: "invalid_transition" })); });
    reservation = { ...reservation, status: "expired", version: 8 };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("予約状態を再確認してください");
  });

  it("完了のinvalid_transitionでは承認用の確認点を表示しない", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "confirmed" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "完了" }));
    await user.click(screen.getByRole("button", { name: "完了にする" }));
    expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ action: "complete" }), expect.anything());
    await act(async () => { runAction.mock.calls[0][1].onError(new ApiError(409, { reason: "invalid_transition" })); });
    expect(within(screen.getByRole("alertdialog")).queryByRole("alert")).toBeNull();
  });

  it("承認でもinvalid_transition以外の失敗では承認用の確認点を表示しない", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval", lineFriendStatus: "friend" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "承認" }));
    await user.click(screen.getByRole("button", { name: "予約を承認する" }));
    expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ action: "approve" }), expect.anything());
    await act(async () => { runAction.mock.calls[0][1].onError(new ApiError(409, { reason: "stale_snapshot" })); });
    expect(within(screen.getByRole("alertdialog")).queryByRole("alert")).toBeNull();
  });

  it.each([
    { status: "pending_approval", action: "approve", label: "承認", confirm: "予約を承認する", destructive: false },
    { status: "pending_approval", action: "reject", label: "却下", confirm: "予約を却下する", destructive: true },
    { status: "confirmed", action: "complete", label: "完了", confirm: "完了にする", destructive: false },
    { status: "confirmed", action: "no-show", label: "来店なし", confirm: "来店なしにする", destructive: true },
    { status: "confirmed", action: "cancel", label: "キャンセル", confirm: "予約をキャンセルする", destructive: true },
    { status: "completed", action: "correct-no-show", label: "来店なしに訂正", confirm: "来店なしに訂正する", destructive: true },
    { status: "no_show", action: "restore-completed", label: "完了に戻す", confirm: "完了に戻す", destructive: false },
  ])("$labelの確認ボタンは操作名を示し、危険操作のスタイルと戻るボタンを持つ", async ({ status, action, label, confirm, destructive }) => {
    const user = userEvent.setup();
    reservation = { ...reservation, status, lineFriendStatus: "friend" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: label }));
    const dialog = within(screen.getByRole("alertdialog"));
    const confirmButton = dialog.getByRole("button", { name: confirm });
    expect(confirmButton.className.includes("bg-destructive")).toBe(destructive);
    expect(dialog.getByRole("button", { name: "戻る" })).toBeTruthy();
    expect(dialog.queryByRole("button", { name: "実行" })).toBeNull();
    await user.click(confirmButton);
    // どの操作も、画面で見た版にだけ行う。
    expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ action, expectedVersion: 1 }), expect.anything());
  });

  it.each(["blocked", "not_friend", "unknown", null])("表示用LINE状態%sの詳細でも予約自身の承認を禁止しない", async (status) => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval", lineFriendStatus: status };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "承認" })).toHaveProperty("disabled", false);
    await user.click(screen.getByRole("button", { name: "承認" }));
    await user.click(screen.getByRole("button", { name: "予約を承認する" }));
    expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ action: "approve" }), expect.anything());
  });

  it("承認可能な予約も任意の却下理由を送信できる", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval", lineFriendStatus: "friend" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "却下" }));
    await user.type(screen.getByLabelText("却下理由（任意・お客様に通知されます）"), "別日時をご案内します");
    await user.click(screen.getByRole("button", { name: "予約を却下する" }));
    expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ action: "reject", reason: "別日時をご案内します", expectedVersion: 1 }), expect.anything());
  });

  it("キャンセル料の未納・入金済み状態を更新する", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />,
    );

    await user.click(screen.getByRole("button", { name: "キャンセル料未納にする" }));
    expect(updateCancellationFee).toHaveBeenCalledWith({
      reservationId: "reservation-1",
      unpaid: true,
    });

    reservation = {
      ...reservation,
      cancellationFeeUnpaidAt: "2026-07-24T12:00:00Z",
    };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "入金済みにする" }));
    expect(updateCancellationFee).toHaveBeenLastCalledWith({
      reservationId: "reservation-1",
      unpaid: false,
    });
  });

  it("状態・処理中表示に応じて操作を隠す", () => {
    feePending = true;
    const { rerender } = render(
      <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "処理中..." })).toBeTruthy();

    reservation = { ...reservation, cancellationFeeUnpaidAt: "2026-07-24T12:00:00Z" };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "処理中..." })).toBeTruthy();

    // キャンセル料の記録は owner 限定ではない: staff (isPrivileged=false) にも出す。
    // バックエンドが自店舗スコープで許可しているため、画面ごとに可否が食い違わないようにする。
    privileged = false;
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "処理中..." })).toBeTruthy();

    privileged = true;
    feePending = false;
    reservation = { ...reservation, cancellationFeeUnpaidAt: null, status: "confirmed" };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByRole("button", { name: /キャンセル料/ })).toBeNull();
  });

  it("顧客メモは空でも見出しと「メモなし」を出す（アレルギーは null なら出さない）", () => {
    const { rerender } = render(
      <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />,
    );
    // 空でも見出しを消さないのが契約。消すと「メモが無い」と「壊れている」を
    // 現場が区別できない（実際にバグとして報告された）。
    // 「メモなし」は施術メモ側にも出る文言なので、顧客メモの見出しと同じブロックに
    // 入っていることまで見る（fixture の施術メモを空にした瞬間に別物を拾うため）。
    const memoLabel = screen.getByText("顧客メモ");
    expect(within(memoLabel.parentElement as HTMLElement).getByText("メモなし")).toBeTruthy();
    // アレルギーは従来どおり値があるときだけ出す（無い＝特記なしで誤読の余地が無い）。
    expect(screen.queryByText("アレルギー・注意事項")).toBeNull();

    reservation = {
      ...reservation,
      customerMemo: "カラー剤は弱め希望\n前回パーマ",
      customerAllergyNotes: "金属アレルギー",
    };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("顧客メモ")).toBeTruthy();
    // 改行保持の契約: 複数行 textContent がそのまま残り、whitespace-pre-wrap が
    // 付いていること（クラスを外すと JSDOM でも検出できるようにする）。
    const memoBody = screen.getByText(/カラー剤は弱め希望/);
    expect(memoBody.textContent).toBe("カラー剤は弱め希望\n前回パーマ");
    expect(memoBody.className).toContain("whitespace-pre-wrap");
    expect(screen.getByText("アレルギー・注意事項")).toBeTruthy();
    expect(screen.getByText("金属アレルギー")).toBeTruthy();
  });

  it("店舗スタッフにも顧客メモとアレルギー・注意事項の値を出す", () => {
    privileged = false;
    reservation = {
      ...reservation,
      customerMemo: "ご来店は午前希望",
      customerAllergyNotes: "ニッケルアレルギー",
    };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("顧客メモ")).toBeTruthy();
    expect(screen.getByText("ご来店は午前希望")).toBeTruthy();
    expect(screen.getByText("アレルギー・注意事項")).toBeTruthy();
    expect(screen.getByText("ニッケルアレルギー")).toBeTruthy();
  });

  it("未完了の予約でも同じ顧客の過去の施術メモを出す", () => {
    // この予約自身の来店行がまだ無い（＝これから来る予約）状態を作る。
    reservation = {
      ...reservation,
      // これから来る予約であることまで固定する（fixture の既定は no_show で、
      // 「来店行が無い」しか再現しない）。
      status: "confirmed",
      visits: [],
      customerPastNotes: [
        { visitedAt: "2026-07-01T02:00:00.000Z", treatmentNotes: "前回はカラー弱め\n次回は明るめ希望" },
        { visitedAt: "2026-06-01T02:00:00.000Z", treatmentNotes: "初回カウンセリング" },
        // 手入力 (manual_import) の来店は visited_at が JST の 'YYYY-MM-DD' 日付キーで、
        // ISO とは書式が違う。日付キーでも同じ表記になることをここで固定する。
        { visitedAt: "2026-05-01", treatmentNotes: "紙カルテから取り込んだ回" },
      ],
    };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);

    expect(screen.getByText("過去の施術メモ")).toBeTruthy();
    // 年入りの表記であること。年が無いと去年の同じ日と区別できない。
    expect(screen.getByText("2026年7月1日 (水)")).toBeTruthy();
    const latest = screen.getByText(/前回はカラー弱め/);
    expect(latest.textContent).toBe("前回はカラー弱め\n次回は明るめ希望");
    expect(latest.className).toContain("whitespace-pre-wrap");
    expect(screen.getByText("初回カウンセリング")).toBeTruthy();
    expect(screen.getByText("2026年5月1日 (金)")).toBeTruthy();
    expect(screen.getByText("紙カルテから取り込んだ回")).toBeTruthy();
    // この予約の来店行が無いので、編集できる「施術メモ」セクションは出さない。
    expect(screen.queryByText("施術メモ")).toBeNull();
  });

  // 上限ちょうどの3件。案内を出す・出さないの分岐だけが違う2本で共有する。
  const threeNotes = [
    { visitedAt: "2026-07-01T02:00:00.000Z", treatmentNotes: "3回目" },
    { visitedAt: "2026-06-01T02:00:00.000Z", treatmentNotes: "2回目" },
    { visitedAt: "2026-05-01T02:00:00.000Z", treatmentNotes: "1回目" },
  ];

  it("3件ちょうどのときは「これより前のぶん」の案内を出さない", () => {
    // 件数で判定していた頃はここで案内が出てしまい、無い過去を見に行かせていた。
    reservation = { ...reservation, customerPastNotes: threeNotes, customerPastNotesTruncated: false };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("過去の施術メモ")).toBeTruthy();
    expect(screen.queryByText(/これより前のぶん/)).toBeNull();
  });

  it("打ち切られたときだけ「これより前のぶん」の案内を出す", () => {
    reservation = { ...reservation, customerPastNotes: threeNotes, customerPastNotesTruncated: true };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("これより前のぶんは顧客タブの来店履歴でご確認いただけます。")).toBeTruthy();
  });

  // owner にはこの一覧へ全店舗ぶんが並ぶ。どこで受けた施術か分からないと、別店舗の
  // 内容を自店舗の履歴として読んでしまう (issue #649)。同じ店舗のぶんにまで名前を
  // 付けると、ほとんどの行が同じ文字で埋まって差が見えなくなるので出さない。
  it("他店舗で受けた回にだけ店舗名を出す", () => {
    reservation = {
      ...reservation,
      customerPastNotes: [
        { visitedAt: "2026-07-01T02:00:00.000Z", treatmentNotes: "梅田で受けた回", storeId: "osaka", storeName: "ExampleStore B" },
        { visitedAt: "2026-06-01T02:00:00.000Z", treatmentNotes: "この店で受けた回", storeId: "store-1", storeName: "ExampleStore A" },
      ],
    };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);

    expect(screen.getByText("ExampleStore B")).toBeTruthy();
    expect(screen.queryByText("ExampleStore A")).toBeNull();
  });

  // 店舗が分からない行 (取り込み元に店舗が無い過去データ) は、バッジを出さずに
  // そのまま並べる。「他店舗」と決めつけると、自店舗の回を別店舗として読ませる。
  it("店舗が分からない回にはバッジを出さない", () => {
    reservation = {
      ...reservation,
      customerPastNotes: [
        { visitedAt: "2026-07-01T02:00:00.000Z", treatmentNotes: "店舗不明の回", storeId: null, storeName: null },
      ],
    };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);

    expect(screen.getByText("店舗不明の回")).toBeTruthy();
    expect(screen.queryByText("他店舗")).toBeNull();
  });

  it("過去の施術メモが無いときはセクションごと出さない", () => {
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByText("過去の施術メモ")).toBeNull();
  });

  it("customerPastNotes ごと欠けた応答でもパネルが落ちない", () => {
    // 新しい SPA が古い worker の応答を受け取る移行中に起こる形。ここで throw すると
    // 承認・キャンセルのボタンごとパネル全体が消える。
    const { customerPastNotes: _omitted, ...withoutField } = reservation;
    reservation = withoutField as typeof reservation;
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("予約 花子")).toBeTruthy();
    expect(screen.queryByText("過去の施術メモ")).toBeNull();
  });

  it("メニュー名はカテゴリ prefix を除去して表示する (メンズ｜は保持)", () => {
    reservation = { ...reservation, serviceName: "脱毛｜全身脱毛 60分 / メンズ｜サンプル 10" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("全身脱毛 60分 / メンズ｜サンプル 10")).toBeTruthy();
  });
});

describe("ReservationDetailPanel の施術メモの取り違え防止", () => {
  it("スタッフは承認カードなしで施術メモを編集・保存できる", async () => {
    privileged = false;
    const user = userEvent.setup();
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />, {
      wrapper: createQueryWrapper(createTestQueryClient()),
    });
    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox", { name: "施術メモ" }), "・スタッフの追記");
    expect(screen.queryByRole("button", { name: "確認コードを送る" })).toBeNull();
    expect(screen.queryByText("顧客情報の閲覧にはオーナーの確認が必要です")).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(saveNotes).toHaveBeenCalledWith({
      customerId: "customer-1",
      visitId: "visit-1",
      treatmentNotes: "施術済み・スタッフの追記",
      expectedTreatmentNotes: "施術済み",
    }, expect.anything());
    reservation = { ...reservation, visits: [{ ...reservation.visits[0], treatmentNotes: "施術済み・スタッフの追記" }] };
    await act(async () => { saveNotes.mock.calls.at(-1)?.[1]?.onSuccess?.(); });
    expect(screen.getByText("施術済み・スタッフの追記")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  });

  it("完了後のメモ入力から編集へ切り替えても下書きを引き継ぐ", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "confirmed" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "完了" }));
    await user.click(screen.getByRole("button", { name: "完了にする" }));
    reservation = { ...reservation, status: "completed" };
    await act(async () => { runAction.mock.calls.at(-1)?.[1]?.onSuccess?.(); });
    await user.type(screen.getByRole("textbox", { name: "施術メモ" }), "完了後の下書き");
    await user.click(screen.getByRole("button", { name: "編集" }));
    expect(screen.getAllByRole("textbox", { name: "施術メモ" })).toHaveLength(1);
    expect((screen.getByRole("textbox", { name: "施術メモ" }) as HTMLTextAreaElement).value).toBe("完了後の下書き");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(saveNotes).toHaveBeenCalledWith(
      { customerId: "customer-1", visitId: "visit-1", treatmentNotes: "完了後の下書き", expectedTreatmentNotes: "施術済み" },
      expect.anything(),
    );
  });

  // 保存済みのカルテを全選択して消し、そのまま保存すると無確認で消えていた
  // (新規入力側は空だと保存ボタンが無効なので、消える経路はこちらだけだった)。
  it("保存済みのメモを空にして保存しようとすると確認を挟む", async () => {
    const user = userEvent.setup();
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);

    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.clear(screen.getByRole("textbox"));
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(saveNotes).not.toHaveBeenCalled();
    expect(screen.getByText("施術メモを消しますか？")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "消して保存" }));
    expect(saveNotes).toHaveBeenCalledWith(
      { customerId: "customer-1", visitId: "visit-1", treatmentNotes: null, expectedTreatmentNotes: "施術済み" },
      expect.anything(),
    );

    // 成功したら確認も畳む。畳まないと、サーバー側が消し終わったあとも確認が開いた
    // ままになり、同じ削除を何度でも押せる。
    await act(async () => {
      saveNotes.mock.calls.at(-1)?.[1]?.onSuccess?.();
    });
    expect(screen.queryByText("施術メモを消しますか？")).toBeNull();
  });

  it("メモが元から空なら確認は挟まない", async () => {
    const user = userEvent.setup();
    reservation = {
      ...reservation,
      visits: [{ ...reservation.visits[0], treatmentNotes: null }],
    };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);

    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox"), "追記");
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(saveNotes).toHaveBeenCalledWith(
      { customerId: "customer-1", visitId: "visit-1", treatmentNotes: "追記", expectedTreatmentNotes: null },
      expect.anything(),
    );
  });

  // Esc / 外側クリック / × は Radix が同じ onOpenChange(false) で通知する。
  // 書きかけの内容を持ったまま閉じると、その場で消えて戻す手段が無かった。
  it("書きかけのメモがあるまま Esc を押しても閉じず、破棄を選んだときだけ閉じる", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox"), "書きかけ");
    await user.keyboard("{Escape}");

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("書きかけの施術メモがあります")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "破棄して閉じる" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 「次回予約」は onClose() を直接呼ぶので Radix の onOpenChange を通らない。
  // 閉じる経路だけ守っても、このボタンから書きかけが黙って消える。
  it("書きかけのまま「次回予約」を押しても遷移せず、破棄を選んだときだけ遷移する", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onRebook = vi.fn();
    render(
      <ReservationDetailPanel reservationId="reservation-1" onClose={onClose} onRebook={onRebook} />,
    );

    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox"), "書きかけ");
    await user.click(screen.getByRole("button", { name: "次回予約" }));

    expect(onRebook).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("書きかけの施術メモがあります")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "破棄して閉じる" }));
    expect(onRebook).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 却下は取り消せない終端遷移。キャンセル側にはその一文があるのに却下だけ無く、
  // 「後で戻せる」と読める文言だった。
  it("却下の確認文言が取り消せないことを伝える", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);

    await user.click(screen.getByRole("button", { name: "却下" }));
    expect(screen.getByText(/取り消せません/)).toBeTruthy();
  });

  it("編集を開いただけで内容を変えていなければ Esc でそのまま閉じる", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.keyboard("{Escape}");

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ReservationDetailPanel の終端状態の訂正", () => {
  it("owner と staff に来店なしへの訂正ボタンを出す", () => {
    reservation = { ...reservation, status: "completed" };
    const { rerender } = render(
      <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />,
    );
    expect(screen.getByRole("button", { name: "来店なしに訂正" })).toBeTruthy();

    privileged = false;
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "来店なしに訂正" })).toBeTruthy();
  });

  it("訂正では現在の version を expectedVersion として送る", async () => {
    const user = userEvent.setup();
    privileged = false;
    reservation = { ...reservation, status: "completed", version: 7 };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);

    await user.click(screen.getByRole("button", { name: "来店なしに訂正" }));
    await user.click(screen.getByRole("button", { name: "来店なしに訂正する" }));

    expect(runAction).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationId: "reservation-1",
        action: "correct-no-show",
        expectedVersion: 7,
      }),
      expect.anything(),
    );
  });

  it.each([
    ["completed", "来店なしに訂正", "来店なしに訂正する"],
    ["pending_approval", "承認", "予約を承認する"],
  ])("%s の確認中に新しい版を読んだら、見ていない版を送らないように確認を閉じる", async (status, label, send) => {
    const user = userEvent.setup();
    reservation = { ...reservation, status, version: 7 };
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: label }));
    expect(screen.getByRole("button", { name: send })).toBeTruthy();

    reservation = { ...reservation, version: 9 };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByRole("button", { name: send })).toBeNull();
  });

  it("却下の確認が閉じても、書いた理由は残る", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval", version: 7 };
    const onDraftChange = vi.fn();
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onDraftChange={onDraftChange} />);
    await user.click(screen.getByRole("button", { name: "却下" }));
    await user.type(screen.getByLabelText("却下理由（任意・お客様に通知されます）"), "別日時をご案内します");

    reservation = { ...reservation, version: 9 };
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onDraftChange={onDraftChange} />);
    // 残っている間は、書きかけとして守る。
    expect(onDraftChange).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByRole("button", { name: "却下" }));
    await user.click(screen.getByRole("button", { name: "予約を却下する" }));
    expect(runAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: "reject", reason: "別日時をご案内します", expectedVersion: 9 }),
      expect.anything(),
    );
  });

  it("訂正の成功ではパネルを閉じない (同じ画面から戻せるようにするため)", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    reservation = { ...reservation, status: "completed" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={onClose} />);

    await user.click(screen.getByRole("button", { name: "来店なしに訂正" }));
    await user.click(screen.getByRole("button", { name: "来店なしに訂正する" }));

    // mutate の第2引数に渡した onSuccess を実行して、閉じないことを確かめる。
    const [, options] = runAction.mock.calls[0] as [unknown, { onSuccess: () => void }];
    options.onSuccess();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("no_show の「完了に戻す」は owner にだけ出す", () => {
    reservation = { ...reservation, status: "no_show" };
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "完了に戻す" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "来店なしに訂正" })).toBeNull();
    privileged = false;
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByRole("button", { name: "完了に戻す" })).toBeNull();
  });

  it("無効化された来店記録は施術メモの編集対象にしない", () => {
    reservation = {
      ...reservation,
      status: "no_show",
      visits: [{ ...reservation.visits[0], status: "voided" }],
    };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    // 有効な行が無いので保存ボタンは「読込中...」のまま = 編集対象にならない。
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  });
});


it("予約詳細の施術メモも元値を送信し、競合後は確認して再編集できる", async () => {
  const user = userEvent.setup();
  reservation = { ...reservation, status: "completed" };
  const view = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
  await user.click(screen.getByRole("button", { name: "編集" }));
  await user.type(screen.getByRole("textbox", { name: "施術メモ" }), "・下書き");
  reservation = { ...reservation, visits: [{ ...reservation.visits[0], treatmentNotes: "他担当の更新" }] };
  view.rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(saveNotes.mock.calls.at(-1)?.[0].expectedTreatmentNotes).toBe("施術済み");
  await act(async () => { saveNotes.mock.calls.at(-1)?.[1]?.onError?.(new ApiError(409, { reason: "stale_snapshot" })); });
  expect((screen.getByRole("textbox", { name: "施術メモ" }) as HTMLTextAreaElement).value).toBe("施術済み・下書き");
  await user.click(screen.getByRole("button", { name: "最新内容を確認" }));
  expect(await screen.findByText("他担当の更新")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "確認して下書きを再編集" }));
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(saveNotes.mock.calls.at(-1)?.[0].expectedTreatmentNotes).toBe("他担当の更新");
});

describe("ReservationDetailPanel のリソース行・操作名・来店履歴", () => {
  it("店舗の稼働中の枠が1つで予約がその枠なら、リソースの行を出さない", () => {
    givenResources([resourceRow("resource-1")]);
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByText("リソース")).toBeNull();
    expect(screen.queryByText("担当A")).toBeNull();
  });

  it("設定の読み込み中はリソースの行を出さない", () => {
    settingsMock.result = { data: undefined, isPending: true, isError: false };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByText("リソース")).toBeNull();
  });

  it("稼働中の枠が2つなら、リソースの行を出す", () => {
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("リソース")).toBeTruthy();
    expect(screen.getByText("担当A")).toBeTruthy();
  });

  it("予約の枠が停止中なら、枠が1つでもリソースの行を出す", () => {
    givenResources([resourceRow("resource-1", false), resourceRow("resource-2")]);
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("リソース")).toBeTruthy();
  });

  it("設定の最初の取得に失敗したときは、リソースの行を出す", () => {
    settingsMock.result = { data: undefined, isPending: false, isError: true };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByText("リソース")).toBeTruthy();
  });

  it("取り直しに失敗しても前の設定があれば、それで判断してリソースの行を出さない", () => {
    settingsMock.result = { data: { ok: true, settings: { resources: [resourceRow("resource-1")] } }, isPending: false, isError: true };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByText("リソース")).toBeNull();
  });

  it.each(["confirmed", "pending_approval"])("%s の予約には「開始時刻を変更」「長さを変更」を出す", (status) => {
    reservation = { ...reservation, status };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "開始時刻を変更" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "長さを変更" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "時間変更" })).toBeNull();
    expect(screen.queryByRole("button", { name: "施術時間変更" })).toBeNull();
  });

  it("完了の予約には、開始時刻と長さの変更のボタンを出さない", () => {
    reservation = { ...reservation, status: "completed" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByRole("button", { name: "開始時刻を変更" })).toBeNull();
    expect(screen.queryByRole("button", { name: "長さを変更" })).toBeNull();
  });

  it("「来店履歴」の欄は出さず、施術メモとその編集は残す", () => {
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    expect(screen.queryByText("来店履歴")).toBeNull();
    expect(screen.getByText("施術メモ")).toBeTruthy();
    expect(screen.getByRole("button", { name: "編集" })).toBeTruthy();
  });

  it("「来店なしに訂正」の確認文は、消した欄ではなく来店の記録を指す", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "completed" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "来店なしに訂正" }));
    const text = screen.getByRole("alertdialog").textContent ?? "";
    expect(text).not.toContain("来店履歴");
    expect(text).toContain("この予約の来店の記録が無効になり");
  });

  it("「完了に戻す」の確認文に「来店履歴」を出さない", async () => {
    const user = userEvent.setup();
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "完了に戻す" }));
    expect(screen.getByRole("alertdialog").textContent ?? "").not.toContain("来店履歴");
  });
});

// 新しい予定表（spec 008 T005）: 広い画面は押した予約の隣の小窓、狭い画面は下からのシート。
describe("ReservationDetailPanel の器", () => {
  const anchor = { current: { getBoundingClientRect: () => new DOMRect(200, 100, 40, 20) } };

  it("小窓は「予約詳細」として開き、閉じるボタンで閉じる", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ReservationDetailPanel reservationId="reservation-1" layout="popover" anchor={anchor} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "予約詳細" });
    expect(within(dialog).getByText("予約 花子")).toBeTruthy();
    // Modal like the sheets: the calendar under it cannot open another booking
    // (which would drop an unsaved note without asking). The backdrop also takes
    // presses on controls that set pointer-events back on (the calendar's bar).
    expect(document.body.style.pointerEvents).toBe("none");
    expect(document.querySelector("[data-detail-backdrop]")).not.toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "閉じる" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 閉じる経路が 3 つとも、シートと同じ下書きの守りを通る。
  it("小窓でも、書きかけのメモがあれば閉じるボタン・Esc・外側の押下で黙って閉じない", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ReservationDetailPanel reservationId="reservation-1" layout="popover" anchor={anchor} onClose={onClose} />);
    await user.click(screen.getByRole("button", { name: "編集" }));
    await user.type(screen.getByRole("textbox"), "書きかけ");

    await user.click(screen.getByRole("button", { name: "閉じる" }));
    expect(screen.getByText("書きかけの施術メモがあります")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "編集に戻る" }));

    await user.keyboard("{Escape}");
    expect(screen.getByText("書きかけの施術メモがあります")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "編集に戻る" }));

    // Radix closes on the click that follows an outside press. fireEvent, because
    // the modal popover makes the rest pointer-events: none, which user-event refuses.
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    expect(await screen.findByText("書きかけの施術メモがあります")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "破棄して閉じる" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // INT-12-11: the Escape that ends an IME conversion is the memo's. The browser marks
  // it with isComposing, or, when the conversion ended just before that keydown, only
  // with keyCode 229 (MDN, Element: keydown event).
  it.each([
    ["小窓", "popover", { isComposing: true }],
    ["下からのシート", "bottom", { keyCode: 229 }],
  ] as const)("%sは、変換を終える Esc では閉じず、書きかけの確認も出さない", async (_name, layout, ime) => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ReservationDetailPanel reservationId="reservation-1" layout={layout} anchor={anchor} onClose={onClose} />);
    await user.click(screen.getByRole("button", { name: "編集" }));
    const memo = screen.getByRole("textbox");
    await user.type(memo, "書きかけ");
    fireEvent.keyDown(memo, { key: "Escape", ...ime });
    expect(screen.getByRole("dialog", { name: "予約詳細" })).toBeTruthy();
    expect(screen.queryByText("書きかけの施術メモがあります")).toBeNull();
    // An Escape outside a conversion still asks, as before.
    fireEvent.keyDown(memo, { key: "Escape" });
    expect(screen.getByText("書きかけの施術メモがあります")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("狭い画面は下から開くシートにする", () => {
    render(<ReservationDetailPanel reservationId="reservation-1" layout="bottom" onClose={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "予約詳細" });
    expect(within(dialog).getByText("予約 花子")).toBeTruthy();
    expect(dialog.className).toMatch(/(^|\s)bottom-0(\s|$)/);
  });

  it("指定が無ければ、今の右から開くシートのまま", () => {
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    const dialog = screen.getByRole("dialog", { name: "予約詳細" });
    expect(dialog.className).toMatch(/(^|\s)right-0(\s|$)/);
  });
});

// 新しい予定表（spec 008 T007）: 日時の変更が決着する前に離れると、その冪等キーと結果の照合が消える。
describe("ReservationDetailPanel の新しい予定表で変更している間", () => {
  const LEAVE_REASON = "保存の確認が終わるまで、カルテと次回予約は開けません。";
  const CHART_REASON = "保存の確認が終わるまで、カルテは開けません。";
  const calendarChange = (busy: boolean) => ({
    scope: "scope-1",
    disabled: false,
    change: { busy, pending: false, unknown: null, notice: undefined, check: vi.fn(), close: vi.fn() } as unknown as CalendarReschedule,
  });
  const panel = (calendarReschedule?: ReturnType<typeof calendarChange>) => (
    <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={vi.fn()} onRebook={vi.fn()} calendarReschedule={calendarReschedule} />
  );

  it("保存の確認が終わるまで、カルテと次回予約を理由つきで止める", () => {
    render(panel(calendarChange(true)));
    for (const name of ["カルテを開く", "次回予約"]) {
      expect(screen.getByRole<HTMLButtonElement>("button", { name, description: LEAVE_REASON }).disabled).toBe(true);
    }
  });

  // The booking being changed is one whose time can change, which has no 次回予約.
  it("次回予約が出ない予約では、理由にカルテだけを挙げる", () => {
    reservation = { ...reservation, status: "confirmed" };
    render(panel(calendarChange(true)));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "カルテを開く", description: CHART_REASON }).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "次回予約" })).toBeNull();
  });

  // A live region mounted with its text is missed by assistive tech (FormHint).
  it("理由は変更を始める前からある読み上げの領域に出し、今の予定表・予約一覧・カルテの詳細には置かない", () => {
    const other = render(panel());
    expect(document.getElementById("detail-leave-reason")).toBeNull();
    other.unmount();

    const { rerender } = render(panel(calendarChange(false)));
    const hint = document.getElementById("detail-leave-reason");
    expect(hint?.getAttribute("role")).toBe("status");
    expect(hint?.textContent).toBe("");
    rerender(panel(calendarChange(true)));
    expect(document.getElementById("detail-leave-reason")).toBe(hint);
    expect(hint?.textContent).toBe(LEAVE_REASON);
  });

  // Back from the chart, the Enter held on its 予約詳細に戻る repeats on the detail brought back.
  it.each([
    ["カルテを開く", "onOpenChart"],
    ["次回予約", "onRebook"],
  ] as const)("「%s」で Enter を押し続けても、一度しか開かない (INT-12-14)", async (name, handler) => {
    const user = userEvent.setup();
    const handlers = { onOpenChart: vi.fn(), onRebook: vi.fn() };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} {...handlers} calendarReschedule={calendarChange(false)} />);
    screen.getByRole("button", { name }).focus();
    await user.keyboard("{Enter>4/}");
    expect(handlers[handler]).toHaveBeenCalledTimes(1);
  });

  it("変更していなければ、カルテと次回予約はそのまま押せる", async () => {
    const user = userEvent.setup();
    const onOpenChart = vi.fn();
    render(
      <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={onOpenChart} onRebook={vi.fn()} calendarReschedule={calendarChange(false)} />,
    );
    expect(screen.queryByText(LEAVE_REASON)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "次回予約" }).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "カルテを開く" }));
    expect(onOpenChart).toHaveBeenCalledWith("customer-1", "reservation-1");
  });
});

// Spec 008 T015a: the V2 calendar's look, chosen by the look prop. Only the colours, type and shapes
// change; the default look (every other screen) stays as it was.
describe("ReservationDetailPanel look", () => {
  const COLOUR_CLASS = /\b(?:bg|text|border|ring)-(?:emerald|amber|red|green|blue|slate|gray|yellow|rose|zinc)-/;
  const CAL_CLASS = /\b(?:bg|text|border|ring)-cal-/;
  const badge = (label: string) => screen.getByText(label);
  const renderV2 = () => render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={() => {}} look="calendar-v2" />);

  it("確定は確定予約の色、承認待ちは承認待ちの色と輪郭の色で、文字のラベルを付ける", () => {
    reservation = { ...reservation, status: "confirmed" };
    const { unmount } = renderV2();
    const confirmed = badge("確定").className;
    expect(confirmed).toContain("bg-cal-confirmed");
    expect(confirmed).toContain("text-cal-on-confirmed");
    expect(confirmed).not.toMatch(COLOUR_CLASS);
    unmount();

    reservation = { ...reservation, status: "pending_approval" };
    renderV2();
    const pending = badge("承認待ち").className;
    expect(pending).toContain("bg-cal-pending");
    expect(pending).toContain("text-cal-on-pending");
    expect(pending).toContain("border-cal-outline");
    expect(pending).not.toMatch(COLOUR_CLASS);
  });

  it.each([
    ["cancelled_by_customer", "顧客キャンセル"],
    ["rejected", "却下"],
    ["completed", "完了"],
    ["no_show", "来店なし"],
  ])("%s は色を使わない輪郭と文字のバッジで、ラベルを出す", (status, label) => {
    reservation = { ...reservation, status };
    renderV2();
    const className = badge(label).className;
    expect(className).toContain("border-cal-outline");
    expect(className).toContain("text-cal-text");
    expect(className).not.toMatch(/\bbg-cal-(?:confirmed|pending|external|primary)/);
    expect(className).not.toMatch(COLOUR_CLASS);
  });

  it("顧客名は太さ 600 で、注意事項は予定表の注意と同じ形（輪郭と文字の色）で見出しの文字を付ける", () => {
    reservation = { ...reservation, status: "confirmed", customerAllergyNotes: "ナッツのアレルギー" };
    renderV2();
    const name = screen.getByRole("heading", { name: "予約 花子" });
    expect(name.className).toContain("font-semibold");
    expect(name.className).toContain("text-cal-text");
    const caution = screen.getByText("ナッツのアレルギー").parentElement!;
    expect(caution.className).toContain("border-cal-alert/40");
    expect(caution.className).toContain("text-cal-alert");
    expect(caution.className).toContain("rounded-md");
    expect(caution.textContent).toContain("アレルギー・注意事項");
  });

  it("主操作（承認とカルテを開く）は主操作の色で、保存と入力欄は 16px 以上・角丸 8px", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval" };
    const { unmount } = renderV2();
    for (const name of ["承認", "カルテを開く"]) {
      const className = screen.getByRole("button", { name }).className;
      expect(className).toContain("bg-cal-primary");
      expect(className).toContain("text-cal-on-primary");
    }
    unmount();

    reservation = { ...reservation, status: "completed" };
    renderV2();
    await user.click(screen.getByRole("button", { name: "編集" }));
    const save = screen.getByRole("button", { name: "保存" }).className;
    expect(save).toContain("bg-cal-primary");
    expect(save).toContain("text-cal-on-primary");
    const input = screen.getByRole("textbox", { name: "施術メモ" }).className;
    expect(input).toContain("text-base");
    expect(input).toContain("rounded-[8px]");
  });

  it("色と文字の色は予定表のトークンを使い、色の直書きは無い", () => {
    reservation = { ...reservation, status: "pending_approval", customerAllergyNotes: "注意" };
    renderV2();
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("[data-look='calendar-v2']")).not.toBeNull();
    expect(dialog.innerHTML).not.toMatch(COLOUR_CLASS);
    expect(dialog.innerHTML).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);
  });

  it("look を渡さないと、今までの色・名前・注意事項の形のまま", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "confirmed", customerAllergyNotes: "ナッツのアレルギー" };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={() => {}} />);
    const dialog = screen.getByRole("dialog");
    expect(dialog.innerHTML).not.toMatch(CAL_CLASS);
    expect(dialog.querySelector("[data-look]")).toBeNull();
    expect(badge("確定").className).toContain(statusColor("confirmed"));
    expect(screen.getByText("ナッツのアレルギー").parentElement!.className).toBe("pt-1");
    expect(screen.getByRole("button", { name: "カルテを開く" }).className).not.toContain("bg-cal-primary");
    await user.click(screen.getByRole("button", { name: "編集" }));
    expect(screen.getByRole("textbox", { name: "施術メモ" }).className).not.toContain("rounded-[8px]");
  });
});

// Spec 011 T030: the optional menuChange prop. Without it the detail is what it was.
describe("ReservationDetailPanel のメニューの変更", () => {
  const ENTRY = "メニューを変更";
  const menuChange = (disabled: boolean, state: { busy?: boolean; unknown?: { checking: boolean } | null; reservationId?: string } = {}) => {
    const change = { busy: false, pending: false, unknown: null, notice: undefined, check: vi.fn(), close: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(), ...state };
    return { disabled, change: change as never, check: change.check };
  };
  const panel = (prop?: { disabled: boolean; change: never }) => (
    <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={prop} />
  );

  it.each(["pending_approval", "confirmed", "completed", "no_show", "cancelled_by_customer", "rejected"])(
    "prop が無ければ、%s でも「メニューを変更」を出さない", (status) => {
      reservation = { ...reservation, status };
      render(panel());
      expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
    });

  it.each([
    ["pending_approval", true],
    ["confirmed", true],
    ["completed", false],
    ["no_show", false],
    ["cancelled_by_customer", false],
    ["rejected", false],
  ])("disabled が false のとき、%s では出る: %s", (status, shown) => {
    reservation = { ...reservation, status };
    const { check: _check, ...prop } = menuChange(false);
    render(panel(prop));
    expect(screen.queryByRole("button", { name: ENTRY }) !== null).toBe(shown);
  });

  it("チェックイン済みの確定予約にも出る", () => {
    reservation = { ...reservation, status: "checked_in", checkedInAt: "2026-07-24T09:55:00+09:00" } as ReservationDetail;
    const { check: _check, ...prop } = menuChange(false);
    render(panel(prop));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: ENTRY }).disabled).toBe(false);
  });

  it("押すと、その予約でダイアログが開く", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "confirmed" };
    const { check: _check, ...prop } = menuChange(false);
    render(panel(prop));
    expect(screen.queryByRole("dialog", { name: "メニュー変更ダイアログ（試験用）" })).toBeNull();
    await user.click(screen.getByRole("button", { name: ENTRY }));
    expect(screen.getByRole("dialog", { name: "メニュー変更ダイアログ（試験用）" }).getAttribute("data-reservation")).toBe("reservation-1");
  });

  it.each(["completed", "cancelled_by_customer"])("開いた後で予約が %s になるとダイアログを閉じる", async (status) => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "confirmed" };
    const prop = menuChange(false);
    const { rerender } = render(panel(prop));
    await user.click(screen.getByRole("button", { name: ENTRY }));

    reservation = { ...reservation, status };
    rerender(panel(prop));
    expect(screen.queryByRole("dialog", { name: "メニュー変更ダイアログ（試験用）" })).toBeNull();
  });

  it.each(["disabled", "undefined"])("機能が %s になった後、再有効化しても未送信のダイアログを開かない", async (off) => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "confirmed" };
    const prop = menuChange(false);
    const { rerender } = render(panel(prop));
    await user.click(screen.getByRole("button", { name: ENTRY }));

    rerender(panel(off === "disabled" ? { ...prop, disabled: true } : undefined));
    const dialog = screen.queryByRole("dialog", { name: "メニュー変更ダイアログ（試験用）" });
    rerender(panel(prop));
    expect(screen.queryByRole("dialog", { name: "メニュー変更ダイアログ（試験用）" })).toBeNull();
    expect(dialog).toBeNull();
  });

  it("disabled が true で鍵が無ければ、入口を出さず、ほかの操作は今のまま", () => {
    reservation = { ...reservation, status: "confirmed" };
    const { check: _check, ...prop } = menuChange(true);
    render(panel(prop));
    expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "完了" }).disabled).toBe(false);
  });

  it("disabled が true で結果不明の鍵を持つとき、入口は出さず「確認する」が効く", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "confirmed" };
    const { check, ...prop } = menuChange(true, { unknown: { checking: false }, reservationId: "reservation-1" } as never);
    render(panel(prop));
    expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
    expect(shown("保存できたか確認できていません")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "確認する" }));
    expect(check).toHaveBeenCalledTimes(1);
  });

  // The menu save raises the version: a status change or a time change in between would conflict.
  it.each([
    ["pending_approval", ["承認", "却下"]],
    ["confirmed", ["完了", "来店なし", "キャンセル", "開始時刻を変更", "長さを変更"]],
  ] as const)("disabled が true で送信中の鍵を持つとき、%s の操作は止まる（calendarReschedule が無くても）", (status, names) => {
    reservation = { ...reservation, status, lineFriendStatus: "friend" };
    const { check: _check, ...prop } = menuChange(true, { busy: true, reservationId: "reservation-1" });
    render(panel(prop));
    expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
    for (const name of names) {
      expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(true);
    }
  });

  it("disabled が false でも送信中なら、「メニューを変更」を含めて止まる", () => {
    reservation = { ...reservation, status: "confirmed" };
    const { check: _check, ...prop } = menuChange(false, { busy: true, reservationId: "reservation-1" });
    render(panel(prop));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: ENTRY }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "完了" }).disabled).toBe(true);
  });

  it("時刻の変更が送信中のあいだは、「メニューを変更」を押せない", () => {
    reservation = { ...reservation, status: "confirmed" };
    const { check: _check, ...prop } = menuChange(false);
    const calendarReschedule = {
      scope: "scope-1",
      disabled: false,
      change: { busy: true, pending: false, unknown: null, notice: undefined, check: vi.fn(), close: vi.fn() } as never,
    };
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} calendarReschedule={calendarReschedule} menuChange={prop} />);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: ENTRY }).disabled).toBe(true);
  });
});

// Spec 011 T044: while the menu save holds its key, nothing else is written and the detail stays put.
describe("ReservationDetailPanel のメニューの変更の排他", () => {
  const ENTRY = "メニューを変更";
  const anchor = { current: { getBoundingClientRect: () => new DOMRect(200, 100, 40, 20) } };
  const heldKey = {
    sending: { busy: true, pending: true, unknown: null, reservationId: "reservation-1", phase: "committing" },
    unknown: { busy: true, pending: false, unknown: { checking: false }, reservationId: "reservation-1", phase: "idle" },
  } as const;
  const menuProp = (state: keyof typeof heldKey, disabled = false, reservationId = "reservation-1") => ({
    disabled,
    change: { notice: undefined, cancel: vi.fn(), check: vi.fn(), preview: vi.fn(), confirm: vi.fn(), ...heldKey[state], reservationId } as never,
  });
  const timeChange = (state: { busy: boolean; pending: boolean; unknown: { checking: boolean } | null }, undoable?: unknown) => ({
    scope: "scope-1",
    disabled: false,
    change: { notice: undefined, check: vi.fn(), close: vi.fn(), undo: vi.fn(), dismiss: vi.fn(), undoable, ...state } as never,
  });

  describe.each(["sending", "unknown"] as const)("メニューが%sのとき", (state) => {
    it("承認・却下と、開始時刻・長さの変更を押せない（calendarReschedule が無くても）", () => {
      reservation = { ...reservation, status: "pending_approval", lineFriendStatus: "friend" };
      const { unmount } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={menuProp(state, true)} />);
      for (const name of ["承認", "却下", "開始時刻を変更", "長さを変更"]) {
        expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(true);
      }
      unmount();

      reservation = { ...reservation, status: "confirmed" };
      render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={menuProp(state, true)} />);
      for (const name of ["完了", "来店なし", "キャンセル", "開始時刻を変更", "長さを変更"]) {
        expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(true);
      }
    });

    it("カルテは送信中だけ止め、次回予約は鍵がある間止める", () => {
      reservation = { ...reservation, status: "completed" };
      render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={vi.fn()} onRebook={vi.fn()} menuChange={menuProp(state, true)} />);
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "カルテを開く" }).disabled).toBe(state === "sending");
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "次回予約" }).disabled).toBe(true);
    });

    it("新しい予定表では、別の予約の鍵でも次回予約を押せない", () => {
      reservation = { ...reservation, status: "completed" };
      render(
        <ReservationDetailPanel
          reservationId="reservation-1"
          onClose={vi.fn()}
          onRebook={vi.fn()}
          menuChange={menuProp(state, false, "reservation-2")}
          calendarReschedule={timeChange({ busy: false, pending: false, unknown: null })}
        />,
      );
      const button = screen.getByRole("button", {
        name: "次回予約",
        description: "保存の確認が終わるまで、次回予約は開けません。",
      });
      expect(button).toHaveProperty("disabled", true);
    });

    it("案内は止めているボタンだけを名指す", () => {
      reservation = { ...reservation, status: "completed" };
      const { unmount } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={vi.fn()} onRebook={vi.fn()} menuChange={menuProp(state, true)} />);
      expect(screen.getByText(state === "sending" ? "保存の確認が終わるまで、カルテと次回予約は開けません。" : "保存の確認が終わるまで、次回予約は開けません。")).toBeTruthy();
      unmount();

      reservation = { ...reservation, status: "confirmed" };
      render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={vi.fn()} menuChange={menuProp(state, true)} />);
      if (state === "sending") expect(screen.getByText("保存の確認が終わるまで、カルテは開けません。")).toBeTruthy();
      else expect(screen.queryByText(/は開けません。/)).toBeNull();
    });

    it("変更を戻すを押せない", () => {
      reservation = { ...reservation, status: "confirmed" };
      const undoable = { reservation: { id: "reservation-1", version: 1 }, operationId: "operation-1" };
      render(
        <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={menuProp(state, true)}
          calendarReschedule={timeChange({ busy: false, pending: false, unknown: null }, undoable)} />,
      );
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "変更を戻す" }).disabled).toBe(true);
    });

    // A2: the held result belongs to the booking it was made on; another booking shows no 確認する for it.
    it("予約が変わっても、鍵は保たれ cancel は呼ばないが、結果不明の表示は元の予約にだけ出す", () => {
      reservation = { ...reservation, status: "confirmed" };
      const prop = menuProp(state, true);
      const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={prop} />);
      expect(shown("保存できたか確認できていません").length > 0).toBe(state === "unknown");
      reservation = { ...reservation, id: "reservation-2" };
      rerender(<ReservationDetailPanel reservationId="reservation-2" onClose={() => {}} menuChange={prop} />);
      expect((prop.change as { cancel: ReturnType<typeof vi.fn> }).cancel).not.toHaveBeenCalled();
      expect(shown("保存できたか確認できていません")).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "確認する" })).toBeNull();
      // Only the booking the key belongs to waits for it (one hook for the whole admin app).
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "完了" }).disabled).toBe(false);

      reservation = { ...reservation, id: "reservation-1" };
      rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={prop} />);
      expect(shown("保存できたか確認できていません").length > 0).toBe(state === "unknown");
    });
  });

  it("保存の結果の通知も、その予約にだけ出す", () => {
    reservation = { ...reservation, status: "confirmed" };
    const prop = {
      disabled: false,
      change: { busy: false, pending: false, unknown: null, phase: "idle", reservationId: "reservation-1", notice: { text: "メニューを変更しました", reservationId: "reservation-1" }, cancel: vi.fn() } as never,
    };
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={prop} />);
    expect(shown("メニューを変更しました")).toHaveLength(1);
    const region = document.querySelector("[data-menu-change-announcement]")!;
    expect(region.textContent).toBe("メニューを変更しました");
    reservation = { ...reservation, id: "reservation-2" };
    rerender(<ReservationDetailPanel reservationId="reservation-2" onClose={() => {}} menuChange={prop} />);
    expect(shown("メニューを変更しました")).toHaveLength(0);
    // The announcement is not said over another booking's detail either.
    expect(region.textContent).toBe("");
  });

  describe("閉じる", () => {
    // Radix listens for an outside press from the next task on; fireEvent, because the modal popover
    // makes the rest pointer-events: none, which user-event refuses.
    const outsidePress = async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      fireEvent.pointerDown(document.body);
      fireEvent.click(document.body);
    };

    it("送信中は Esc と外側の押下で閉じない", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      reservation = { ...reservation, status: "confirmed" };
      render(<ReservationDetailPanel reservationId="reservation-1" layout="popover" anchor={anchor} onClose={onClose} menuChange={menuProp("sending")} />);
      await user.keyboard("{Escape}");
      await outsidePress();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("この予約の送信中は、詳細を読み込む前でも Esc と外側の押下で閉じない", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      detailRead = "pending";
      render(<ReservationDetailPanel reservationId="reservation-1" layout="popover" anchor={anchor} onClose={onClose} menuChange={menuProp("sending")} />);
      await user.keyboard("{Escape}");
      await outsidePress();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("別の予約の送信中なら、この詳細は Esc で閉じられる", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      reservation = { ...reservation, status: "confirmed" };
      const held = menuProp("sending");
      const prop = { ...held, change: { ...(held.change as object), reservationId: "reservation-other" } as never };
      render(<ReservationDetailPanel reservationId="reservation-1" layout="popover" anchor={anchor} onClose={onClose} menuChange={prop} />);
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("結果不明の間は Esc で閉じられる", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      reservation = { ...reservation, status: "confirmed" };
      render(<ReservationDetailPanel reservationId="reservation-1" layout="popover" anchor={anchor} onClose={onClose} menuChange={menuProp("unknown")} />);
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("結果不明の間は外側の押下でも閉じられる", async () => {
      const onClose = vi.fn();
      reservation = { ...reservation, status: "confirmed" };
      render(<ReservationDetailPanel reservationId="reservation-1" layout="popover" anchor={anchor} onClose={onClose} menuChange={menuProp("unknown")} />);
      await outsidePress();
      expect(onClose).toHaveBeenCalledTimes(1);

    });
  });

  describe("時刻の変更の間は「メニューを変更」を押せない", () => {
    const entryWith = (calendarReschedule: ReturnType<typeof timeChange>) => {
      reservation = { ...reservation, status: "confirmed" };
      render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} calendarReschedule={calendarReschedule}
        menuChange={{ disabled: false, change: { busy: false, pending: false, unknown: null, notice: undefined, cancel: vi.fn(), check: vi.fn() } as never }} />);
      return screen.getByRole<HTMLButtonElement>("button", { name: ENTRY });
    };

    it("送信中", () => {
      expect(entryWith(timeChange({ busy: true, pending: true, unknown: null })).disabled).toBe(true);
    });

    it("結果不明", () => {
      expect(entryWith(timeChange({ busy: true, pending: false, unknown: { checking: false } })).disabled).toBe(true);
    });

    it("予約の読み直し中", () => {
      fetching = true;
      expect(entryWith(timeChange({ busy: false, pending: false, unknown: null })).disabled).toBe(true);
    });

    it("何も保留がなければ押せる", () => {
      expect(entryWith(timeChange({ busy: false, pending: false, unknown: null })).disabled).toBe(false);
    });
  });
});

// Spec 011 T066 and T072: the detail with the real hook and the stub dialog above. What the dialog is handed
// (the booking it opened on, the hook's notice and phase) is the panel's to get right, so it is tested here.
describe("ReservationDetailPanel のメニューの変更ダイアログ（実際のフックで）", () => {
  const ENTRY = "メニューを変更";
  const DIALOG = "メニュー変更ダイアログ（試験用）";
  const CONTRACT = "reservation-menu-change-v1";
  const PREVIEW_PATH = "/api/admin/reservations/reservation-1/menu-change/preview";
  const COMMIT_PATH = "/api/admin/reservations/reservation-1/menu-change/commit";
  const CHECK_PATH = `${COMMIT_PATH}?mode=check`;
  const NOT_APPLIED = "保存されていません。この変更はこの後も保存されません。";
  const snapshot = {
    services: [{ serviceId: "service-1", name: "基本メニュー", durationMinutes: 60 }],
    treatmentMinutes: 60,
    occupancyMinutes: 60,
    startAt: "2026-07-24T01:00:00.000Z",
    endAt: "2026-07-24T02:00:00.000Z",
  };
  const previewAt = (version: number) => ({
    ok: true, contractVersion: CONTRACT, reservationId: "reservation-1", version,
    before: snapshot, after: snapshot, lockPlan: "unchanged", previewFingerprint: "0123456789abcdef".repeat(4),
  });
  const saved = { ok: true, contractVersion: CONTRACT, replayed: false };
  const refusal = (status: number, reason?: string) => new ApiError(status, reason ? { ok: false, reason } : {});
  const dialog = () => screen.queryByRole("dialog", { name: DIALOG });
  const sent = () => post.mock.calls as unknown as [string, { expectedVersion?: number }][];

  let post: ReturnType<typeof vi.spyOn>;
  // `preview` and `commit` answer for their step: a value is returned, a thrown error is the refusal.
  const answer = (steps: { preview?: (body: { expectedVersion: number }) => unknown; commit?: () => unknown; check?: () => unknown } = {}) => {
    post.mockImplementation((async (path: string, body: { expectedVersion: number }) => {
      if (path === PREVIEW_PATH) return steps.preview ? steps.preview(body) : previewAt(body.expectedVersion);
      if (path === COMMIT_PATH) return steps.commit ? steps.commit() : saved;
      if (path === CHECK_PATH && steps.check) return steps.check();
      throw new Error(`unexpected POST ${path}`);
    }) as never);
  };
  const refuse = (error: ApiError) => () => { throw error; };
  const unknownThenNotApplied = {
    commit: () => { throw new ApiOutcomeUnknownError(new Error("lost")); },
    check: refuse(refusal(409, "operation_not_applied")),
  };

  function LivePanel({ reservationId = "reservation-1" }: { reservationId?: string | null }) {
    const menu = useReservationMenuChange({ scope: "login-1", enabled: true });
    return <ReservationDetailPanel reservationId={reservationId} onClose={() => {}} menuChange={menu} />;
  }
  const renderLive = () => render(<LivePanel />, { wrapper: createQueryWrapper(createTestQueryClient()) });

  beforeEach(() => {
    reservation = { ...reservation, status: "confirmed", version: 1 };
    post = vi.spyOn(api, "post");
    answer();
  });
  afterEach(() => post.mockRestore());

  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: ENTRY }));
    expect(dialog()).not.toBeNull();
  };
  const press = (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(screen.getByRole("button", { name }));
  const toCommit = async (user: ReturnType<typeof userEvent.setup>) => {
    await open(user);
    await press(user, "確認（試験用）");
    // The preview answers first; under load the button is not there yet when 確認 has just been pressed.
    await screen.findByRole("button", { name: "変更する（試験用）" });
    await press(user, "変更する（試験用）");
  };

  it("取得に失敗した詳細で保存結果を確認すると未保存の通知を出す", async () => {
    const user = userEvent.setup();
    answer(unknownThenNotApplied);
    const view = renderLive();
    await toCommit(user);
    view.rerender(<LivePanel reservationId={null} />);
    detailRead = "failed";
    view.rerender(<LivePanel />);
    expect(screen.getByRole("alert").textContent).toContain("予約情報の取得に失敗しました");

    await press(user, "確認する");

    expect(sent().at(-1)?.[0]).toBe(CHECK_PATH);
    expect((await screen.findByText(NOT_APPLIED)).getAttribute("role")).toBe("alert");
  });

  it("詳細の取得中は結果不明の確認だけを出し、取得失敗後は対象の予約だけに通知を出す", async () => {
    const user = userEvent.setup();
    answer(unknownThenNotApplied);
    const view = renderLive();
    await toCommit(user);
    view.rerender(<LivePanel reservationId={null} />);
    detailRead = "pending";
    view.rerender(<LivePanel />);
    expect(shown("保存できたか確認できていません")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();

    await press(user, "確認する");
    await waitFor(() => expect(shown("保存できたか確認できていません")).toHaveLength(0));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(shown(NOT_APPLIED)).toHaveLength(0);

    detailRead = "failed";
    view.rerender(<LivePanel reservationId="reservation-2" />);
    expect(screen.getByRole("alert").textContent).toContain("予約情報の取得に失敗しました");
    expect(shown(NOT_APPLIED)).toHaveLength(0);

    view.rerender(<LivePanel />);
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toContain(NOT_APPLIED);
  });

  // T066: red before the fix. The detail kept the booking as it was when the dialog opened (version 1) and
  // sent that version again, so the staff met version_conflict again until they closed and opened the dialog.
  it("版の不一致の後に選び直すと、読み直した予約の版で確認を送り、保存もその版になる", async () => {
    const user = userEvent.setup();
    let refused = false;
    answer({
      preview: (body) => {
        if (!refused) { refused = true; throw refusal(409, "version_conflict"); }
        return previewAt(body.expectedVersion);
      },
    });
    const view = renderLive();
    await open(user);
    await press(user, "確認（試験用）");
    expect((await within(dialog()!).findByRole("alert")).textContent).toBe("他の操作で予約が更新されました。最新の予約をご確認ください。");
    expect(sent()[0]).toEqual([PREVIEW_PATH, { contractVersion: CONTRACT, expectedVersion: 1, serviceIds: ["service-1"] }, { read: true }]);

    // The reservations are read again: the detail now has version 2, and the dialog is still open on the booking it opened on.
    reservation = { ...reservation, version: 2 };
    view.rerender(<LivePanel />);
    await press(user, "確認（試験用）");

    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(sent()[1]).toEqual([PREVIEW_PATH, { contractVersion: CONTRACT, expectedVersion: 2, serviceIds: ["service-1"] }, { read: true }]);
    await user.click(await screen.findByRole("button", { name: "変更する（試験用）" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(sent()[2][0]).toBe(COMMIT_PATH);
    expect(sent()[2][1].expectedVersion).toBe(2);
  });

  // T084: red before the fix. A refetch that raises the version while the table is shown left the old
  // before/after next to the new booking, and 変更する sent the old version (the server would refuse it).
  it("確認を見ている間に予約の版が変わったら、確認を捨てて、今の予約から選び直せる", async () => {
    const user = userEvent.setup();
    const view = renderLive();
    await open(user);
    await press(user, "確認（試験用）");
    await screen.findByRole("button", { name: "変更する（試験用）" });
    expect(post).toHaveBeenCalledTimes(1);

    reservation = { ...reservation, version: 2 };
    view.rerender(<LivePanel />);

    await waitFor(() => expect(screen.queryByRole("button", { name: "変更する（試験用）" })).toBeNull());
    expect(dialog()).not.toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
    // Choosing again checks the current booking's version.
    await press(user, "確認（試験用）");
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(sent()[1][1].expectedVersion).toBe(2);
  });

  // T084: the entry gives focus back after a save, where a held Enter must not open the dialog again (INT-12-14).
  it("「メニューを変更」で Enter を押し続けても、繰り返しは受け付けない (INT-12-14)", () => {
    const calendarReschedule = {
      scope: "scope-1",
      disabled: false,
      change: { busy: false, pending: false, unknown: null, notice: undefined, check: vi.fn(), close: vi.fn(), dismiss: vi.fn(), undoable: undefined } as never,
    };
    function CalendarPanel() {
      const menu = useReservationMenuChange({ scope: "login-1", enabled: true });
      return <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={menu} calendarReschedule={calendarReschedule} />;
    }
    render(<CalendarPanel />, { wrapper: createQueryWrapper(createTestQueryClient()) });
    const entry = screen.getByRole("button", { name: ENTRY });
    expect(fireEvent.keyDown(entry, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(entry, { key: "Enter" })).toBe(true);
  });

  // T072, green before T067: a refusal keeps the dialog open on its words, so the staff can choose again.
  it.each([
    ["slot_unavailable", 409],
    ["customer_time_conflict", 409],
    ["outside_business_hours", 400],
    ["store_closed", 400],
    ["preview_stale", 409],
    ["version_conflict", 409],
    ["service_not_available", 400],
    ["rate_limited", 429],
  ])("%s の失敗では、ダイアログを開いたまま、理由をダイアログの中に出す", async (reason, status) => {
    const user = userEvent.setup();
    answer({ commit: refuse(refusal(status, reason)) });
    renderLive();
    await toCommit(user);

    expect((await within(dialog()!).findByRole("alert")).textContent).toBeTruthy();
    expect(dialog()).not.toBeNull();
    expect(screen.getByRole("button", { name: ENTRY })).toBeTruthy();
    expect(post).toHaveBeenCalledTimes(2);
  });

  // T072, green before T067: nothing to choose again, so the dialog ends and the words are the detail's.
  it.each(["preview", "commit"] as const)("%s の no_change は、ダイアログを閉じて「変更がありません」を詳細に出す", async (stage) => {
    const user = userEvent.setup();
    answer(stage === "preview" ? { preview: refuse(refusal(409, "no_change")) } : { commit: refuse(refusal(409, "no_change")) });
    renderLive();
    await open(user);
    await press(user, "確認（試験用）");
    if (stage === "commit") await user.click(await screen.findByRole("button", { name: "変更する（試験用）" }));

    await waitFor(() => expect(dialog()).toBeNull());
    expect(shown("変更がありません")[0].getAttribute("role")).toBeNull();
    expect(screen.getByRole("button", { name: ENTRY })).toBeTruthy();
  });

  // PR-B review: a plain paragraph is not read out. The one region is there before the detail opens and outside it
  // (the sheet hides everything but the live regions from assistive tech), so what arrives in it is announced.
  const announcement = () => document.querySelector<HTMLElement>("[data-menu-change-announcement]");
  it.each([
    ["成功", undefined, "メニューを変更しました"],
    ["結果不明", () => { throw new ApiOutcomeUnknownError(new Error("lost")); }, "保存できたか確認できていません"],
  ])("%s の文は、最初からある role=status の領域に出して読み上げる", async (_name, commit, text) => {
    const user = userEvent.setup();
    answer({ commit });
    renderLive();
    const region = announcement()!;
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toBe("");

    await toCommit(user);

    await waitFor(() => expect(dialog()).toBeNull());
    expect(announcement()).toBe(region);
    expect(region.textContent).toBe(text);
    // The open detail hides the rest of the page from assistive tech; the region must not be in what it hides.
    expect(region.closest("[aria-hidden='true']")).toBeNull();
  });

  it("失敗の文は領域に重ねず、詳細の role=alert のままにする", async () => {
    const user = userEvent.setup();
    answer({ commit: refuse(refusal(403, "forbidden")) });
    renderLive();
    await toCommit(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(announcement()!.textContent).toBe("");
    expect(screen.getByText("権限がありません").getAttribute("role")).toBe("alert");
  });

  it("成功したら、ダイアログを閉じて「メニューを変更しました」を詳細に出す", async () => {
    const user = userEvent.setup();
    renderLive();
    await toCommit(user);

    await waitFor(() => expect(dialog()).toBeNull());
    expect(shown("メニューを変更しました")[0].getAttribute("role")).toBeNull();
    expect(screen.getByRole("button", { name: ENTRY })).toBeTruthy();
  });

  // T072, green before T067: a stopped entry has nothing to choose, so the dialog closes and the entry goes.
  it.each([
    ["feature_disabled", () => refusal(404, "feature_disabled")],
    ["404 の理由なし", () => refusal(404)],
    ["405 の理由なし", () => refusal(405)],
    ["unsupported_contract", () => refusal(400, "unsupported_contract")],
  ])("止まる失敗（%s）では、ダイアログを閉じて入口が消える", async (_name, error) => {
    const user = userEvent.setup();
    answer({ preview: refuse(error()) });
    renderLive();
    await open(user);
    await press(user, "確認（試験用）");

    await waitFor(() => expect(dialog()).toBeNull());
    expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  // T067 (red before it): choosing again would not get through, so these close the dialog too and the
  // shared words show in the detail as an error, not as a success.
  it.each([
    ["forbidden", 403, "権限がありません"],
    ["invalid_transition", 409, "この操作は現在の状態では実行できません"],
    ["not_found", 404, "対象が見つかりません"],
  ])("%s の失敗では、ダイアログを閉じて、文を詳細に出す", async (reason, status, text) => {
    const user = userEvent.setup();
    answer({ commit: refuse(refusal(status, reason)) });
    renderLive();
    await toCommit(user);

    await waitFor(() => expect(dialog()).toBeNull());
    // A failure must not look like a success: the same error style and role as the panel's other failures.
    const shown = screen.getByText(text);
    expect(shown.getAttribute("role")).toBe("alert");
    expect(shown.className).toContain("text-destructive");
    expect(post).toHaveBeenCalledTimes(2);
  });

  // PR-B review: a refusal that keeps the dialog open is the dialog's; the detail must not say it a second time as an alert.
  it("拒否の文は、ダイアログが開いている間は詳細に重ねて出さない", async () => {
    const user = userEvent.setup();
    answer({ preview: refuse(refusal(409, "slot_unavailable")) });
    renderLive();
    await open(user);
    await press(user, "確認（試験用）");

    const text = "次の予約や予定と重なるため変更できません。";
    await within(dialog()!).findByText(text);
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  // PR-B review: the last result's notice belongs to that change; a new dialog starts without it.
  it("前の結果の文は、ダイアログを開くと詳細から消える", async () => {
    const user = userEvent.setup();
    renderLive();
    await toCommit(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(shown("メニューを変更しました")).toHaveLength(1);

    await open(user);

    expect(shown("メニューを変更しました")).toHaveLength(0);
  });

  // A9: the save closes the dialog while the booking is read again, and 「メニューを変更」 is off until that ends.
  it("保存で閉じた後、読み直しが終わったら、フォーカスが「メニューを変更」に戻る", async () => {
    const user = userEvent.setup();
    const calendarReschedule = {
      scope: "scope-1",
      disabled: false,
      change: { busy: false, pending: false, unknown: null, notice: undefined, check: vi.fn(), close: vi.fn(), dismiss: vi.fn(), undoable: undefined } as never,
    };
    function CalendarPanel() {
      const menu = useReservationMenuChange({ scope: "login-1", enabled: true });
      return <ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={menu} calendarReschedule={calendarReschedule} />;
    }
    const view = render(<CalendarPanel />, { wrapper: createQueryWrapper(createTestQueryClient()) });
    const entry = screen.getByRole<HTMLButtonElement>("button", { name: ENTRY });
    await open(user);
    // The save raises the version: the booking is read again from here on.
    fetching = true;
    await press(user, "確認（試験用）");
    await user.click(await screen.findByRole("button", { name: "変更する（試験用）" }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(entry.disabled).toBe(true);
    expect(document.activeElement).not.toBe(entry);

    fetching = false;
    view.rerender(<CalendarPanel />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: ENTRY })));
  });

  // T027: closing without a save (キャンセル or Escape, both onClose) gives focus back to the entry too, on every screen.
  it("保存せずに閉じたら、フォーカスが「メニューを変更」に戻る", async () => {
    const user = userEvent.setup();
    renderLive();
    const entry = screen.getByRole("button", { name: ENTRY });
    await open(user);
    await press(user, "確認（試験用）");
    await screen.findByRole("button", { name: "変更する（試験用）" });

    await press(user, "閉じる（試験用）");
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(entry));
    expect(post).toHaveBeenCalledTimes(1);
  });
});

// PR-B review: the entry has its own flag. The menu API's switch, the menu hook's key and a booking that is
// being read again or could not be read gate it on every screen; the time change's stop flag does not.
describe("ReservationDetailPanel の「メニューを変更」の入口の止め方", () => {
  const ENTRY = "メニューを変更";
  const change = (extra: Record<string, unknown> = {}) => ({
    busy: false, pending: false, unknown: null, phase: "idle", notice: undefined,
    cancel: vi.fn(), dismiss: vi.fn(), check: vi.fn(), preview: vi.fn(), confirm: vi.fn(), ...extra,
  });
  const menu = (extra: Record<string, unknown> = {}) => ({ disabled: false, change: change(extra) as never });
  const timeChange = (disabled: boolean) => ({
    scope: "scope-1",
    disabled,
    change: { busy: false, pending: false, unknown: null, notice: undefined, check: vi.fn(), close: vi.fn(), dismiss: vi.fn(), undoable: undefined } as never,
  });
  const entry = () => screen.getByRole<HTMLButtonElement>("button", { name: ENTRY });
  const open = (calendarReschedule?: ReturnType<typeof timeChange>, prop = menu()) =>
    render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} menuChange={prop} calendarReschedule={calendarReschedule} />);

  beforeEach(() => {
    reservation = { ...reservation, status: "confirmed", version: 1 };
  });

  it.each([
    ["読み直し中", () => { fetching = true; }],
    ["読み直しの失敗", () => { queryFailed = true; }],
    ["版が 0", () => { reservation = { ...reservation, version: 0 }; }],
    ["版が整数でない", () => { reservation = { ...reservation, version: 1.5 }; }],
  ])("%s のあいだは、calendarReschedule が無い画面でも押せない", (_name, given) => {
    given();
    open();
    expect(entry().disabled).toBe(true);
  });

  it("calendarReschedule が無くても、何も保留がなければ押せる", () => {
    open();
    expect(entry().disabled).toBe(false);
  });

  it("時刻の変更の入口が止まっていても、メニューの入口は押せる（時刻のボタンは止まったまま）", () => {
    open(timeChange(true));
    expect(entry().disabled).toBe(false);
    for (const name of ["開始時刻を変更", "長さを変更"]) {
      expect(screen.getByRole<HTMLButtonElement>("button", { name }).disabled).toBe(true);
    }
  });

  // The entry is off while the read has failed, so the reason and the retry show wherever the entry does.
  it("読み直しの失敗のとき、calendarReschedule が無い画面でも理由と「予約情報を再取得」を出す", async () => {
    const user = userEvent.setup();
    queryFailed = true;
    open();
    expect(entry().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("最新の予約情報を取得できませんでした。");
    await user.click(screen.getByRole("button", { name: "予約情報を再取得" }));
    expect(refetchReservation).toHaveBeenCalledTimes(1);
  });

  it("読み直しが失敗していなければ、理由は出さない", () => {
    open();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["読み直し中", () => { fetching = true; }, null],
    ["オフラインで読み直しを待つ間", () => { paused = true; }, "オフラインのため、最新の予約情報を読み込めません。通信が回復すると読み込みます。"],
    ["読み直しの失敗", () => { queryFailed = true; }, "最新の予約情報を取得できませんでした。"],
  ])("どの画面でも、%s は、古い内容から変更を始めず、開いていた確認も送らない", async (_name, given, notice) => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval" };
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "承認" }));
    given();
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByRole("button", { name: "予約を承認する" })).toHaveProperty("disabled", true);
    expect(dialog.queryByRole("alert")?.textContent ?? null).toBe(notice);
    await user.click(dialog.getByRole("button", { name: "戻る" }));
    for (const name of ["承認", "却下", "開始時刻を変更", "長さを変更"]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
    expect(screen.queryByRole("alert")?.textContent ?? null).toBe(notice);
    // オフラインの間は、つながれば続きを読むので、押すものは無い。
    expect(screen.queryByRole("button", { name: "予約情報を再取得" }) !== null).toBe(queryFailed);
  });

  it("却下の送信と読み直しが続けて失敗しても、確認の中で読み直し、書いた理由のまま送れる", async () => {
    const user = userEvent.setup();
    reservation = { ...reservation, status: "pending_approval" };
    const { rerender } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "却下" }));
    await user.type(screen.getByLabelText("却下理由（任意・お客様に通知されます）"), "別日時をご案内します");
    await user.click(screen.getByRole("button", { name: "予約を却下する" }));
    await act(async () => { runAction.mock.calls[0][1].onError(new TypeError("Failed to fetch")); });

    queryFailed = true;
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    const dialog = within(screen.getByRole("alertdialog"));
    expect(dialog.getByRole("button", { name: "予約を却下する" })).toHaveProperty("disabled", true);
    await user.click(dialog.getByRole("button", { name: "予約情報を再取得" }));
    expect(refetchReservation).toHaveBeenCalledTimes(1);

    queryFailed = false;
    rerender(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} />);
    await user.click(dialog.getByRole("button", { name: "予約を却下する" }));
    expect(runAction).toHaveBeenCalledTimes(2);
    expect(runAction).toHaveBeenLastCalledWith(expect.objectContaining({ action: "reject", reason: "別日時をご案内します" }), expect.anything());
  });

  it("メニュー側の止め（disabled）なら、入口は出ない", () => {
    open(timeChange(false), { ...menu(), disabled: true });
    expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
  });

  it("Enter を押し続けても、calendarReschedule が無い画面で繰り返しを受け付けない (INT-12-14)", () => {
    open();
    for (const name of ["開始時刻を変更", "長さを変更", ENTRY]) {
      const button = screen.getByRole("button", { name });
      expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
      expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
    }
  });

  it("押してダイアログを開くとき、前の結果の文を消す（dismiss）", async () => {
    const user = userEvent.setup();
    const prop = menu();
    open(undefined, prop);
    await user.click(entry());
    expect((prop.change as { dismiss: ReturnType<typeof vi.fn> }).dismiss).toHaveBeenCalledTimes(1);
  });

  describe("予約の詳細を出せないあいだ", () => {
    const UNKNOWN = "保存できたか確認できていません";
    it.each(["pending", "failed"] as const)("%s: 別の予約の「結果不明」と「確認する」は出さない", (read) => {
      detailRead = read;
      open(undefined, menu({ busy: true, unknown: { checking: false }, reservationId: "reservation-other" }));
      expect(shown(UNKNOWN)).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "確認する" })).toBeNull();
    });

    it.each(["pending", "failed"] as const)("%s: 開いている予約自身の「結果不明」は出す", (read) => {
      detailRead = read;
      open(undefined, menu({ busy: true, unknown: { checking: false }, reservationId: "reservation-1" }));
      expect(shown(UNKNOWN)).toHaveLength(1);
      expect(screen.getByRole("button", { name: "確認する" })).toBeTruthy();
    });
  });

  describe("別の予約の保存が送信中か結果不明のとき", () => {
    const HINT = "他の予約の保存の確認が終わるまで、変更はできません。";
    it.each([
      ["送信中", { busy: true, pending: true, phase: "committing" }],
      ["結果不明", { busy: true, unknown: { checking: false } }],
    ])("%s: 変更の入口が止まっている理由を詳細に出す", (_name, state) => {
      open(undefined, menu({ ...state, reservationId: "reservation-other" }));
      expect(entry().disabled).toBe(true);
      expect(screen.getByText(HINT)).toBeTruthy();
    });

    // FormHint keeps its status region mounted, so the text arrives as a change and the button can point at it.
    it("理由の領域は常に置き、止まっているあいだだけ入口がそれを指す", () => {
      // The detail is a dialog in a portal, so look in the document.
      const hint = () => document.querySelector("#detail-menu-busy-reason");
      const { unmount } = open();
      expect(hint()?.getAttribute("role")).toBe("status");
      expect(hint()?.textContent).toBe("");
      expect(entry().getAttribute("aria-describedby")).toBeNull();
      unmount();

      open(undefined, menu({ busy: true, pending: true, phase: "committing", reservationId: "reservation-other" }));
      expect(hint()?.textContent).toBe(HINT);
      expect(entry().getAttribute("aria-describedby")).toBe("detail-menu-busy-reason");
    });

    // The key lives in one hook for the whole admin app, so another booking's key must not shut this booking's writes.
    it.each([
      ["送信中", { busy: true, pending: true, phase: "committing" }],
      ["結果不明", { busy: true, unknown: { checking: false } }],
    ])("%s: この予約のほかのボタンは、保留が無いときと同じ", (_name, state) => {
      const names = ["完了", "来店なし", "キャンセル", "開始時刻を変更", "長さを変更", "カルテを開く"];
      const disabledStates = () => names.map((name) => screen.getByRole<HTMLButtonElement>("button", { name }).disabled);
      const { unmount } = render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={vi.fn()} menuChange={menu()} />);
      const free = disabledStates();
      unmount();
      render(<ReservationDetailPanel reservationId="reservation-1" onClose={() => {}} onOpenChart={vi.fn()} menuChange={menu({ ...state, reservationId: "reservation-other" })} />);
      expect(free).toContain(false);
      expect(disabledStates()).toEqual(free);
      expect(entry().disabled).toBe(true);
      expect(screen.queryByText(/は開けません。/)).toBeNull();
    });

    it("この予約自身の保存なら、理由の文は出さない", () => {
      open(undefined, menu({ busy: true, unknown: { checking: false }, reservationId: "reservation-1" }));
      expect(screen.queryByText(HINT)).toBeNull();
    });

    it("何も保留がなければ、理由の文は出さない", () => {
      open();
      expect(screen.queryByText(HINT)).toBeNull();
    });
  });
});
