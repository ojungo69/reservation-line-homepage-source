import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";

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

const groupedServices = [
  { id: "hair", name: "脱毛｜A", durationMinutes: 60 },
  { id: "face", name: "フェイシャル｜A", durationMinutes: 60 },
  { id: "plain", name: "X", durationMinutes: 60 },
  { id: "other", name: "その他｜X", durationMinutes: 60 },
  { id: "men", name: "A", mensMenu: true, durationMinutes: 60 },
  { id: "hair-empty", name: "脱毛｜", durationMinutes: 60 },
  { id: "men-prefixed", name: "脱毛｜Z", mensMenu: true, durationMinutes: 60 },
];

const menuFieldset = () => screen.getByRole("group", { name: "メニュー（複数選択可）" });
const menuFrame = () => menuFieldset().querySelector(".overflow-y-auto") as HTMLElement;
const visibleNames = (group: HTMLElement) =>
  within(group).getAllByRole("checkbox").map((box) => {
    const name = box.parentElement?.querySelector(":scope > span")?.cloneNode(true) as HTMLElement;
    name.querySelector(".sr-only")?.remove();
    return name.textContent;
  });

describe("ServicePicker のグループ表示", () => {
  it.each([undefined, false, true])("1 種類の項目は平らなまま全名を表示する (grouped=%s)", (grouped) => {
    render(<ServicePicker {...baseProps} grouped={grouped} services={[groupedServices[0], groupedServices[5]]} />);
    expect(within(menuFrame()).queryAllByRole("group")).toHaveLength(0);
    expect(menuFrame().querySelector(".sr-only")).toBeNull();
    expect(Array.from(menuFrame().children, (item) => item.tagName)).toEqual(["LABEL", "LABEL"]);
    expect(visibleNames(menuFrame())).toEqual(["脱毛｜A (60分)", "脱毛｜ (60分)"]);
    expect(screen.getByRole("checkbox", { name: "脱毛｜A (60分)" })).toBeTruthy();
  });

  it("grouped を省略すると異なる種類と印が混在しても平らな DOM のまま", () => {
    render(<ServicePicker {...baseProps} services={groupedServices} />);
    expect(within(menuFrame()).queryAllByRole("group")).toHaveLength(0);
    expect(menuFrame().querySelector("p, .sr-only")).toBeNull();
    expect(visibleNames(menuFrame())).toEqual([
      "脱毛｜A (60分)", "フェイシャル｜A (60分)", "X (60分)", "その他｜X (60分)",
      "A (60分)", "脱毛｜ (60分)", "脱毛｜Z (60分)",
    ]);
  });

  it("脱毛・フェイシャル・その他の 3 種類に見出しを出す", () => {
    render(<ServicePicker {...baseProps} grouped services={groupedServices.slice(0, 4)} />);
    const frame = within(menuFrame());
    expect(frame.getAllByRole("group")).toEqual([
      frame.getByRole("group", { name: "脱毛" }),
      frame.getByRole("group", { name: "フェイシャル" }),
      frame.getByRole("group", { name: "その他" }),
    ]);
  });

  it("登場順の見出しとグループの中の順を保ち、同じ本体の名前を区別する", () => {
    const onToggle = vi.fn();
    const props = { ...baseProps, grouped: true, services: groupedServices, idPrefix: "test-picker", onToggle };
    const { rerender } = render(<ServicePicker {...props} />);
    const assertGroups = () => {
      const groups = within(menuFrame()).getAllByRole("group");
      expect(groups).toHaveLength(4);
      expect(groups.map(visibleNames)).toEqual([
        ["A (60分)", "脱毛｜ (60分)"],
        ["A (60分)"],
        ["X (60分)", "その他｜X (60分)"],
        ["A (60分)", "Z (60分)"],
      ]);
      const names = ["脱毛", "フェイシャル", "その他", "メンズ"];
      groups.forEach((group, index) => {
        const id = `test-picker-group-${index}`;
        const heading = document.getElementById(id);
        expect(within(menuFrame()).getByRole("group", { name: names[index] })).toBe(group);
        expect(group.getAttribute("aria-labelledby")).toBe(id);
        expect(group.firstElementChild).toBe(heading);
        expect(heading?.tagName).toBe("P");
        expect(heading?.className.split(" ")).toEqual(expect.arrayContaining(["text-muted-foreground", "text-xs"]));
      });
      expect(within(menuFrame()).queryAllByRole("heading")).toHaveLength(0);
      expect(groups[2].querySelector(".sr-only")).toBeNull();
      for (const name of ["脱毛｜A", "フェイシャル｜A", "メンズ｜A", "メンズ｜Z", "X", "その他｜X"]) {
        expect(screen.getByRole("checkbox", { name: `${name} (60分)` })).toBeTruthy();
      }
    };
    assertGroups();
    fireEvent.click(screen.getByRole("checkbox", { name: "メンズ｜A (60分)" }));
    expect(onToggle).toHaveBeenCalledWith("men");
    rerender(<ServicePicker {...props} selectedIds={["men"]} totalMinutes={60} />);
    assertGroups();
    expect(screen.getByRole("checkbox", { name: "メンズ｜A (60分)" })).toHaveProperty("checked", true);
  });

  it("同じグループの名前が衝突するときは両方の全名を表示する", () => {
    render(<ServicePicker {...baseProps} grouped services={[
      ...groupedServices,
      { id: "men-a", name: "メンズ｜A", durationMinutes: 60 },
      { id: "hair-a", name: "脱毛 ｜A", durationMinutes: 60 },
    ]} />);
    const men = screen.getByRole("group", { name: "メンズ" });
    const hair = screen.getByRole("group", { name: "脱毛" });
    expect(visibleNames(men)).toEqual(["A (60分)", "Z (60分)", "メンズ｜A (60分)"]);
    expect(visibleNames(hair)).toEqual(["脱毛｜A (60分)", "脱毛｜ (60分)", "脱毛 ｜A (60分)"]);
    for (const name of ["A", "メンズ｜A", "脱毛｜A", "脱毛 ｜A"]) {
      const box = screen.getByRole("checkbox", { name: `${name} (60分)` });
      expect(box.closest("label")?.querySelector(".sr-only")).toBeNull();
    }
    expect(within(men).getByRole("checkbox", { name: "メンズ｜Z (60分)" })).toBeTruthy();
  });

  // The screen and the accessible name collapse inner spaces, so names that differ only there collide too.
  it("前置きを除いた名前が中の空白だけ違うときも、衝突として両方の全名を表示する", () => {
    render(<ServicePicker {...baseProps} grouped services={[
      { id: "face", name: "フェイシャル｜X", durationMinutes: 30 },
      { id: "spaced-1", name: "脱毛｜部分 B", durationMinutes: 60 },
      { id: "spaced-2", name: "脱毛｜部分  B", durationMinutes: 60 },
    ]} />);
    const hair = screen.getByRole("group", { name: "脱毛" });
    expect(within(hair).getAllByRole("checkbox").map((box) => box.closest("label")?.querySelector(".sr-only"))).toEqual([null, null]);
    expect(visibleNames(hair)).toEqual(["脱毛｜部分 B (60分)", "脱毛｜部分  B (60分)"]);
    expect(within(hair).getAllByRole("checkbox", { name: "脱毛｜部分 B (60分)" })).toHaveLength(2);
  });

  // A full name brought back by a collision can equal another item's shortened name: then the group shows only full names.
  it("全名に戻した名前が、ほかの項目の前置きを除いた名前と同じになるときは、そのグループを全名で表示する", () => {
    render(<ServicePicker {...baseProps} grouped services={[
      { id: "face", name: "フェイシャル｜X", durationMinutes: 30 },
      { id: "a-1", name: "脱毛｜A", durationMinutes: 60 },
      { id: "a-2", name: "脱毛 ｜A", durationMinutes: 60 },
      { id: "nested", name: "脱毛｜脱毛｜A", durationMinutes: 60 },
    ]} />);
    const hair = screen.getByRole("group", { name: "脱毛" });
    expect(visibleNames(hair)).toEqual(["脱毛｜A (60分)", "脱毛 ｜A (60分)", "脱毛｜脱毛｜A (60分)"]);
    expect(hair.querySelector(".sr-only")).toBeNull();
    expect(visibleNames(screen.getByRole("group", { name: "フェイシャル" }))).toEqual(["X (30分)"]);
  });

  // Full names for the whole group still keep the group in the read name of a menu whose full name lacks it.
  it("グループを全名で出すときも、名前に種類の無い男性メニューは、読み上げの名前に「メンズ｜」を残す", () => {
    render(<ServicePicker {...baseProps} grouped services={[
      { id: "men-z", name: "Z", mensMenu: true, durationMinutes: 60 },
      { id: "men-a-1", name: "メンズ｜A", durationMinutes: 60 },
      { id: "men-a-2", name: "メンズ ｜A", durationMinutes: 60 },
      { id: "men-nested", name: "メンズ｜メンズ｜A", durationMinutes: 60 },
      { id: "plain-z", name: "Z", durationMinutes: 60 },
    ]} />);
    const men = screen.getByRole("group", { name: "メンズ" });
    expect(visibleNames(men)).toEqual(["Z (60分)", "メンズ｜A (60分)", "メンズ ｜A (60分)", "メンズ｜メンズ｜A (60分)"]);
    expect(within(men).getByRole("checkbox", { name: "メンズ｜Z (60分)" })).toBeTruthy();
    expect(within(screen.getByRole("group", { name: "その他" })).getByRole("checkbox", { name: "Z (60分)" })).toBeTruthy();
  });

  // The group in the read name must not make it equal another item's read name: today the two are told apart.
  it("グループを全名で出すとき、グループ名を足した読み上げの名前がほかの項目と同じになるなら、どちらも全名だけで読む", () => {
    render(<ServicePicker {...baseProps} grouped services={[
      { id: "men-hair-z", name: "脱毛｜Z", mensMenu: true, durationMinutes: 60 },
      { id: "men-named-hair-z", name: "メンズ｜脱毛｜Z", durationMinutes: 60 },
      { id: "men-a-1", name: "メンズ｜A", durationMinutes: 60 },
      { id: "men-a-2", name: "メンズ ｜A", durationMinutes: 60 },
      { id: "men-nested", name: "メンズ｜メンズ｜A", durationMinutes: 60 },
      { id: "men-y", name: "Y", mensMenu: true, durationMinutes: 60 },
      { id: "plain-x", name: "X", durationMinutes: 60 },
    ]} />);
    const men = screen.getByRole("group", { name: "メンズ" });
    expect(visibleNames(men)).toEqual(["脱毛｜Z (60分)", "メンズ｜脱毛｜Z (60分)", "メンズ｜A (60分)", "メンズ ｜A (60分)", "メンズ｜メンズ｜A (60分)", "Y (60分)"]);
    expect(within(men).getAllByRole("checkbox", { name: "メンズ｜脱毛｜Z (60分)" })).toHaveLength(1);
    expect(within(men).getByRole("checkbox", { name: "脱毛｜Z (60分)" })).toBeTruthy();
    expect(within(men).getByRole("checkbox", { name: "メンズ｜Y (60分)" })).toBeTruthy();
  });

  it.each([
    [true, ["min-w-0", "wrap-anywhere"]],
    [undefined, []],
  ])("grouped=%s のとき、名前の要素のクラスは %j（長い英数字の名前も枠の中で折り返す。grouped が無ければ今と同じ）", (grouped, classes) => {
    render(<ServicePicker {...baseProps} grouped={grouped} services={[
      { id: "face", name: "フェイシャル｜X", durationMinutes: 30 },
      { id: "long", name: `脱毛｜${"A".repeat(100)}`, durationMinutes: 60 },
    ]} />);
    for (const box of within(menuFrame()).getAllByRole("checkbox")) {
      const name = box.parentElement?.querySelector(":scope > span") as HTMLElement;
      expect(name.className.split(" ").filter(Boolean)).toEqual(classes);
    }
  });

  it("使われていない項目だけの種類も登場順に出し、注意つきで外せる", () => {
    const onToggle = vi.fn();
    render(<ServicePicker {...baseProps} grouped services={[
      { id: "old", name: "ネイル｜A", durationMinutes: 30, inactive: true },
      groupedServices[0],
    ]} selectedIds={["old"]} totalMinutes={30} onToggle={onToggle} />);
    const groups = within(menuFrame()).getAllByRole("group");
    expect(groups[0]).toBe(screen.getByRole("group", { name: "ネイル" }));
    expect(groups[1]).toBe(screen.getByRole("group", { name: "脱毛" }));
    const group = screen.getByRole("group", { name: "ネイル" });
    const box = within(group).getByRole("checkbox", { name: /ネイル｜A \(30分\)/ });
    const notice = within(group).getByText("使われていないメニューです。外すと選び直せません");
    expect(box.closest("label")?.contains(notice)).toBe(true);
    expect(box).toHaveProperty("checked", true);
    fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledWith("old");
  });

  it.each([
    ["", "店舗を選択してください"],
    ["store-1", "選択できるメニューがありません"],
  ])("空の一覧でも利用不可の案内を説明に結び付ける (%s)", (storeId, message) => {
    render(<ServicePicker {...baseProps} grouped storeId={storeId} services={[]} unavailableNotice="選べないメニューを外しました" />);
    expect(screen.getByText(message)).toBeTruthy();
    expect(within(menuFieldset()).queryAllByRole("group")).toHaveLength(0);
    expect(describedBy(menuFieldset())).toEqual(["rcp-service-unavailable"]);
    expect(screen.getByRole("status")).toHaveProperty("id", "rcp-service-unavailable");
  });
});

