import { formatTime } from "@/lib/timeline";
import { cn } from "@/lib/utils";
import { spanLabel } from "./labels";

/** A booking's time as a preview returns it (describeRescheduleWindow in src/admin/reservation-reschedule.ts). */
export type ChangeWindow = Readonly<{ startAt: string; treatmentEndAt: string; endAt: string; treatmentMinutes: number }>;
export type NotificationPlan = Readonly<{ kind: "none" | "time_changed"; reason?: string }>;
export type ChangeSummaryProps = Readonly<{
  storeName: string;
  resourceName: string;
  before: ChangeWindow;
  after: ChangeWindow;
  notification: NotificationPlan;
  status: string;
  // The save found the last preview out of date, so this one was made again (contract §5).
  stale?: boolean;
  // 変更を戻す (contract §8): before is now and after is put back. notified: the change put back queued a LINE notice.
  undo?: Readonly<{ notified: boolean }>;
}>;
/** What a saved change set off, as its commit read the jobs (RescheduleEffects in src/admin/reservation-reschedule.ts). */
export type ChangeEffects = Readonly<{
  notification?: NotificationPlan & Readonly<{ status?: string }>;
  calendar?: Readonly<{ status?: string }>;
}>;

/** The LINE line of a confirmation, from the preview's plan and its reason (planRescheduleNotification). */
export function lineNoticeText({ kind, reason }: NotificationPlan): string {
  if (kind === "time_changed") return "開始日時の変更をお客様へLINEでお知らせします。";
  switch (reason) {
    case "start_unchanged":
      return "開始日時は変わらないため、お客様へのLINE通知はありません。";
    case "no_line_identity":
      return "この予約はLINEと紐付いていないため、お客様へのLINE通知はありません。必要に応じて、変更をお客様へお伝えください。";
    case "pending_approval":
      return "承認待ちの予約のため、お客様へのLINE通知はありません。";
    default:
      return "お客様へのLINE通知はありません。";
  }
}

// The states of notification_jobs and calendar_sync_jobs (migrations/0001_initial.sql).
const WAITING_JOB = new Set(["queued", "processing", "retryable"]);
const FAILED_JOB = new Set(["failed", "dead"]);

function jobText(status: string | undefined, [waiting, done, failed]: readonly [string, string, string]) {
  if (status === undefined) return;
  if (WAITING_JOB.has(status)) return waiting;
  if (status === "succeeded") return done;
  if (FAILED_JOB.has(status)) return failed;
}

/**
 * The lines under a saved change (contract §7): its LINE notice and its Google sync, as the
 * commit read their jobs. A state this screen cannot name gets no line, and no line promises a
 * later state; later failures are the sync-attention notice's. A finished job is not called sent
 * or written: succeeded also ends a job that was suppressed off production or overtaken by the
 * booking's state (markJobSuperseded in src/line/notifications.ts, markCalendarSyncJobSuperseded
 * in src/google/calendar-sync.ts), and the commit reads only the status. Google is named only for
 * a store with a Google calendar: the sync never picks up another store's job.
 */
export function effectLines({ notification, calendar }: ChangeEffects, googleCalendar: boolean): string[] {
  return [
    notification?.kind === "none"
      ? lineNoticeText(notification)
      : jobText(notification?.status, [
        "お客様へのLINE通知は送信待ちです。",
        "お客様へのLINE通知の処理は終わりました。",
        "お客様へのLINE通知を送れませんでした。変更をお客様へお伝えください。",
      ]),
    googleCalendar
      ? jobText(calendar?.status, [
        "Googleカレンダーへの反映待ちです。",
        "Googleカレンダーへの反映の処理は終わりました。",
        "Googleカレンダーへ反映できませんでした。",
      ])
      : undefined,
  ].filter((line) => line !== undefined);
}

// Contract §2 names the cleaning apart from the slot's end: the time between the treatment's end and it.
function cleaningMinutes({ treatmentEndAt, endAt }: ChangeWindow) {
  return Math.round((Date.parse(endAt) - Date.parse(treatmentEndAt)) / 60_000);
}

/**
 * What a change will save, all from its preview (INT-09-03): the fixed store and
 * resource, the time before and after with its cleaning, and the LINE plan. Spans
 * only, as it is a dialog's description, which is a <p>.
 */
export function ChangeSummary({ storeName, resourceName, before, after, notification, status, stale, undo }: ChangeSummaryProps) {
  const rows = [[undo ? "今" : "変更前", before], [undo ? "戻した後" : "変更後", after]] as const;
  return (
    <>
      {stale && (
        <span className="mb-2 block font-medium text-foreground">
          {`保存の前に予約の条件が変わりました。新しい内容を確かめてから、${undo ? "もう一度「変更を戻す」を押してください。" : "もう一度保存してください。"}`}
        </span>
      )}
      <span className="block">{storeName}・{resourceName}</span>
      {rows.map(([label, time], index) => (
        <span key={label} className={cn("mt-2 block", index === 1 && "font-medium text-foreground")}>
          {label} {spanLabel(time.startAt, time.treatmentEndAt)}（施術 {time.treatmentMinutes}分・清掃 {cleaningMinutes(time)}分、枠の解放 {formatTime(time.endAt)}）
        </span>
      ))}
      {status === "pending_approval" && <span className="mt-2 block">この変更では承認されず、承認待ちのままです。</span>}
      <span className="mt-2 block">
        {undo && notification.kind === "time_changed" ? "戻した開始日時をお客様へLINEで改めてお知らせします。" : lineNoticeText(notification)}
      </span>
      {/* Contract §7: a notice already queued is neither taken back nor said to be sent. */}
      {undo?.notified && <span className="mt-2 block">先ほどの変更のお知らせは取り消されません。</span>}
    </>
  );
}
