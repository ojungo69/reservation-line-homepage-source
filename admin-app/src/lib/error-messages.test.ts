import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, ApiOutcomeUnknownError } from "./api-client";
import * as authLogout from "./auth-logout";
import {
  actionErrorMessage,
  errorMessage,
  showErrorToast,
} from "./error-messages";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

describe("error message lookup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("maps known codes and preserves unknown direct lookups", () => {
    expect(errorMessage("slot_unavailable")).toBe(
      "選択した時間帯は既に埋まっています",
    );
    expect(errorMessage("future_error")).toBe("future_error");
  });

  it("prefers an ApiError reason and maps it", () => {
    expect(
      actionErrorMessage(
        new ApiError(409, { reason: "customer_time_conflict" }),
      ),
    ).toBe("同じ時間帯に既に予約があります");
  });

  it("explains that an unavailable LINE check leaves approval blocked and can be retried", () => {
    expect(actionErrorMessage(new ApiError(503, { reason: "line_check_unavailable" }))).toBe(
      "LINEへの到達状況を確認できないため、承認できません。時間をおいてもう一度お試しください。",
    );
  });

  it("uses the ApiError error field when reason is absent", () => {
    expect(
      actionErrorMessage(
        new ApiError(400, { error: "invalid_request" }),
      ),
    ).toBe("入力内容に誤りがあります");
  });

  it("explains how to change linked closure dates while preserving reason-only edits", () => {
    const error = new ApiError(409, { error: "linked_closure_dates_immutable" });
    const message = "Google予定と連動する休業の日時は変更できません。日時を変える場合は休業を取り消し、新しいGoogle予定を再承認してください。理由のみ変更できます";
    expect(actionErrorMessage(error)).toBe(message);
    showErrorToast(error, "休業日の更新に失敗しました");
    expect(toast.error).toHaveBeenCalledWith(message);
  });

  it("uses a caller's message for one reason and keeps the shared message elsewhere", () => {
    const error = new ApiError(409, { reason: "has_future_reservations" });
    showErrorToast(error, "リソースの更新に失敗しました", { has_future_reservations: "将来の予約があるため無効化できません" });
    expect(toast.error).toHaveBeenLastCalledWith("将来の予約があるため無効化できません");
    showErrorToast(error, "サービスの削除に失敗しました");
    expect(toast.error).toHaveBeenLastCalledWith("将来の予約があるため削除できません");
  });

  it.each([
    new ApiError(500, { reason: "future_error" }),
    new ApiError(500, null),
  ])("uses a safe action fallback for unmapped API errors", (error) => {
    expect(actionErrorMessage(error)).toBe("操作に失敗しました");
  });

  it("does not expose non-API network error text", () => {
    expect(actionErrorMessage(new TypeError("Failed to fetch"))).toBe(
      "通信に失敗しました",
    );
  });

  it("preserves the uncertainty of a lost write response in both error displays", () => {
    const error = new ApiOutcomeUnknownError(new TypeError("Failed to fetch"));
    const message = "処理結果を確認できません。重複操作を避けるため、最新の状態を確認してから操作してください";
    expect(actionErrorMessage(error)).toBe(message);
    showErrorToast(error, "保存できませんでした");
    expect(toast.error).toHaveBeenCalledWith(message);
  });

  it("toasts a mapped ApiError reason", () => {
    showErrorToast(
      new ApiError(403, { reason: "forbidden" }),
      "fallback",
    );
    expect(toast.error).toHaveBeenCalledWith("権限がありません");
  });

  it("toasts a mapped ApiError error field", () => {
    showErrorToast(
      new ApiError(404, { error: "not_found" }),
      "fallback",
    );
    expect(toast.error).toHaveBeenCalledWith(
      "対象が見つかりません",
    );
  });

  it("toasts the supplied fallback for unknown or bodyless ApiErrors", () => {
    showErrorToast(
      new ApiError(500, { reason: "future_error" }),
      "保存できませんでした",
    );
    showErrorToast(new ApiError(500, null), "もう一度お試しください");
    expect(toast.error.mock.calls).toEqual([
      ["保存できませんでした"],
      ["もう一度お試しください"],
    ]);
  });

  it("uses the default fallback for a non-API error", () => {
    showErrorToast(new Error("network"));
    expect(toast.error).toHaveBeenCalledWith("操作に失敗しました");
  });

  it.each([
    new ApiError(401, null),
    new ApiError(401, { reason: "forbidden" }),
    new ApiError(403, null),
    new ApiError(403, {}),
  ])("Access認証エラーでは操作結果にも再ログインを案内する（%s）", (error) => {
    expect(actionErrorMessage(error)).toBe(
      "ログインの有効期限が切れた可能性があります。再ログインしてください",
    );
  });

  it.each([401, 403])("理由のない %s の通知からAccessの再ログインに進める", (status) => {
    const relogin = vi.spyOn(authLogout, "relogin").mockImplementation(() => {});

    showErrorToast(new ApiError(status, null), "予約作成に失敗しました");

    expect(toast.error).toHaveBeenCalledWith(
      "ログインの有効期限が切れた可能性があります。再ログインしてください",
      { action: { label: "再ログイン", onClick: expect.any(Function) } },
    );
    const options = toast.error.mock.calls[0]?.[1];
    options.action.onClick();
    expect(relogin).toHaveBeenCalledExactlyOnceWith(status);
  });

  it.each([
    { reason: "admin_auth_failed" },
    { error: "admin_auth_failed" },
  ])("Access JWT認証失敗の403では再ログインを案内する（%s）", (body) => {
    const error = new ApiError(403, body);
    const message = "ログインの有効期限が切れた可能性があります。再ログインしてください";
    expect(actionErrorMessage(error)).toBe(message);
    showErrorToast(error);
    expect(toast.error).toHaveBeenCalledWith(message, {
      action: { label: "再ログイン", onClick: expect.any(Function) },
    });
  });

  it.each([
    { body: { error: "forbidden" }, message: "権限がありません" },
    { body: { reason: "admin_not_registered" }, message: "操作に失敗しました" },
  ])("明示された403の権限不足には再ログインを提案しない（$body）", ({ body, message }) => {
    const error = new ApiError(403, body);
    expect(actionErrorMessage(error)).toBe(message);
    showErrorToast(error);
    expect(toast.error).toHaveBeenCalledWith(message);
  });
});
