import { useState } from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { useReservationMenuChange } from "@/hooks/use-reservation-menu-change";
import { createTestQueryClient, createQueryWrapper } from "@/test-utils/query-client";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api,
}));

// spec 011 T027・T029: the staff's dialog that changes the menus of a booking. The hook owns the
// sending state and the key (contract §5); the dialog gets the phase and two calls, and reads the
// menu list and the store's Google link from the settings, as the detail panel does.
const settingsState = vi.hoisted(() => {
  const service = (id: string, name: string, durationMinutes: number, storeId = "store-1", active = true) => ({
    id, storeId, name, durationMinutes, active,
  });
  return {
    googleCalendarId: "calendar-1" as string | null,
    // The settings read: loaded, still loading, or failed with nothing to show.
    refetch: vi.fn(),
    read: "loaded" as "loaded" | "loading" | "failed",
    services: [
      service("svc-cut", "カット", 60),
      service("svc-color", "カラー", 90),
      service("svc-perm", "パーマ", 120),
      service("svc-long-a", "長時間A", 120),
      service("svc-long-b", "長時間B", 120),
      // Attached to the booking but switched off since, and one that is off and not attached.
      service("svc-old", "旧メニュー", 30, "store-1", false),
      service("svc-off", "停止中メニュー", 30, "store-1", false),
      service("svc-other-store", "渋谷メニュー", 45, "store-2"),
    ],
  };
});

vi.mock("@/hooks/use-settings", () => {
  const data = () => ({
    ok: true,
    settings: {
      stores: [
        { id: "store-1", name: "新宿店", googleCalendarId: settingsState.googleCalendarId },
        { id: "store-2", name: "渋谷店", googleCalendarId: null },
      ],
      services: settingsState.services,
    },
  });
  return {
    useSettings: () => settingsState.read === "loaded"
      ? { data: data(), isPending: false, isError: false, refetch: settingsState.refetch }
      : { data: undefined, isPending: settingsState.read === "loading", isError: settingsState.read === "failed" },
    useSettingsSelect: (select: (value: ReturnType<typeof data>) => unknown) => ({ data: select(data()) }),
  };
});

import { ReservationMenuDialog } from "./reservation-menu-dialog";

type Snapshot = {
  services: { serviceId: string; name: string; durationMinutes: number }[];
  treatmentMinutes: number;
  occupancyMinutes: number;
  startAt: string;
  endAt: string;
};
type Phase = "idle" | "previewing" | "confirming" | "committing";

// 10:00 start. Before: カット 60 + 旧メニュー 30 = 90 treatment, 95 booked, ends 11:35.
const before: Snapshot = {
  services: [
    { serviceId: "svc-cut", name: "カット", durationMinutes: 60 },
    { serviceId: "svc-old", name: "旧メニュー", durationMinutes: 30 },
  ],
  treatmentMinutes: 90,
  occupancyMinutes: 95,
  startAt: "2026-12-20T01:00:00.000Z",
  endAt: "2026-12-20T02:35:00.000Z",
};
// After: カット 60 + カラー 90 = 150 treatment, 155 booked, ends 12:35.
const after: Snapshot = {
  services: [
    { serviceId: "svc-cut", name: "カット", durationMinutes: 60 },
    { serviceId: "svc-color", name: "カラー", durationMinutes: 90 },
  ],
  treatmentMinutes: 150,
  occupancyMinutes: 155,
  startAt: "2026-12-20T01:00:00.000Z",
  endAt: "2026-12-20T03:35:00.000Z",
};

const reservation = {
  id: "res-1",
  storeId: "store-1",
  serviceId: "svc-cut",
  serviceIds: ["svc-cut", "svc-old"],
  version: 4,
  startAt: "2026-12-20T10:00:00+09:00",
  endAt: "2026-12-20T11:35:00+09:00",
};

const preview = vi.fn();
const commit = vi.fn();
const onClose = vi.fn();

function controller(phase: Phase = "idle") {
  return {
    phase,
    preview,
    commit,
    confirmation: phase === "confirming" || phase === "committing"
      ? { before, after, lockPlan: "rewrite" as const }
      : undefined,
  };
}

