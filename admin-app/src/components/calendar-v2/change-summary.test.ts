import { describe, expect, it } from "vitest";
import { effectLines, lineNoticeText, type NotificationPlan } from "./change-summary";

describe("lineNoticeText", () => {
  it.each<[NotificationPlan, string]>([
    [{ kind: "time_changed", reason: "start_changed" }, "開始日時の変更をお客様へLINEでお知らせします。"],
    [{ kind: "time_changed" }, "開始日時の変更をお客様へLINEでお知らせします。"],
    [{ kind: "none", reason: "start_unchanged" }, "開始日時は変わらないため、お客様へのLINE通知はありません。"],
    [{ kind: "none", reason: "no_line_identity" }, "この予約はLINEと紐付いていないため、お客様へのLINE通知はありません。必要に応じて、変更をお客様へお伝えください。"],
    [{ kind: "none", reason: "pending_approval" }, "承認待ちの予約のため、お客様へのLINE通知はありません。"],
    // A reason this screen does not know yet, or none at all, claims no cause.
    [{ kind: "none", reason: "quota_exceeded" }, "お客様へのLINE通知はありません。"],
    [{ kind: "none", reason: "constructor" }, "お客様へのLINE通知はありません。"],
    [{ kind: "none" }, "お客様へのLINE通知はありません。"],
  ])("%o", (plan, text) => {
    expect(lineNoticeText(plan)).toBe(text);
  });
});

describe("effectLines", () => {
  const waiting = ["お客様へのLINE通知は送信待ちです。", "Googleカレンダーへの反映待ちです。"];
  const failed = ["お客様へのLINE通知を送れませんでした。変更をお客様へお伝えください。", "Googleカレンダーへ反映できませんでした。"];
  it.each<[string, readonly string[]]>([
    ["queued", waiting],
    ["processing", waiting],
    ["retryable", waiting],
    // succeeded also ends a job that sent or wrote nothing, so it is not called sent or written.
    ["succeeded", ["お客様へのLINE通知の処理は終わりました。", "Googleカレンダーへの反映の処理は終わりました。"]],
    ["failed", failed],
    ["dead", failed],
    // A state the jobs do not have is not named.
    ["lost", []],
    ["constructor", []],
  ])("a job that is %s", (status, lines) => {
    expect(effectLines({ notification: { kind: "time_changed", reason: "start_changed", status }, calendar: { status } }, true)).toEqual(lines);
  });

  it("says nothing of a job whose state it was not given", () => {
    expect(effectLines({ notification: { kind: "time_changed", reason: "start_changed" }, calendar: {} }, true)).toEqual([]);
    expect(effectLines({}, true)).toEqual([]);
  });

  it("names Google only for a store with a Google calendar", () => {
    expect(effectLines({ calendar: { status: "queued" } }, false)).toEqual([]);
  });

  it("gives a notice that is not sent its reason, whatever the job says", () => {
    expect(effectLines({ notification: { kind: "none", reason: "start_unchanged", status: "dead" } }, false))
      .toEqual(["開始日時は変わらないため、お客様へのLINE通知はありません。"]);
  });
});
