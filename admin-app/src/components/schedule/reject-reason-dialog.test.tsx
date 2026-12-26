import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RejectReasonDialog } from "./reject-reason-dialog";

it("送った後に同じ予約で開き直すと、打った理由が残っている。別の予約と、やめた後には残さない", async () => {
  const onConfirm = vi.fn();
  const dialog = (bookingId: string | null) => (
    <RejectReasonDialog bookingId={bookingId} description="" onOpenChange={() => {}} onConfirm={onConfirm} />
  );
  const field = () => screen.getByRole<HTMLTextAreaElement>("textbox");
  const view = render(dialog("booking-1"));
  await userEvent.type(field(), "予定変更のため");
  await userEvent.click(screen.getByRole("button", { name: "却下する" }));
  expect(onConfirm).toHaveBeenCalledWith("予定変更のため");

  // 送る前に閉じるので、断られた後は開き直すことになる。
  view.rerender(dialog(null));
  expect(screen.queryByRole("textbox")).toBeNull();
  view.rerender(dialog("booking-1"));
  expect(field().value).toBe("予定変更のため");

  view.rerender(dialog(null));
  view.rerender(dialog("booking-2"));
  expect(field().value).toBe("");

  view.rerender(dialog("booking-1"));
  expect(field().value).toBe("予定変更のため");
  await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
  expect(field().value).toBe("");
});