function renderDialog(
  phase: Phase = "idle",
  target: Omit<typeof reservation, "serviceIds"> & { serviceIds?: string[] } = reservation,
) {
  return render(
    <ReservationMenuDialog open reservation={target} change={controller(phase)} onClose={onClose} />,
  );
}

// The detail's own button opens the dialog, as in the detail panel, so that closing has somewhere to return.
function Harness({ phase = "idle" as Phase }: Readonly<{ phase?: Phase }>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>メニューを変更</button>
      <ReservationMenuDialog
        open={open}
        reservation={reservation}
        change={controller(phase)}
        onClose={() => {
          onClose();
          setOpen(false);
        }}
      />
    </>
  );
}

const checkbox = (name: string) => screen.getByRole("checkbox", { name: new RegExp(name) }) as HTMLInputElement;
// The label of an attached menu that is off also holds its notice; the menu's name and minutes come first.
const INACTIVE_NOTICE = "使われていないメニューです。外すと選び直せません";
const checkedNames = () =>
  screen.getAllByRole("checkbox").filter((box) => (box as HTMLInputElement).checked)
    .map((box) => (box.closest("label")?.textContent ?? "").replace(INACTIVE_NOTICE, ""));
const tableRow = (label: string) => {
  const row = within(screen.getByRole("table")).getAllByRole("row").find((r) => r.textContent?.startsWith(label));
  if (!row) throw new Error(`no row starting with ${label}`);
  return row;
};

beforeEach(() => {
  settingsState.googleCalendarId = "calendar-1";
  settingsState.read = "loaded";
  preview.mockReset();
  commit.mockReset();
  onClose.mockReset();
});
afterEach(() => cleanup());

