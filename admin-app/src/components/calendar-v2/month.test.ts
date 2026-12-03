import { describe, expect, it } from "vitest";
import { formatJstDate } from "@/lib/timeline";
import { cellName, monthCell, monthGrid, monthHeading, monthKeyOf, monthRange, stepMonth } from "./month";

const jst = (day: string, time = "10:00") => new Date(`${day}T${time}:00+09:00`);
const keys = (cells: readonly Date[]) => cells.map(formatJstDate);

describe("月表示の格子（月曜始まり、日本時間、6 週 = 42 日）", () => {
  it.each([
    ["2026-11-20", "2026-10-26", "2026-12-06"], // the 1st is a Sunday: the grid starts the Monday before
    ["2026-12-15", "2026-11-30", "2027-01-10"], // across the year end
    ["2027-01-05", "2026-12-28", "2027-02-07"], // across the year start
    ["2026-02-10", "2026-01-26", "2026-03-08"],
    ["2027-03-31", "2027-03-01", "2027-04-11"], // the 1st is a Monday: the grid starts on it
  ])("%s を含む月は %s から %s まで", (day, first, last) => {
    const cells = monthGrid(jst(day));
    expect(cells).toHaveLength(42);
    expect(formatJstDate(cells[0])).toBe(first);
    expect(formatJstDate(cells[41])).toBe(last);
    // Consecutive days, with no gap or repeat.
    expect(new Set(keys(cells)).size).toBe(42);
    expect(keys(cells).every((key, index) => index === 0 || key > keys(cells)[index - 1])).toBe(true);
  });

  it("期間は先頭と末尾の日で、月の鍵は月の 1 日", () => {
    expect(monthRange(jst("2026-11-20"))).toEqual({ from: "2026-10-26", to: "2026-12-06" });
    expect(monthKeyOf(jst("2026-11-30", "23:59"))).toBe("2026-11-01");
    // 00:00 JST on the 1st is still the new month (the UTC date is the day before).
    expect(monthKeyOf(jst("2026-12-01", "00:00"))).toBe("2026-12-01");
  });

  it("見出しは年月", () => {
    expect(monthHeading(jst("2026-11-20"))).toBe("2026年11月");
    expect(monthHeading(jst("2027-01-31"))).toBe("2027年1月");
  });
});

describe("月の前後（同じ日、短い月は月末に収める）", () => {
  const step = (day: string, direction: -1 | 1, time = "10:00") => formatJstDate(stepMonth(jst(day, time), direction));

  it.each([
    ["2026-11-20", 1, "2026-12-20"],
    ["2026-11-20", -1, "2026-10-20"],
    ["2026-12-15", 1, "2027-01-15"],
    ["2027-01-15", -1, "2026-12-15"],
    ["2027-01-31", 1, "2027-02-28"],
    ["2028-01-31", 1, "2028-02-29"],
    ["2026-03-31", -1, "2026-02-28"],
    ["2026-05-31", -1, "2026-04-30"],
    ["2026-10-31", 1, "2026-11-30"],
  ] as const)("%s の %i は %s", (day, direction, expected) => {
    expect(step(day, direction)).toBe(expected);
  });

  it("日本時間の深夜や早朝でも日がずれない", () => {
    expect(step("2026-11-30", 1, "00:30")).toBe("2026-12-30");
    expect(step("2026-12-31", -1, "23:59")).toBe("2026-11-30");
    expect(stepMonth(jst("2027-01-31", "08:15"), 1).toISOString()).toBe(jst("2027-02-28", "08:15").toISOString());
  });
});

describe("日の枠の状態と名前", () => {
  const ready = { loading: false, failed: false, stale: false };
  const label = "11月20日（金）";

  it("予約の件数と承認待ちの件数を名前に入れ、0 件は「予約なし」と言う", () => {
    expect(cellName(label, monthCell({ count: 3, byStatus: { confirmed: 2, pending_approval: 1 } }, ready, true))).toBe("11月20日（金）、予約3件、承認待ち1件");
    expect(cellName(label, monthCell({ count: 2, byStatus: { confirmed: 2 } }, ready, true))).toBe("11月20日（金）、予約2件");
    expect(cellName(label, monthCell({ count: 0, byStatus: {} }, ready, true))).toBe("11月20日（金）、予約なし");
  });

  it("承認待ちを表示しない設定では件数から除き、隠した件数を言う。表示する予約が 0 件でも「予約なし」とは言わない", () => {
    expect(cellName(label, monthCell({ count: 3, byStatus: { confirmed: 2, pending_approval: 1 } }, ready, false))).toBe("11月20日（金）、予約2件、非表示の承認待ち1件");
    expect(cellName(label, monthCell({ count: 1, byStatus: { pending_approval: 1 } }, ready, false))).toBe("11月20日（金）、表示する予約なし、非表示の承認待ち1件");
  });

  it("選択中の日だけ、名前に「選択中」を入れる", () => {
    const cell = monthCell({ count: 1, byStatus: { confirmed: 1 } }, ready, true);
    expect(cellName(label, cell, true)).toBe("11月20日（金）、選択中、予約1件");
    expect(cellName(label, cell, false)).toBe("11月20日（金）、予約1件");
  });

  it("読み込み中は 0 件と言わず、失敗は取得できなかったと言い、前の件数が残るときは最新でないと添える", () => {
    expect(cellName(label, monthCell(undefined, { loading: true, failed: false, stale: false }, true))).toBe("11月20日（金）、件数を読み込み中");
    expect(cellName(label, monthCell(undefined, { loading: false, failed: true, stale: false }, true))).toBe("11月20日（金）、件数を取得できませんでした");
    expect(cellName(label, monthCell({ count: 1, byStatus: { confirmed: 1 } }, { loading: false, failed: true, stale: true }, true))).toBe("11月20日（金）、予約1件、最新ではありません");
  });
});
