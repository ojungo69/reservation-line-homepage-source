import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { ServicePicker, type ServiceChoice } from "./service-picker";

// 切り出し元は reservation-create-panel.tsx の ServiceSelectionFieldset。
// 既定の DOM が作成の画面と変わらないことを固定する（reservation-create-panel.test.tsx は無変更で緑のまま）。
const services: ServiceChoice[] = [
  { id: "svc-cut", name: "カット", durationMinutes: 60 },
  { id: "svc-color", name: "カラー", durationMinutes: 90 },
  // 1 件だけなら 235 分に収まり、カット（60 分）と合わせると超える長さ。
  { id: "svc-long", name: "長時間コース", durationMinutes: 200 },
];

const baseProps = {
  storeId: "store-1",
  services,
  selectedIds: [] as string[],
  totalMinutes: 0,
  overLimit: false,
  unavailableNotice: null as string | null,
  onToggle: () => {},
};

function describedBy(el: Element): string[] {
  return (el.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
}

describe("ServicePicker 既定の DOM（作成の画面と同じ）", () => {
  it("凡例と、メニューごとのチェックボックス（名前は「名前 (N分)」）が出る", () => {
    render(<ServicePicker {...baseProps} />);

    const fieldset = screen.getByRole("group", { name: "メニュー（複数選択可）" });
    expect(fieldset.tagName).toBe("FIELDSET");
    expect(fieldset.querySelector("legend")?.textContent).toBe("メニュー（複数選択可）");
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.getByRole("checkbox", { name: "カット (60分)" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "カラー (90分)" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "長時間コース (200分)" })).toBeTruthy();
  });

  it("何も選んでいなければ、説明の要素も aria-describedby も無い", () => {
    render(<ServicePicker {...baseProps} />);

    const fieldset = screen.getByRole("group", { name: "メニュー（複数選択可）" });
    expect(fieldset.hasAttribute("aria-describedby")).toBe(false);
    expect(document.getElementById("rcp-service-summary")).toBeNull();
    expect(document.getElementById("rcp-service-over-limit")).toBeNull();
    expect(document.getElementById("rcp-service-unavailable")).toBeNull();
  });

  it("選択中は rcp-service-summary に件数と合計が出て、凡例の説明に結び付く", () => {
    render(
      <ServicePicker {...baseProps} selectedIds={["svc-cut", "svc-color"]} totalMinutes={150} />,
    );

    const summary = document.getElementById("rcp-service-summary");
    expect(summary?.textContent).toBe("選択中 2件・施術 合計150分");
    const fieldset = screen.getByRole("group", { name: "メニュー（複数選択可）" });
    expect(describedBy(fieldset)).toContain("rcp-service-summary");
    expect(screen.getByRole("checkbox", { name: "カット (60分)" })).toHaveProperty("checked", true);
    expect(screen.getByRole("checkbox", { name: "カラー (90分)" })).toHaveProperty("checked", true);
    expect(screen.getByRole("checkbox", { name: "長時間コース (200分)" })).toHaveProperty("checked", false);
  });

  it("上限に足りなくなる未選択のメニューは無効になり、rcp-service-limit-hint の文が出る", () => {
    render(<ServicePicker {...baseProps} selectedIds={["svc-cut"]} totalMinutes={60} />);

    // 60 + 200 = 260 分は 235 分を超える。
    expect(screen.getByRole("checkbox", { name: "長時間コース (200分)" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("checkbox", { name: "カラー (90分)" })).toHaveProperty("disabled", false);
    const hint = document.getElementById("rcp-service-limit-hint");
    expect(hint?.textContent).toBe("メニューは最大12件・施術時間の合計235分まで選択できます");
    const fieldset = screen.getByRole("group", { name: "メニュー（複数選択可）" });
    expect(describedBy(fieldset)).toEqual(["rcp-service-summary", "rcp-service-limit-hint"]);
  });

  it("上限超過のときは rcp-service-over-limit の警告（role=alert）が出て、上限の案内は出ない", () => {
    render(
      <ServicePicker
        {...baseProps}
        selectedIds={["svc-cut", "svc-long"]}
        totalMinutes={260}
        overLimit
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.id).toBe("rcp-service-over-limit");
    expect(alert.textContent).toBe(
      "メニューは最大12件・施術時間の合計235分以内になるように選択を減らしてください",
    );
    expect(document.getElementById("rcp-service-limit-hint")).toBeNull();
    const fieldset = screen.getByRole("group", { name: "メニュー（複数選択可）" });
    expect(describedBy(fieldset)).toEqual(["rcp-service-summary", "rcp-service-over-limit"]);
  });

  it("unavailableNotice は rcp-service-unavailable（role=status）に出る", () => {
    render(<ServicePicker {...baseProps} unavailableNotice="選べないメニューを外しました" />);

    const status = screen.getByRole("status");
    expect(status.id).toBe("rcp-service-unavailable");
    expect(status.textContent).toBe("選べないメニューを外しました");
    const fieldset = screen.getByRole("group", { name: "メニュー（複数選択可）" });
    expect(describedBy(fieldset)).toEqual(["rcp-service-unavailable"]);
  });

  it("チェックボックスを押すと onToggle にメニューの ID が渡る", () => {
    const onToggle = vi.fn();
    render(<ServicePicker {...baseProps} onToggle={onToggle} />);

    fireEvent.click(screen.getByRole("checkbox", { name: "カラー (90分)" }));

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("svc-color");
  });

  it("一覧が空のとき、店舗が決まっていれば「選択できるメニューがありません」", () => {
    render(<ServicePicker {...baseProps} services={[]} />);

    expect(screen.getByText("選択できるメニューがありません")).toBeTruthy();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("一覧が空で店舗が無ければ「店舗を選択してください」", () => {
    render(<ServicePicker {...baseProps} storeId="" services={[]} />);

    expect(screen.getByText("店舗を選択してください")).toBeTruthy();
  });
});

describe("ServicePicker の idPrefix", () => {
  it("idPrefix を変えると、説明の要素の ID と aria-describedby が変わり、既定の ID は残らない", () => {
    render(
      <ServicePicker
        {...baseProps}
        idPrefix="menu-change"
        selectedIds={["svc-cut"]}
        totalMinutes={60}
        unavailableNotice="選べないメニューを外しました"
      />,
    );

    expect(document.getElementById("menu-change-summary")?.textContent).toBe(
      "選択中 1件・施術 合計60分",
    );
    expect(document.getElementById("menu-change-limit-hint")).not.toBeNull();
    expect(document.getElementById("menu-change-unavailable")?.textContent).toBe(
      "選べないメニューを外しました",
    );
    const fieldset = screen.getByRole("group", { name: "メニュー（複数選択可）" });
    expect(describedBy(fieldset)).toEqual([
      "menu-change-summary",
      "menu-change-limit-hint",
      "menu-change-unavailable",
    ]);
    expect(document.querySelector('[id^="rcp-service"]')).toBeNull();
  });

  it("上限超過の警告の ID も idPrefix に従う", () => {
    render(
      <ServicePicker
        {...baseProps}
        idPrefix="menu-change"
        selectedIds={["svc-cut", "svc-long"]}
        totalMinutes={260}
        overLimit
      />,
    );

    expect(screen.getByRole("alert").id).toBe("menu-change-over-limit");
    expect(document.querySelector('[id^="rcp-service"]')).toBeNull();
  });
});

describe("ServicePicker 今付いている無効のメニュー", () => {
  const withInactive: ServiceChoice[] = [
    { id: "svc-old", name: "旧メニュー", durationMinutes: 45, inactive: true },
    ...services,
  ];
  const NOTICE = "使われていないメニューです。外すと選び直せません";

  it("印の付いたメニューにだけ注意の文が出て、同じ行（label）の中にある", () => {
    render(
      <ServicePicker {...baseProps} services={withInactive} selectedIds={["svc-old"]} totalMinutes={45} />,
    );

    const notices = screen.getAllByText(NOTICE);
    expect(notices).toHaveLength(1);
    const oldBox = screen.getByRole("checkbox", { name: /旧メニュー/ });
    expect(notices[0].closest("label")).toBe(oldBox.closest("label"));
    expect(oldBox).toHaveProperty("checked", true);
  });

  it("印の無いメニューには注意の文が出ない", () => {
    render(<ServicePicker {...baseProps} services={services} selectedIds={["svc-cut"]} totalMinutes={60} />);

    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it("外せる（チェックを外す操作は onToggle に渡る）", () => {
    const onToggle = vi.fn();
    render(
      <ServicePicker
        {...baseProps}
        services={withInactive}
        selectedIds={["svc-old"]}
        totalMinutes={45}
        onToggle={onToggle}
      />,
    );

    fireEvent.click(screen.getByRole("checkbox", { name: /旧メニュー/ }));

    expect(onToggle).toHaveBeenCalledWith("svc-old");
  });
});