describe("ReservationMenuDialog: the choice", () => {
  it("is a modal with a spoken name", () => {
    renderDialog();

    expect(screen.getByRole("dialog", { name: "メニューを変更" })).toBeTruthy();
  });

  it("lists the booking's store's active menus and the attached one that is off, and no one else's", () => {
    renderDialog();

    for (const name of ["カット", "カラー", "パーマ", "旧メニュー"]) expect(checkbox(name)).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /停止中メニュー/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /渋谷メニュー/ })).toBeNull();
  });

  it("starts from the booking's own menus", () => {
    renderDialog();

    expect(checkedNames()).toEqual(["カット (60分)", "旧メニュー (30分)"]);
  });

  it("starts from the one representative menu when the booking has no list of menus", () => {
    renderDialog("idle", { ...reservation, serviceIds: undefined });

    expect(checkedNames()).toEqual(["カット (60分)"]);
  });

  it("says the attached menu that is off is not in use, and only that one", () => {
    renderDialog();

    const notice = "使われていないメニューです。外すと選び直せません";
    expect(screen.getAllByText(notice)).toHaveLength(1);
    expect(checkbox("旧メニュー").closest("label")?.textContent).toContain(notice);
    expect(checkbox("カット").closest("label")?.textContent).not.toContain(notice);
  });

  it.each([
    ["loading", "メニューを読み込み中です。"],
    ["failed", "設定を読み込めませんでした"],
  ] as const)("does not let 確認 go out while the menus are %s", async (read, text) => {
    const user = userEvent.setup();
    settingsState.read = read;
    renderDialog();

    expect(screen.getByText(text)).toBeTruthy();
    const confirmButton = screen.getByRole("button", { name: "確認" }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
    await user.click(confirmButton);
    expect(preview).not.toHaveBeenCalled();
  });

  it("totals the chosen treatment time and follows the choice", async () => {
    const user = userEvent.setup();
    renderDialog();
    expect(screen.getByText("選択中 2件・施術 合計90分")).toBeTruthy();

    await user.click(checkbox("旧メニュー"));
    await user.click(checkbox("カラー"));

    expect(screen.getByText("選択中 2件・施術 合計150分")).toBeTruthy();
  });

  it("explains the 12-menu and 235-minute limits in the words of the create screen, once it matters", () => {
    const limits = "メニューは最大12件・施術時間の合計235分まで選択できます";
    const { unmount } = renderDialog();
    expect(screen.queryByText(limits)).toBeNull();
    unmount();

    // 120 + 120 would be 240: one more of 120 minutes cannot be added.
    renderDialog("idle", { ...reservation, serviceIds: ["svc-long-a"] });
    expect(screen.getByText(limits)).toBeTruthy();
    expect(checkbox("長時間B").disabled).toBe(true);
  });

  it("says to choose fewer when the booking opens over the limit", () => {
    renderDialog("idle", { ...reservation, serviceIds: ["svc-long-a", "svc-long-b"] });

    expect(screen.getByRole("alert").textContent).toBe(
      "メニューは最大12件・施術時間の合計235分以内になるように選択を減らしてください",
    );
  });

  it("asks for the preview with the chosen menus, in order", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.click(checkbox("旧メニュー"));
    await user.click(checkbox("カラー"));
    await user.click(screen.getByRole("button", { name: "確認" }));

    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledWith(["svc-cut", "svc-color"]);
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("ReservationMenuDialog: what the settings and the booking say now", () => {
  const SERVICES = structuredClone(settingsState.services);
  afterEach(() => { settingsState.services = structuredClone(SERVICES); });
  const withService = (id: string, change: Partial<(typeof SERVICES)[number]>) =>
    settingsState.services.map((s) => (s.id === id ? { ...s, ...change } : s));

  it("waits for settings to include every attached menu before previewing", async () => {
    const user = userEvent.setup();
    settingsState.services = SERVICES.filter((service) => service.id !== "svc-old");
    const view = renderDialog();
    const confirm = screen.getByRole("button", { name: "確認" });
    expect(confirm).toHaveProperty("disabled", true);
    await user.click(confirm);
    expect(preview).not.toHaveBeenCalled();
    expect(settingsState.refetch).toHaveBeenCalledOnce();

    settingsState.services = structuredClone(SERVICES);
    view.rerender(<ReservationMenuDialog open reservation={reservation} change={controller()} onClose={onClose} />);
    expect(checkedNames()).toEqual(["カット (60分)", "旧メニュー (30分)"]);
    await user.click(confirm);
    expect(preview).toHaveBeenCalledExactlyOnceWith(["svc-cut", "svc-old"]);
  });

  // A3: a menu chosen just now and switched off since is gone from the list, and must not be sent.
  it("does not send a menu that has left the list since it was chosen", async () => {
    const user = userEvent.setup();
    const view = renderDialog();
    await user.click(checkbox("カラー"));
    expect(checkedNames()).toContain("カラー (90分)");

    settingsState.services = withService("svc-color", { active: false });
    view.rerender(<ReservationMenuDialog open reservation={reservation} change={controller()} onClose={onClose} />);
    expect(screen.queryByRole("checkbox", { name: /カラー/ })).toBeNull();
    expect(screen.getByText("選択中 2件・施術 合計90分")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "確認" }));

    expect(preview).toHaveBeenCalledWith(["svc-cut", "svc-old"]);
  });

  // A6: after the booking is read again, the dialog starts the choice over from the booking as it is now.
  it("rebuilds the choice from the booking read again", async () => {
    const user = userEvent.setup();
    const view = renderDialog();
    await user.click(checkbox("旧メニュー"));
    await user.click(checkbox("カラー"));
    expect(checkedNames()).toEqual(["カット (60分)", "カラー (90分)"]);

    const reread = { ...reservation, version: 5, serviceIds: ["svc-cut", "svc-perm"] };
    view.rerender(<ReservationMenuDialog open reservation={reread} change={controller()} onClose={onClose} />);

    expect(checkedNames()).toEqual(["カット (60分)", "パーマ (120分)"]);
    // The menu no longer attached and switched off is not offered any more.
    expect(screen.queryByRole("checkbox", { name: /旧メニュー/ })).toBeNull();
  });

  it("keeps the refusal on screen when the booking is read again", () => {
    const view = renderDialog();
    const refused = { phase: "idle" as const, preview, commit, notice: { text: "他の操作で予約が更新されました。", error: true } };
    view.rerender(<ReservationMenuDialog open reservation={reservation} change={refused} onClose={onClose} />);
    expect(screen.getByRole("alert").textContent).toBe("他の操作で予約が更新されました。");

    view.rerender(<ReservationMenuDialog open reservation={{ ...reservation, version: 5 }} change={refused} onClose={onClose} />);
    expect(screen.getByRole("alert").textContent).toBe("他の操作で予約が更新されました。");
  });

  // A7
  it("is no taller than the screen and scrolls", () => {
    renderDialog();

    const dialog = screen.getByRole("dialog", { name: "メニューを変更" });
    expect(dialog.className).toMatch(/\bmax-h-\[calc\(100dvh-/);
    expect(dialog.className).toContain("overflow-y-auto");
  });

  // A8: the label says that taking an unused menu off cannot be undone.
  it("does not let an unused menu that was taken off be chosen again", async () => {
    const user = userEvent.setup();
    renderDialog();
    expect(checkbox("旧メニュー").disabled).toBe(false);

    await user.click(checkbox("旧メニュー"));
    expect(checkbox("旧メニュー").checked).toBe(false);
    expect(checkbox("旧メニュー").disabled).toBe(true);
    await user.click(checkbox("旧メニュー"));
    await user.click(screen.getByRole("button", { name: "確認" }));

    expect(preview).toHaveBeenCalledWith(["svc-cut"]);
  });
});

describe("ReservationMenuDialog: the confirmation", () => {
  it("shows menus, treatment time, booked length and end, before and after", () => {
    renderDialog("confirming");

    const menus = tableRow("メニュー").textContent ?? "";
    expect(menus).toContain("旧メニュー");
    expect(menus).toContain("カラー");
    expect(tableRow("施術時間").textContent).toMatch(/90分.*150分/);
    expect(tableRow("予約の長さ").textContent).toMatch(/95分.*155分/);
    expect(tableRow("枠の解放").textContent).toMatch(/11:35.*12:35/);
  });

  // The row names are short words: breaking one in the middle (「予約の長/さ」) on a narrow screen reads badly.
  it("keeps each row name and column name on one line", () => {
    renderDialog("confirming");
    const table = within(screen.getByRole("table"));
    for (const header of [...table.getAllByRole("rowheader"), ...table.getAllByRole("columnheader")]) {
      expect(header.className.split(" ")).toContain("whitespace-nowrap");
    }
  });

  it("says the customer is not told", () => {
    renderDialog("confirming");

    expect(screen.getByText("お客様へは通知されません")).toBeTruthy();
  });

  it("names Google only when the booking's store is linked to a Google calendar", () => {
    const { unmount } = renderDialog("confirming");
    expect(screen.getByText(/Google/)).toBeTruthy();
    unmount();

    settingsState.googleCalendarId = null;
    renderDialog("confirming");
    expect(screen.queryByText(/Google/)).toBeNull();
  });

  it("saves with 変更する, once", async () => {
    const user = userEvent.setup();
    renderDialog("confirming");

    await user.click(screen.getByRole("button", { name: "変更する" }));

    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("does not offer 変更する before a preview has come back", () => {
    renderDialog("idle");

    expect(screen.queryByRole("button", { name: "変更する" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("ReservationMenuDialog: focus and keyboard (T029)", () => {
  it("closes on Escape", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.keyboard("{Escape}");

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on キャンセル", async () => {
    const user = userEvent.setup();
    renderDialog();

    await user.click(screen.getByRole("button", { name: "キャンセル" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close on Escape while it is saving", async () => {
    const user = userEvent.setup();
    renderDialog("committing");

    await user.keyboard("{Escape}");

    expect(onClose).not.toHaveBeenCalled();
  });

  it("tabs through the menus, then Cancel, then 確認", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "メニューを変更" }));
    const dialog = await screen.findByRole("dialog", { name: "メニューを変更" });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    const stops: string[] = [];
    const label = (el: Element | null) =>
      el instanceof HTMLInputElement && el.type === "checkbox" ? "checkbox" : (el?.textContent ?? "").trim();
    stops.push(label(document.activeElement));
    for (let i = 0; i < 12 && !stops.includes("確認"); i += 1) {
      await user.tab();
      stops.push(label(document.activeElement));
    }

    const cancel = stops.indexOf("キャンセル");
    const confirm = stops.indexOf("確認");
    expect(stops.lastIndexOf("checkbox")).toBeGreaterThan(-1);
    expect(stops.lastIndexOf("checkbox")).toBeLessThan(cancel);
    expect(cancel).toBeLessThan(confirm);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("presses 確認 with Enter", async () => {
    const user = userEvent.setup();
    renderDialog();
    screen.getByRole("button", { name: "確認" }).focus();

    await user.keyboard("{Enter}");

    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledWith(["svc-cut", "svc-old"]);
  });

  it("presses 変更する with Enter", async () => {
    const user = userEvent.setup();
    renderDialog("confirming");
    screen.getByRole("button", { name: "変更する" }).focus();

    await user.keyboard("{Enter}");

    expect(commit).toHaveBeenCalledTimes(1);
  });
});

// spec 011 T037 (contracts §4, FR-008, FR-010, FR-021): the dialog with the real hook, as the detail panel
// joins them, and the staff's words for each refusal. Nothing is sent again by itself and nothing goes to an
// older write route. The hook's notice reaches the dialog as `notice`: an error stays in the dialog, so the
// choice can be made again; one that is not an error (no change) ends the dialog.
const PREVIEW_PATH = "/api/admin/reservations/res-1/menu-change/preview";
const COMMIT_PATH = "/api/admin/reservations/res-1/menu-change/commit";
const FINGERPRINT = "0123456789abcdef".repeat(4);
const previewResponse = {
  ok: true,
  contractVersion: "reservation-menu-change-v1",
  reservationId: "res-1",
  version: 4,
  before,
  after,
  lockPlan: "rewrite",
  previewFingerprint: FINGERPRINT,
};
const refusal = (status: number, reason: string) => new ApiError(status, { ok: false, reason });

function Live({ version = 4 }: Readonly<{ version?: number }>) {
  const hook = useReservationMenuChange({ scope: "login-1", enabled: true });
  const change = hook?.change;
  const [open, setOpen] = useState(true);
  const target = { ...reservation, version };
  if (!change) return null;
  return (
    <>
      {open && (
        <ReservationMenuDialog
          open
          reservation={target}
          change={{
            phase: change.phase,
            preview: (serviceIds) => { void change.preview(target, serviceIds); },
            commit: change.confirm,
            confirmation: change.confirmation,
            notice: change.notice,
          }}
          onClose={() => {
            onClose();
            change.cancel();
            setOpen(false);
          }}
        />
      )}
      {!open && change.notice && <p>{change.notice.text}</p>}
    </>
  );
}

function renderLive(version = 4) {
  const client = createTestQueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const view = render(<Live version={version} />, { wrapper: createQueryWrapper(client) });
  return { ...view, invalidate };
}
const sentPaths = () => api.post.mock.calls.map(([path]) => path as string);
// 確認 → 変更する, the way the staff do it.
async function toCommit(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "確認" }));
  await user.click(await screen.findByRole("button", { name: "変更する" }));
}
// Long enough for an automatic resend, if there were one, to have gone out.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
function expectNothingElseWasWritten() {
  expect(api.put).not.toHaveBeenCalled();
  expect(api.patch).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
}

describe("ReservationMenuDialog: refusals (T037)", () => {
  beforeEach(() => {
    // sentPaths() and the put/patch/delete checks read calls, so drop the ones earlier tests made.
    for (const method of [api.post, api.put, api.patch, api.delete]) method.mockClear();
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw new Error(`unexpected POST ${path}`);
    });
  });

  it.each([
    // The words of contracts §5 for a booking whose menu changes; the shared table's are for choosing a time.
    ["slot_unavailable", 409, "次の予約や予定と重なるため変更できません。"],
    ["customer_time_conflict", 409, "お客様のほかの予約と重なるため変更できません。"],
    ["outside_business_hours", 400, "営業時間を過ぎるため変更できません。"],
    ["store_closed", 400, "休業日にかかるため変更できません。"],
    ["preview_stale", 409, "メニューの内容が確認のあとで変わりました。もう一度確認してください。"],
  ])("%s: says why, keeps the choice and leaves 変更する out", async (reason, status, text) => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw refusal(status, reason);
    });
    const user = userEvent.setup();
    renderLive();
    await user.click(checkbox("旧メニュー"));
    await user.click(checkbox("カラー"));

    await toCommit(user);

    expect((await screen.findByRole("alert")).textContent).toBe(text);
    expect(screen.queryByRole("button", { name: "変更する" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "メニューを変更" })).toBeTruthy();
    expect(checkedNames()).toEqual(["カット (60分)", "カラー (90分)"]);
    expect((screen.getByRole("button", { name: "確認" }) as HTMLButtonElement).disabled).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    await settle();
    expect(sentPaths()).toEqual([PREVIEW_PATH, COMMIT_PATH]);
    expectNothingElseWasWritten();
  });

  it("version_conflict: reads the latest booking and sends nothing again by itself", async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw refusal(409, "version_conflict");
    });
    const user = userEvent.setup();
    const { invalidate } = renderLive();

    await toCommit(user);

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "変更する" })).toBeNull();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["reservations"] });
    await settle();
    expect(sentPaths()).toEqual([PREVIEW_PATH, COMMIT_PATH]);
    expectNothingElseWasWritten();
  });

  it("service_not_available: says so and reads the menu list again", async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) throw refusal(400, "service_not_available");
      throw new Error(`unexpected POST ${path}`);
    });
    const user = userEvent.setup();
    const { invalidate } = renderLive();

    await user.click(screen.getByRole("button", { name: "確認" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "選択されたメニューは現在ご利用いただけません。メニューを選び直してください",
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["settings"] });
    expect(screen.getByRole("dialog", { name: "メニューを変更" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "変更する" })).toBeNull();
    await settle();
    expect(sentPaths()).toEqual([PREVIEW_PATH]);
    expectNothingElseWasWritten();
  });

  it("no_change: says 変更がありません, closes and writes nothing", async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) throw refusal(409, "no_change");
      throw new Error(`unexpected POST ${path}`);
    });
    const user = userEvent.setup();
    renderLive();

    await user.click(screen.getByRole("button", { name: "確認" }));

    expect(await screen.findByText("変更がありません")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    await settle();
    expect(sentPaths()).toEqual([PREVIEW_PATH]);
    expectNothingElseWasWritten();
  });

  it("rate_limited: asks the staff to wait a little, and does not send again by itself", async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw refusal(429, "rate_limited");
    });
    const user = userEvent.setup();
    renderLive();

    await toCommit(user);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "操作が集中しています。少し時間をおいて再度お試しください",
    );
    expect(screen.queryByRole("button", { name: "変更する" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "メニューを変更" })).toBeTruthy();
    await settle();
    expect(sentPaths()).toEqual([PREVIEW_PATH, COMMIT_PATH]);
    expectNothingElseWasWritten();
  });
});

