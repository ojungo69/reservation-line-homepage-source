import { firstOfJstMonth, formatJstDate, getMonthGrid, toJstDate } from "@/lib/timeline";
import { weekHeading } from "./labels";

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** The month's 6 Monday-start weeks, 42 days (JST has no daylight saving, so a day is always 24h). */
export const monthGrid = (at: Date): Date[] => getMonthGrid(at, 1);

/** The month's first day as a key: names the period of a month screen. */
export const monthKeyOf = (at: Date): string => formatJstDate(firstOfJstMonth(at));

/** The 42 days' first and last day, as the counts API takes them. */
export function monthRange(at: Date) {
  const grid = monthGrid(at);
  return { from: formatJstDate(grid[0]), to: formatJstDate(grid[41]) };
}

/** 2026年11月 */
export const monthHeading = (at: Date): string => weekHeading([firstOfJstMonth(at)]);

/** The month before or after, on the same day of the month, or the last day of a shorter month. */
export function stepMonth(date: Date, direction: -1 | 1): Date {
  const jst = toJstDate(date);
  const year = jst.getUTCFullYear();
  const month = jst.getUTCMonth() + direction;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(jst.getUTCDate(), lastDay);
  return new Date(Date.UTC(year, month, day, jst.getUTCHours(), jst.getUTCMinutes(), jst.getUTCSeconds(), jst.getUTCMilliseconds()) - JST_OFFSET_MS);
}

type DayCounts = Readonly<{ count: number; byStatus: Readonly<Record<string, number>> }>;

/** What one day's box shows: bookings only, pending ones counted apart (and kept out while hidden). */
export type MonthCell = Readonly<{
  state: "loading" | "failed" | "ready";
  stale: boolean;
  visible: number;
  pending: number;
  hiddenPending: number;
}>;

export function monthCell(
  day: DayCounts | undefined,
  read: Readonly<{ loading: boolean; failed: boolean; stale: boolean }>,
  showPending: boolean,
): MonthCell {
  const none = { visible: 0, pending: 0, hiddenPending: 0 };
  if (!day && read.loading) return { state: "loading", stale: false, ...none };
  if (!day && read.failed) return { state: "failed", stale: false, ...none };
  const pending = day?.byStatus.pending_approval ?? 0;
  const count = day?.count ?? 0;
  return {
    state: "ready",
    stale: read.stale,
    visible: showPending ? count : count - pending,
    pending: showPending ? pending : 0,
    hiddenPending: showPending ? 0 : pending,
  };
}

/** The box's name: the day (and 選択中 when it is the selected one), then its state in words (a count of 0 says 予約なし, never an unread day). */
export function cellName(day: string, cell: MonthCell, selected = false): string {
  const dayName = selected ? `${day}、選択中` : day;
  if (cell.state === "loading") return `${dayName}、件数を読み込み中`;
  if (cell.state === "failed") return `${dayName}、件数を取得できませんでした`;
  const none = cell.hiddenPending > 0 ? "表示する予約なし" : "予約なし";
  const parts = [cell.visible > 0 ? `予約${cell.visible}件` : none];
  if (cell.pending > 0) parts.push(`承認待ち${cell.pending}件`);
  if (cell.hiddenPending > 0) parts.push(`非表示の承認待ち${cell.hiddenPending}件`);
  if (cell.stale) parts.push("最新ではありません");
  return `${dayName}、${parts.join("、")}`;
}