describe("ServicePicker の枠と案内", () => {
  it.each([
    [undefined, "max-h-48", "max-h-[60dvh]"],
    [true, "max-h-[60dvh]", "max-h-48"],
  ])("高さを切り替えても案内は枠のすぐ下にある (grouped=%s)", (grouped, height, otherHeight) => {
    const props = { ...baseProps, grouped, idPrefix: "frame-test", unavailableNotice: "選べないメニューを外しました" };
    const { rerender } = render(<ServicePicker {...props} selectedIds={["svc-cut"]} totalMinutes={60} />);
    function expectNotices(ids: string[]) {
      expect(describedBy(menuFieldset())).toEqual(ids);
      let previous = menuFrame().nextElementSibling;
      for (const id of ids) {
        expect(previous).toBe(document.getElementById(id));
        expect(previous).toHaveProperty("tagName", "P");
        previous = previous?.nextElementSibling ?? null;
      }
    }
    expectNotices(["frame-test-summary", "frame-test-limit-hint", "frame-test-unavailable"]);
    expect(screen.getByRole("status")).toHaveProperty("id", "frame-test-unavailable");
    rerender(<ServicePicker {...props} selectedIds={["svc-cut", "svc-long"]} totalMinutes={260} overLimit />);
    expectNotices(["frame-test-summary", "frame-test-over-limit", "frame-test-unavailable"]);
    expect(screen.getByRole("alert")).toHaveProperty("id", "frame-test-over-limit");
    expect([...menuFrame().classList]).toEqual(expect.arrayContaining([height, "overflow-y-auto"]));
    expect([...menuFrame().classList]).not.toContain(otherHeight);
  });
});