it("種類の中で使われていない項目を外し、確認と確定で同じ ID を送る", async () => {
  const original = settingsState.services;
  settingsState.services = original.map((service) => {
    if (service.id === "svc-old") return { ...service, name: "ネイル｜旧メニュー" };
    if (service.id === "svc-color") return { ...service, mensMenu: true };
    return service;
  });
  api.post.mockClear();
  api.post.mockImplementation(async (requestPath: string) => {
    if (requestPath === PREVIEW_PATH) return previewResponse;
    if (requestPath === COMMIT_PATH) return { ok: true, contractVersion: previewResponse.contractVersion };
    throw new Error(`Unexpected POST: ${requestPath}`);
  });
  try {
    const user = userEvent.setup();
    renderLive();
    const group = screen.getByRole("group", { name: "ネイル" });
    const old = within(group).getByRole("checkbox", { name: /ネイル｜旧メニュー \(30分\)/ });
    expect(old).toHaveProperty("checked", true);
    expect(within(group).getByText(INACTIVE_NOTICE)).toBeTruthy();
    const men = screen.getByRole("group", { name: "メンズ" });
    await user.click(old);
    expect(old).toHaveProperty("disabled", true);
    await user.click(old);
    expect(screen.queryByRole("checkbox", { name: /ネイル｜旧メニュー/, checked: true })).toBeNull();
    await user.click(within(men).getByRole("checkbox", { name: "メンズ｜カラー (90分)" }));
    await toCommit(user);
    expect(api.post).toHaveBeenNthCalledWith(1, PREVIEW_PATH, expect.objectContaining({ serviceIds: ["svc-cut", "svc-color"] }), { read: true });
    expect(api.post).toHaveBeenNthCalledWith(2, COMMIT_PATH, expect.objectContaining({ serviceIds: ["svc-cut", "svc-color"] }));
  } finally {
    settingsState.services = original;
  }
});
