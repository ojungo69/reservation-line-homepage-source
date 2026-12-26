import { ChartConflictNotice } from "@/components/customers/chart-conflict-notice";
import { effectLines } from "@/components/calendar-v2/change-summary";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { Popover, PopoverAnchor, PopoverClose, PopoverContent } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useReservationDetail, useReservationAction, useUpdateTreatmentNotes, useReservationCancellationFee } from "@/hooks/use-reservations";
import { canChangeReservationTime, undoUnavailableReason, type CalendarReschedule } from "@/hooks/use-calendar-reschedule";
import { canChangeReservationMenu, type ReservationMenuChange } from "@/hooks/use-reservation-menu-change";
import { ignoreHeldEnter } from "@/hooks/use-confirmed-submit";
import { ReservationRescheduleDialog } from "./reservation-reschedule-dialog";
import { ReservationDurationDialog } from "./reservation-duration-dialog";
import { ReservationMenuDialog } from "./reservation-menu-dialog";
import { statusLabel, statusColor, formatTime, formatDateDisplay, formatFullJstDate, isRebookableStatus, treatmentEndAt } from "@/lib/timeline";
import { lineFriendStatusLabel } from "@/lib/line-friend-label";
import { useAuth } from "@/hooks/use-auth";
import { useSettings, useSettingsSelect } from "@/hooks/use-settings";
import { resolveStoreResources } from "@/lib/store-resources";
import { displayServiceName } from "@/lib/service-pricing";
import { reservationOriginLabel, reservationSourceLabel } from "@/lib/reservation-origin";
import type { ReservationAction, ReservationDetail } from "@/types/api";
import { DetailRow as Row } from "@/components/ui/detail-row";
import { FormHint } from "@/components/ui/form-hint";
import { PendingConfirmDialog } from "@/components/ui/pending-confirm-dialog";
import { ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";
import { V2_CAUTION, V2_CAUTION_BADGE, V2_INPUT, V2_NEUTRAL_BADGE, V2_PRIMARY, V2_TEXT, v2StatusBadge, type ReservationLook } from "./reservation-look";

type DetailLayout = "side" | "bottom" | "popover";
type DetailAnchor = ComponentProps<typeof PopoverAnchor>["virtualRef"];

// INT-12-11: the Escape that ends an IME conversion is the memo's, not the new
// calendar's close. isComposing is false when the conversion ended just before
// that keydown, where keyCode is still 229 (MDN, Element: keydown event).
const keepConversionEscape = (event: KeyboardEvent) => {
  if (event.isComposing || event.keyCode === 229) event.preventDefault();
};

type ReservationDetailPanelProps = {
  reservationId: string | null;
  onClose: () => void;
  onDraftChange?: (hasDraft: boolean) => void;
  onOpenChart?: (customerId: string, reservationId: string) => void;
  onRebook?: (info: { customerId?: string | null; customerName: string; customerKana?: string | null; phone?: string | null; serviceIds: string[]; resourceId?: string; storeId?: string }) => void;
  // The new calendar's containers (spec 008 T005); everything else keeps the right sheet.
  layout?: DetailLayout;
  // What the popover opens beside: the pressed booking or button.
  anchor?: DetailAnchor;
  calendarReschedule?: { scope: string; disabled: boolean; change: CalendarReschedule };
  // The screen's menu change (spec 011): its state outlives this detail. Absent: no 「メニューを変更」.
  menuChange?: { disabled: boolean; change: ReservationMenuChange };
  // Only the new calendar passes it: its colours, type and shapes (spec 008 T015a).
  look?: ReservationLook;
};

/**
 * The new calendar's result of a change, in the detail or over the grid. live: the page's copy,
 * outside every modal (ScheduleV2Page), the only one read out; 確認する is the detail's, which a
 * result not known yet always opens.
 */
export function CalendarRescheduleFeedback({
  change,
  disabled,
  live = false,
}: Readonly<{ change: CalendarReschedule; disabled: boolean; live?: boolean }>) {
  const { notice, unknown } = change;
  const saved = notice?.saved;
  const { data: googleCalendar = false } = useSettingsSelect((data) =>
    data.ok && data.settings.stores.some((store) => store.id === saved?.storeId && !!store.googleCalendarId));
  const result = (notice && !notice.error) || unknown ? (
    <>
      {notice && !notice.error && (
        <>
          <p className="font-medium">{notice.text}</p>
          {saved?.changedSince && <p>保存した後に、この予約は別の操作で変更されています。表示しているのは最新の予約です。</p>}
          {saved && effectLines(saved, googleCalendar).map((line) => <p key={line}>{line}</p>)}
        </>
      )}
      {unknown && <p>保存できたか確認できていません</p>}
    </>
  ) : null;
  return (
    <>
      {disabled && <output className="block text-sm">現在、予約の日時を変更できません。</output>}
      {/* Radix modals aria-hide all but the [aria-live] regions already there and their
          ancestors (aria-hidden's hideOthers), and a live region announces what changes in it,
          not its own arrival (INT-12-05). So the one region is the page's, there before any
          modal: one inside the detail would keep the detail exposed under its form and
          confirmation. A modal stays mounted, hiding the rest, through its closing animation, so
          an alert that arrives in the detail or a form as its confirmation closes is not read
          out (and may be once it shows): only the page's copy, added beside the region, is one. */}
      {live
        ? <div role="status" aria-live="polite" className="text-sm empty:sr-only">{result}</div>
        : result && <div className="text-sm">{result}</div>}
      {notice?.error && <p role={live ? "alert" : undefined} className="text-sm">{notice.text}</p>}
      {!live && unknown && (
        <div className="mt-2">
          <Button size="sm" variant="outline" onClick={change.check} disabled={unknown.checking}>
            {unknown.checking ? "確認中…" : "確認する"}
          </Button>
        </div>
      )}
    </>
  );
}

const MENU_UNKNOWN_TEXT = "保存できたか確認できていません";

// The detail's paragraphs are not read out; this region is. Mounted with the panel and outside its sheet (which hides
// the rest of the page from assistive tech except live regions), so what arrives in it is announced. Errors keep their alert.
function MenuChangeAnnouncement({ change, reservationId }: Readonly<{ change: ReservationMenuChange; reservationId: string | null }>) {
  // As the detail's own copy: not said over another booking's detail.
  const mine = reservationId === null || change.reservationId === reservationId;
  const saved = mine && change.notice && !change.notice.error ? change.notice.text : undefined;
  return (
    <div role="status" aria-live="polite" data-menu-change-announcement="" className="sr-only">
      {saved ?? (mine && change.unknown ? MENU_UNKNOWN_TEXT : null)}
    </div>
  );
}

// `reservationId`: the booking on show; what the hook holds belongs to the one it was made on. Without it (no booking read), all of it shows.
// `hideNotice`: the dialog is open and shows the notice itself, so it is not said twice.
function MenuChangeFeedback({ change, reservationId, hideNotice }: Readonly<{ change: ReservationMenuChange; reservationId?: string; hideNotice?: boolean }>) {
  const mine = reservationId === undefined || change.reservationId === reservationId;
  const notice = mine && !hideNotice ? change.notice : undefined;
  const unknown = mine ? change.unknown : null;
  if (!notice && !unknown) return null;
  return (
    <div className="space-y-2 text-sm">
      {notice && (notice.error
        ? <p role="alert" className="text-destructive">{notice.text}</p>
        : <p className="font-medium">{notice.text}</p>)}
      {unknown && <p>{MENU_UNKNOWN_TEXT}</p>}
      {unknown && change.check && (
        <Button size="sm" variant="outline" onClick={change.check} disabled={unknown.checking}>
          {unknown.checking ? "確認中…" : "確認する"}
        </Button>
      )}
    </div>
  );
}

/**
 * The detail's container only: the right sheet, the sheet from the bottom of a
 * narrow screen, or the popover beside the pressed booking (DESIGN.md §5).
 * Escape, an outside press and the close button all reach onOpenChange, which
 * guards unsaved notes. The popover is modal like the sheets, so the calendar
 * under it cannot open a second booking and drop that draft unasked.
 */
function DetailFrame({
  layout,
  anchor,
  open,
  onOpenChange,
  children,
}: Readonly<{ layout: DetailLayout; anchor?: DetailAnchor; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }>) {
  if (layout === "popover") {
    return (
      <Popover open={open} onOpenChange={onOpenChange} modal>
        {/* The modal sets pointer-events: none on <body>, which the calendar's bar
            turns back on for its buttons. This clear layer takes those presses,
            and Radix reads them as an outside press, so they reach onOpenChange. */}
        {open && createPortal(<div aria-hidden="true" data-detail-backdrop="" className="pointer-events-auto fixed inset-0 z-50" />, document.body)}
        <PopoverAnchor virtualRef={anchor} />
        <PopoverContent
          material="modal"
          side="right"
          align="start"
          sideOffset={8}
          collisionPadding={16}
          // On screen even when a refresh moves the booking out of view.
          sticky="always"
          onEscapeKeyDown={keepConversionEscape}
          aria-label="予約詳細"
          className="flex max-h-(--radix-popover-content-available-height) w-[min(28rem,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) flex-col rounded-[20px]"
        >
          {/* As in the sheet: the glass stays still and this inner part scrolls (DESIGN.md §3). */}
          <div className="min-h-0 flex-1 overflow-y-auto p-6">{children}</div>
          <PopoverClose className="absolute right-2 top-2 flex size-11 items-center justify-center rounded-full opacity-70 hover:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
            <X className="size-4" aria-hidden="true" />
            <span className="sr-only">閉じる</span>
          </PopoverClose>
        </PopoverContent>
      </Popover>
    );
  }
  const bottom = layout === "bottom";
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={bottom ? "bottom" : "right"}
        className={bottom ? "max-h-[85dvh] rounded-t-[20px] pb-[max(1.5rem,env(safe-area-inset-bottom))]" : "w-full sm:max-w-md"}
        // The right sheet of the other screens keeps its Escape as it was.
        onEscapeKeyDown={bottom ? keepConversionEscape : undefined}
        aria-describedby={undefined}
      >
        <SheetTitle className="sr-only">予約詳細</SheetTitle>
        {children}
      </SheetContent>
    </Sheet>
  );
}

/** version は、確認を開いた時に見ていた版。 */
type ConfirmState = ((typeof ACTION_CONFIG)[number] & { version: number }) | null;

const isCorrection = (action: ReservationAction) => action === "correct-no-show" || action === "restore-completed";

// 全予約承認制: 承認/却下は staff も操作できる (backend が自店舗 scope を強制する)
// ため、これらは role による表示ゲートを持たない。例外は privilegedOnly を立てた
// 完了への復元で、こちらは owner+ 限定 (backend も ownerOnly で 403 を返す)。
const ACTION_CONFIG: Array<{
  action: ReservationAction;
  label: string;
  confirmLabel: string;
  description: string;
  variant: "default" | "destructive" | "outline";
  fromStatuses: string[];
  privilegedOnly?: boolean;
}> = [
  {
    action: "approve",
    label: "承認",
    confirmLabel: "予約を承認する",
    description: "この予約を承認して確定しますか？",
    variant: "default",
    fromStatuses: ["pending_approval"],
  },
  {
    action: "reject",
    label: "却下",
    confirmLabel: "予約を却下する",
    description: "この予約を却下しますか？お客様に通知され、この操作は取り消せません。",
    variant: "destructive",
    fromStatuses: ["pending_approval"],
  },
  {
    action: "complete",
    label: "完了",
    confirmLabel: "完了にする",
    description: "この予約を完了にしますか？",
    variant: "outline",
    fromStatuses: ["confirmed", "checked_in"],
  },
  {
    action: "no-show",
    label: "来店なし",
    confirmLabel: "来店なしにする",
    description: "この予約を来店なしにしますか？",
    variant: "destructive",
    fromStatuses: ["confirmed", "checked_in"],
  },
  {
    // 承認待ちの予約は「却下」で対応する運用のため、キャンセルは確定後のみ提示する
    // (承認前に取り消したい場合は却下ボタンを使う)。
    action: "cancel",
    label: "キャンセル",
    confirmLabel: "予約をキャンセルする",
    description: "この予約をキャンセルしますか？取り消しできません。",
    variant: "destructive",
    fromStatuses: ["confirmed", "checked_in"],
  },
  {
    // 終端状態の訂正。fromStatuses が終端そのものなので、通常の操作ボタンとは
    // 排他になる (完了中の予約にだけ「来店なしに訂正」が出る)。
    action: "correct-no-show",
    label: "来店なしに訂正",
    confirmLabel: "来店なしに訂正する",
    description:
      "この予約を「来店なし」に訂正しますか？この予約の来店の記録が無効になり、来店回数と最終来店日から外れます。キャンセル料未納も記録されます。",
    variant: "destructive",
    fromStatuses: ["completed"],
  },
  {
    action: "restore-completed",
    label: "完了に戻す",
    confirmLabel: "完了に戻す",
    description: "この予約を「完了」に戻しますか？この予約の来店の記録が有効に戻り、キャンセル料未納は解除されます。",
    variant: "outline",
    fromStatuses: ["no_show"],
    privilegedOnly: true,
  },
];

// 施術メモの保存ボタン表示文言(保存中/読込中/保存)を決める。
function getNotesSaveLabel(isSavingNotes: boolean, isFetching: boolean, hasVisit: boolean): string {
  if (isSavingNotes) return "保存中...";
  if (isFetching || !hasVisit) return "読込中...";
  return "保存";
}

// 店舗の枠が 1 つで予約がその枠なら、枠の名前は何も区別しないので行ごと出さない。
// 設定の読み込み中も出さない（最初の取得に失敗したときは判断できないので出す。取り直しの失敗では前の設定で判断する）。
function useShowResourceRow(reservation: { storeId: string; resourceId: string } | null) {
  const { data, isPending } = useSettings();
  if (isPending) return false;
  const stores = resolveStoreResources(data?.ok ? data.settings.resources : undefined, reservation?.storeId);
  return !(stores.kind === "single" && stores.resourceId === reservation?.resourceId);
}

// キャンセル料未納の記録はスタッフも行える (来店なしを付けるのも現場のスタッフ、
// 回収するのも現場のため)。バックエンドが自店舗の予約だけを許可するので、ここでは
// role ゲートを持たない — 「キャンセル料未納」専用ページのボタンと挙動を揃える。
function CancellationFeeAction({
  unpaidAt,
  status,
  pending,
  onChange,
}: Readonly<{
  unpaidAt: string | null;
  status: string;
  pending: boolean;
  onChange: (unpaid: boolean) => void;
}>) {
  if (unpaidAt) {
    return (
      <Button size="sm" variant="outline" disabled={pending} onClick={() => onChange(false)}>
        {pending ? "処理中..." : "入金済みにする"}
      </Button>
    );
  }
  if (status !== "no_show") return null;
  return (
    <Button size="sm" variant="outline" disabled={pending} onClick={() => onChange(true)}>
      {pending ? "処理中..." : "キャンセル料未納にする"}
    </Button>
  );
}

export function ReservationDetailPanel({
  reservationId,
  onClose,
  onDraftChange,
  onRebook,
  onOpenChart,
  layout = "side",
  anchor,
  calendarReschedule,
  menuChange,
  look,
}: Readonly<ReservationDetailPanelProps>) {
  const v2 = look === "calendar-v2";
  const reservationQuery = useReservationDetail(reservationId, calendarReschedule?.scope);
  const { data, isPending, isFetching } = reservationQuery;
  const { isPrivileged } = useAuth();
  const { mutate: runAction, isPending: isActioning } = useReservationAction();
  const { mutate: saveNotes, isPending: isSavingNotes } = useUpdateTreatmentNotes();
  const { mutate: updateCancellationFee, isPending: isUpdatingFee } = useReservationCancellationFee();
  const [confirm, setConfirm] = useState<ConfirmState>(null);
  const [approvalFailure, setApprovalFailure] = useState("");
  // The detail a form opened on: the new calendar checks the change against its version.
  const [rescheduleTarget, setRescheduleTarget] = useState<ReservationDetail | null>(null);
  const [durationTarget, setDurationTarget] = useState<ReservationDetail | null>(null);
  const [menuTarget, setMenuTarget] = useState<ReservationDetail | null>(null);
  const menuChangeState = menuChange?.change;
  // Read by the reset effect below, which must not rerun when the screen's hook returns a new object.
  const menuTargetRef = useRef(menuTarget);
  menuTargetRef.current = menuTarget;
  const menuChangeRef = useRef(menuChangeState);
  menuChangeRef.current = menuChangeState;
  const menuDisabledRef = useRef(menuChange?.disabled);
  menuDisabledRef.current = menuChange?.disabled;
  // The dialog ends with what it started: a saved change, a refusal or a result not known is the detail's to show.
  const menuWorking = useRef(false);
  const menuPhase = menuChangeState?.phase;
  useEffect(() => {
    if (menuPhase === "previewing" || menuPhase === "confirming" || menuPhase === "committing") {
      menuWorking.current = true;
    } else if (menuWorking.current) {
      menuWorking.current = false;
      // A refusal stays in the dialog so the staff can choose again; a stopped entry has nothing to choose.
      const notice = menuChangeRef.current?.notice;
      if (menuDisabledRef.current || !notice?.error || notice.ends) setMenuTarget(null);
    }
  }, [menuPhase]);
  // 変更を戻す pressed here and not over yet: like a form, it gives focus back when it ends.
  const [undoing, setUndoing] = useState(false);
  const formOpener = useRef<HTMLButtonElement | null>(null);
  // Found at open, while the opener is in it: an opener removed later has no detail around it.
  const formDetail = useRef<HTMLElement | null>(null);
  const returnFocus = useRef(false);
  const calendarChange = calendarReschedule?.change;
  // 却下のみ任意の理由を添えられる (監査ログに記録し、入力時はお客様への却下通知にも本文として届く)。
  const [rejectReason, setRejectReason] = useState("");
  const [showNotesPrompt, setShowNotesPrompt] = useState(false);
  const [notesText, setNotesText] = useState("");
  const [notesBaseline, setNotesBaseline] = useState<string | null>(null);
  const [notesConflict, setNotesConflict] = useState(false);
  const [editingNotes, setEditingNotes] = useState(false);
  // 保存済みの施術メモを空にして上書きしようとしたとき。カルテが消える操作なので
  // 一度確認する (新規入力側は空だと保存ボタン自体が無効なので、この確認は要らない)。
  const [clearNotesVisitId, setClearNotesVisitId] = useState<string | null>(null);
  // 下書きを持ったまま Esc / 外側クリック / × でシートを閉じようとしたとき。
  // Radix はこの 3 つを同じ onOpenChange(false) で通知するので、1 箇所で受けられる。
  // ただし「次回予約」は onClose() を直接呼ぶので Radix を通らない。破棄後の行き先が
  // 2 通りになるため、真偽値ではなくどちらへ進むかを持つ。
  const [discardDraftNext, setDiscardDraftNext] = useState<"close" | "rebook" | "chart" | null>(null);
  // 別予約への切替・パネル閉鎖で、予約単位の編集 state をまとめて破棄する。
  // rescheduleTarget は表示ガードだけだと同じ予約に戻ったときにダイアログが再オープンし、
  // メモ・却下理由の下書きや確認ダイアログは残すと切替先の予約へ誤保存・誤操作される。
  useEffect(() => {
    setRescheduleTarget(null);
    setDurationTarget(null);
    // A choice half made for the earlier booking must not show for this one.
    if (menuTargetRef.current) menuChangeRef.current?.cancel();
    setMenuTarget(null);
    setUndoing(false);
    setConfirm(null);
    setApprovalFailure("");
    setRejectReason("");
    setShowNotesPrompt(false);
    setNotesText("");
    setEditingNotes(false);
    setNotesConflict(false);
    setNotesBaseline(null);
    setClearNotesVisitId(null);
    setDiscardDraftNext(null);
    returnFocus.current = false;
  }, [reservationId]);

  const reservation = data?.ok ? data.reservation : null;
  const menuUnavailable = !menuChange || menuChange.disabled || (reservation !== null && !canChangeReservationMenu(reservation.status));
  const closeUnsentMenu = menuUnavailable && menuPhase !== "committing";
  useEffect(() => {
    if (!closeUnsentMenu || !menuTargetRef.current) return;
    menuChangeRef.current?.cancel();
    setMenuTarget(null);
  }, [closeUnsentMenu]);
  const menuOpen = menuTarget !== null && !closeUnsentMenu;
  // INT-12-03 on the new calendar: a closed form gives focus back to the button that opened it.
  // The refetch after a save disables that button for a moment, so this waits for the refetch;
  // when changes stay unavailable (a result unknown, the switch off) or the booking can no longer
  // change (its buttons are gone), the detail takes focus.
  const formOpen = rescheduleTarget !== null || durationTarget !== null || undoing || menuOpen;
  const onNewCalendar = calendarReschedule !== undefined;
  useEffect(() => {
    if (formOpen) {
      returnFocus.current = true;
      return;
    }
    if (!returnFocus.current || isFetching) return;
    returnFocus.current = false;
    const opener = formOpener.current;
    const detail = formDetail.current;
    const focused = document.activeElement;
    // Someone who moved on inside the detail during a slow refetch keeps their place.
    if (focused && focused !== detail && detail?.contains(focused)) return;
    (opener?.isConnected && !opener.disabled ? opener : detail)?.focus();
  }, [formOpen, isFetching]);
  // A new form starts a new choice: the last result's notice goes, so an error that kept one
  // form open is never shown in another. Any error notice while a form is open is that form's.
  const openForm = (opener: HTMLButtonElement) => {
    formOpener.current = opener;
    formDetail.current = opener.closest<HTMLElement>("[role=dialog]");
    calendarChange?.dismiss();
  };
  const formError = calendarChange?.notice?.error ? calendarChange.notice.text : undefined;

  // A read that raises the version while a choice is being checked leaves its table about the old booking
  // (and a send that would be refused): the dialog goes back to the picker. Not while sending or unknown.
  const reservationVersion = reservation?.version;
  useEffect(() => {
    const phase = menuChangeRef.current?.phase;
    if (menuTargetRef.current && (phase === "previewing" || phase === "confirming")) {
      // Leaving a working phase would close the dialog as an end; this is not one.
      menuWorking.current = false;
      menuChangeRef.current?.cancel();
    }
    // Every action sends the version on screen, so a confirmation asked about the old booking closes too.
    setConfirm(null);
  }, [reservationVersion]);
  const hardConsent = reservation?.duplicateConsent?.stage === "hard";
  // The menu save raises the booking's version, so a write meanwhile would conflict.
  const menuChangeBusy = menuChangeState?.busy ?? false;
  // One hook holds the key for the whole admin app, so only its own booking's writes wait for it.
  // By the booking shown, not the one read: the hold applies while its detail is still loading.
  const menuHeldHere = menuChangeBusy && menuChangeState?.reservationId === reservationId;
  const calendarChangePending = (calendarChange?.busy ?? false) || menuHeldHere;
  const chartBlocked = (calendarChange?.busy ?? false) || (menuHeldHere && (menuChangeState?.pending ?? false));
  const rebookBlocked = calendarChangePending || (onNewCalendar && menuChangeBusy);
  const rebookShown = !!onRebook && !!reservation && isRebookableStatus(reservation.status);
  // The leave reason names only the blocked buttons on screen: 次回予約 shows for a finished booking, which a change rarely is.
  const leaveBlocked = [onOpenChart && chartBlocked && "カルテ", rebookShown && rebookBlocked && "次回予約"].filter(Boolean);
  const leaveReason = leaveBlocked.length > 0 ? `保存の確認が終わるまで、${leaveBlocked.join("と")}は開けません。` : null;
  // The booking as the detail read it, whole and settled: a change is checked against its version.
  const readUnavailable = isFetching || reservationQuery.isPaused || reservationQuery.isError;
  const readUnsettled = readUnavailable ||
    !reservation || !Number.isSafeInteger(reservation.version) || reservation.version < 1;
  const calendarChangeUnavailable = menuHeldHere || readUnavailable || (calendarReschedule !== undefined && (
    calendarReschedule.disabled || calendarChangePending || readUnsettled
  ));
  // The menu change has its own switch (menuChange.disabled); the time change's stop flag is not part of it.
  // One menu change at a time: a key held for any booking keeps メニューを変更 shut.
  const menuChangeUnavailable = calendarChangePending || menuChangeBusy || readUnsettled;
  const menuBusyElsewhere = menuChangeBusy && !menuHeldHere;
  // The new calendar's last saved change, when it is this booking's. It goes by the version that change
  // applied, so the refetch after a save does not hold it back (INT-09-17).
  const undoable = calendarChange?.undoable?.reservation.id === reservation?.id ? calendarChange?.undoable : undefined;
  const undoReason = undoable && undoUnavailableReason(undoable, reservation?.version);
  const showResourceRow = useShowResourceRow(reservation);
  const approvalReason = reservation?.status === "pending_approval" ? "" : "承認待ちではないため、承認できません。";
  // 詳細APIは期限と予約自身の友だち状態を返していない。lineFriendStatus は
  // 顧客の最新identityの表示値なので承認可否に使わず、承認APIの最終判定に任せる。
  // 施術メモの編集対象は有効な来店記録だけ。reservation_id は UNIQUE なので
  // 有効な行は高々1件で、無効化された行へ fallback してはいけない
  // (訂正で取り消した来店のメモを編集できてしまう)。
  const latestVisit = reservation?.visits.find((v) => v.status === "valid") ?? null;

  // 施術メモの破棄確認は、保存済みの値と違うときだけ出す。
  const hasUnsavedNotes = (editingNotes || showNotesPrompt) && notesText !== (notesBaseline ?? "");
  // メニューの選択はダイアログが持つので、開いている間は /me の自動再取得を止める。
  const hasDraft = reservationId !== null && (menuOpen || hasUnsavedNotes || rejectReason !== "");
  useLayoutEffect(() => {
    onDraftChange?.(hasDraft);
  }, [hasDraft, onDraftChange]);

  const closePanel = () => {
    setShowNotesPrompt(false);
    setEditingNotes(false);
    setNotesText("");
    setClearNotesVisitId(null);
    setDiscardDraftNext(null);
    onClose();
  };

  // 「次回予約」の本体。破棄確認を挟むかどうかで呼び出し元が 2 つあるので切り出す。
  const rebookAndClose = () => {
    // Blocked after the discard dialog opened: close it and keep the notes, as 次回予約 itself is shut.
    if (rebookBlocked) { setDiscardDraftNext(null); return; }
    if (!reservation || !onRebook) return;
    onRebook({
      customerId: reservation.customerId,
      customerName: reservation.customerDisplayName,
      customerKana: reservation.customerDisplayNameKana,
      phone: reservation.phoneNormalized,
      // detail 応答に serviceIds が無い過渡期（旧 backend キャッシュ等）は
      // primary serviceId にフォールバックする。
      serviceIds: reservation.serviceIds?.length
        ? reservation.serviceIds
        : [reservation.serviceId],
      storeId: reservation.storeId,
      resourceId: reservation.resourceId,
    });
    closePanel();
  };

  const handleAction = () => {
    if (!confirm || !reservationId || isActioning || calendarChangePending || readUnavailable) return;
    if (confirm.action === "approve" && approvalReason) return;
    setApprovalFailure("");
    // 施術メモの記録を促すのは新規の完了時だけ。訂正 (restore-completed) は
    // 過去の記録を戻す操作なので促さない。
    const isCompleting = confirm.action === "complete";
    // 訂正後はパネルを閉じない。no_show はスケジュール表示から外れるため、
    // 閉じると「同じ画面から戻す」導線が消える。再取得後に fromStatuses が
    // 切り替わる。staff は訂正結果を確認でき、owner+ には復元ボタンも出る。
    const keepOpen = isCorrection(confirm.action);
    runAction(
      {
        reservationId,
        action: confirm.action,
        reason: confirm.action === "reject" ? rejectReason.trim() || undefined : undefined,
        // 画面で見た版にだけ行う。その後に日時などが変わっていたら、サーバーが断る（訂正では必須）。
        expectedVersion: confirm.version,
      },
      {
        onSuccess: () => {
          setConfirm(null);
          setRejectReason("");
          if (keepOpen) {
            return;
          }
          if (isCompleting) {
            // 既存メモのインライン編集中に完了すると、共有 notesText を空で
            // 上書きして入力中テキストを失う。編集中はその内容を保持し、
            // インラインエディタだけ閉じてから記録プロンプトを開く。
            if (!editingNotes) { setNotesText(""); setNotesBaseline(latestVisit?.treatmentNotes ?? null); setNotesConflict(false); }
            setEditingNotes(false);
            setShowNotesPrompt(true);
          } else {
            onClose();
          }
        },
        onError: (error) => {
          if (confirm.action === "approve" && error instanceof ApiError &&
            typeof error.body === "object" && error.body !== null &&
            "reason" in error.body && error.body.reason === "invalid_transition") {
            // hook の汎用トーストに加え、確認画面にも承認の見直し箇所を残す。
            setApprovalFailure("承認できません。LINEの友だち状態・承認期限・予約状態を再確認してください。");
          }
        },
      },
    );
  };

  const handleSaveNotes = (visitId: string) => {
    if (!reservation || notesConflict) return;
    saveNotes(
      {
        customerId: reservation.customerId,
        visitId,
        treatmentNotes: notesText.trim() || null,
        expectedTreatmentNotes: notesBaseline,
      },
      {
        onSuccess: () => {
          setEditingNotes(false);
          setShowNotesPrompt(false);
          // 消去の確認も畳む。PendingConfirmDialog は onConfirm の間 close を止めるので、
          // ここで畳まないと、サーバー側が消し終わったあとも確認が開いたままになり、
          // 同じ削除を何度でも押せる (顧客詳細パネルは既にこうしている)。
          setClearNotesVisitId(null);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.status === 409 &&
            (error.body as { reason?: string } | null)?.reason === "stale_snapshot") {
            setNotesConflict(true);
            setClearNotesVisitId(null);
          }
        },
      },
    );
  };

  const openChart = () => {
    if (reservation && onOpenChart) {
      calendarChange?.close();
      onOpenChart(reservation.customerId, reservation.id);
    }
  };
  const conflictNotice = notesConflict && <ChartConflictNotice onReload={async () => {
    const result = await reservationQuery.refetch();
    if (result.error || !result.data?.ok) throw new Error("reservation_refresh_failed");
    const visit = result.data.reservation.visits.find((row) => row.id === latestVisit?.id && row.status === "valid");
    if (!visit) throw new Error("visit_missing");
    return visit.treatmentNotes;
  }} onResume={(latest) => { setNotesBaseline(latest); setNotesConflict(false); }} />;

  // 読めていない間は確認も送れない。訳と読み直しは、詳細を覆う確認の中にも出す（書いた却下理由を残したまま直せるように）。
  const readNotice = (reservationQuery.isError || reservationQuery.isPaused) && (
    <div className="space-y-2">
      <p role="alert" className="text-sm">{reservationQuery.isPaused
        ? "オフラインのため、最新の予約情報を読み込めません。通信が回復すると読み込みます。"
        : "最新の予約情報を取得できませんでした。"}</p>
      {!reservationQuery.isPaused && (
        <Button size="sm" variant="outline" onClick={() => { void reservationQuery.refetch(); }} disabled={isFetching}>
          予約情報を再取得
        </Button>
      )}
    </div>
  );

  return (
    <>
      {menuChangeState && <MenuChangeAnnouncement change={menuChangeState} reservationId={reservationId} />}
      <DetailFrame
        layout={layout}
        anchor={anchor}
        open={!!reservationId}
        onOpenChange={(open) => {
          if (open || calendarChange?.pending || (menuHeldHere && menuChangeState?.pending)) return;
          if (hasUnsavedNotes) {
            setDiscardDraftNext("close");
            return;
          }
          closePanel();
        }}
      >
        {isPending && <DetailSkeleton />}
        {!isPending && !reservation && (
          <p className="p-4 text-sm text-destructive" role="alert">予約情報の取得に失敗しました。時間をおいて再度お試しください。</p>
        )}
        {!reservation && calendarReschedule?.change.unknown && (
          <CalendarRescheduleFeedback change={calendarReschedule.change} disabled={calendarReschedule.disabled} />
        )}
        {!reservation && menuChangeState && (!isPending || menuChangeState.unknown) && (
          <MenuChangeFeedback change={menuChangeState} reservationId={reservationId ?? ""} />
        )}
        {reservation && (
          <div data-look={look} className={cn("space-y-4 pt-4", v2 && V2_TEXT)}>
            {/* pr-8: 44px Close (右端 52px 占有) に折返した Badge が潜らないため。 */}
            <div className="flex flex-wrap items-center gap-2 pr-8">
              <Badge className={v2 ? v2StatusBadge(reservation.status) : statusColor(reservation.status)} variant="outline">
                {statusLabel(reservation.status)}
              </Badge>
              {reservation.cancellationFeeUnpaidAt && (
                <Badge variant={v2 ? "outline" : "destructive"} className={v2 ? V2_CAUTION_BADGE : undefined}>キャンセル料未納</Badge>
              )}
              {reservation.duplicateConsent && (
                <Badge
                  variant={!v2 && hardConsent ? "destructive" : "outline"}
                  className={v2 ? (hardConsent ? V2_CAUTION_BADGE : V2_NEUTRAL_BADGE) : undefined}
                >
                  既存予約あり・同意済み
                </Badge>
              )}
              <span className="text-xs text-muted-foreground">{reservationSourceLabel(reservation.source)}</span>
            </div>

            <div>
              <h3 className={cn("text-lg font-semibold", v2 && "text-cal-text")}>{reservation.customerDisplayName}</h3>
              {reservation.customerDisplayNameKana && (
                <p className="text-sm text-muted-foreground">{reservation.customerDisplayNameKana}</p>
              )}
            </div>

            <Separator />

            <Section title="予約情報">
              <Row label="メニュー" value={displayServiceName(reservation.serviceName)} />
              {showResourceRow && <Row label="リソース" value={reservation.resourceName} />}
              <Row label="日時" value={`${formatDateDisplay(new Date(reservation.startAt))} ${formatTime(reservation.startAt)}–${formatTime(treatmentEndAt(reservation))}（枠の解放 ${formatTime(reservation.endAt)}）`} />
              <Row label="店舗" value={reservation.storeName} />
              {reservationOriginLabel(reservation.reservationOrigin) && (
                <Row label="予約経路" value={reservationOriginLabel(reservation.reservationOrigin)!} />
              )}
            </Section>
            {calendarReschedule && (
              <CalendarRescheduleFeedback change={calendarReschedule.change} disabled={calendarReschedule.disabled} />
            )}
            {menuChangeState && <MenuChangeFeedback change={menuChangeState} reservationId={reservation.id} hideNotice={menuOpen} />}
            {readNotice}
            {/* 新しい版を読んで確認が閉じた後も、承認できなかったわけを残す。 */}
            {!confirm && approvalFailure && <p role="alert" className="text-sm text-destructive">{approvalFailure}</p>}

            <Separator />

            <Section title="顧客情報">
              {/* Back from the chart, the Enter held on its 予約詳細に戻る repeats here and on 次回予約 (INT-12-14). */}
              {onOpenChart && <Button variant="outline" className={cn("w-full", v2 && V2_PRIMARY)} disabled={chartBlocked}
                aria-describedby={chartBlocked ? "detail-leave-reason" : undefined}
                onKeyDown={calendarReschedule && ignoreHeldEnter} onClick={() => {
                if (hasUnsavedNotes) setDiscardDraftNext("chart"); else openChart();
              }}>カルテを開く</Button>}
              {/* Leaving while the time change is unsettled would drop its key (spec 008 T007). */}
              {(calendarReschedule || menuChange) && <FormHint id="detail-leave-reason" reason={leaveReason} />}
              {reservation.phoneNormalized && (
                <Row label="電話" value={reservation.phoneNormalized} />
              )}
              <Row label="LINE" value={lineFriendStatusLabel(reservation.lineFriendStatus)} />
              {/* 顧客単位メモ（表示専用・編集は顧客タブ）。改行保持のため Row ではなく
                  customer-detail-panel と同じ whitespace-pre-wrap ブロックで出す。
                  空でも見出しごと消さない — 消すと「メモが無い」と「機能が壊れている」を
                  現場が区別できず、実際にバグとして報告された。 */}
              <div className="pt-1">
                <p className="text-xs text-muted-foreground">顧客メモ</p>
                <p className="whitespace-pre-wrap text-sm">{reservation.customerMemo || "メモなし"}</p>
              </div>
              {reservation.customerAllergyNotes && (
                <div className={v2 ? V2_CAUTION : "pt-1"}>
                  <p className={v2 ? "text-xs font-medium" : "text-xs text-muted-foreground"}>アレルギー・注意事項</p>
                  <p className="whitespace-pre-wrap text-sm">{reservation.customerAllergyNotes}</p>
                </div>
              )}
            </Section>

            {reservation.duplicateConsent && (
              <>
                <Separator />
                <Section title="重複予約の同意">
                  <p className="text-sm text-muted-foreground">
                    予約時に他のご予約があることを案内し、お客様が
                    {reservation.duplicateConsent.stage === "hard"
                      ? "「変更・キャンセル不可」の警告"
                      : "警告"}
                    に同意済みです。
                  </p>
                  <Row
                    label="同意日時"
                    value={`${formatDateDisplay(new Date(reservation.duplicateConsent.consentedAt))} ${formatTime(reservation.duplicateConsent.consentedAt)}`}
                  />
                  {reservation.duplicateConsent.existingReservations.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <p className="text-xs text-muted-foreground">当時の他のご予約</p>
                      <ul className="list-disc space-y-0.5 pl-5 text-sm">
                        {reservation.duplicateConsent.existingReservations.map((r) => (
                          <li key={r.reservationId}>
                            {formatDateDisplay(new Date(r.startAt))} {formatTime(r.startAt)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </Section>
              </>
            )}

            {latestVisit && (
              <>
                <Separator />
                <Section title="施術メモ">
                  {editingNotes && conflictNotice}
                  {editingNotes ? (
                    <NotesEditor
                      value={notesText}
                      onChange={setNotesText}
                      saving={isSavingNotes}
                      saveDisabled={isSavingNotes || notesConflict}
                      saveLabel={isSavingNotes ? "保存中..." : "保存"}
                      onSave={() => {
                        // 保存済みのメモを空で上書きしようとしている場合だけ確認を挟む。
                        if (notesBaseline?.trim() && !notesText.trim()) {
                          setClearNotesVisitId(latestVisit.id);
                          return;
                        }
                        handleSaveNotes(latestVisit.id);
                      }}
                      onCancel={() => setEditingNotes(false)}
                      cancelLabel="キャンセル"
                      v2={v2}
                    />
                  ) : (
                    <div className="space-y-1">
                      <p className="text-sm whitespace-pre-wrap">
                        {latestVisit.treatmentNotes || "メモなし"}
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          // 完了後の入力欄と同じ下書きを使い、編集への切替で上書きしない。
                          if (!showNotesPrompt) {
                            setNotesText(latestVisit.treatmentNotes ?? "");
                            setNotesBaseline(latestVisit.treatmentNotes);
                            setNotesConflict(false);
                          }
                          setShowNotesPrompt(false);
                          setEditingNotes(true);
                        }}
                      >
                        編集
                      </Button>
                    </div>
                  )}
                </Section>
              </>
            )}

            {/* 同じ顧客の直近の施術メモ。上の「施術メモ」はこの予約の来店行だけなので、
                未完了の予約を開くと1件も出ない — 施術前に前回のカルテを読みたい場面が
                まさにそれなので、過去ぶんは別セクションで出す（表示専用）。
                0件のときは顧客メモと違ってセクションごと出さない: 顧客メモは常に1つある
                はずの欄なので空でも見出しを残すが、こちらは「まだ来ていない顧客」で
                空なのが普通で、毎回「なし」を出すと読む場所が増えるだけになる。 */}
            {reservation.customerPastNotes?.length ? (
              <>
                <Separator />
                <Section title="過去の施術メモ">
                  {/* 1件ぶんは日付と本文を密に、件と件のあいだは広く。メモは複数行に
                      なるので、間隔が同じだと前の回の末尾と次の回の日付が地続きに
                      見えて、どこで区切れるのか読み取れなくなる。 */}
                  <div className="space-y-3">
                    {reservation.customerPastNotes.map((note, index) => (
                      <div key={`${note.visitedAt}-${index}`} className="space-y-0.5">
                        {/* 年入りの表記。何年も前のカルテが並びうるので、年が無いと
                            去年の同じ日と見分けが付かない。 */}
                        <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          {formatFullJstDate(new Date(note.visitedAt))}
                          {/* 他店舗で受けた施術のときだけ店舗名を出す。owner 以上には全店舗
                              ぶんが並ぶので、どこで受けたか分からないと別店舗の内容を
                              自店舗の履歴として読んでしまう。同じ店舗のぶんに毎回名前を
                              付けると、ほとんどの行が同じ文字で埋まって差が見えなくなる。 */}
                          {note.storeId && note.storeId !== reservation.storeId ? (
                            <Badge variant="outline" className="font-normal">
                              {note.storeName}
                            </Badge>
                          ) : null}
                        </p>
                        <p className="whitespace-pre-wrap text-sm">{note.treatmentNotes}</p>
                      </div>
                    ))}
                  </div>
                  {/* 実際に打ち切られたときだけ出す。件数では判定しない — ちょうど3件しか
                      無い顧客にも出てしまい、無い過去を見に行かせることになる。判定は
                      worker が4件目の有無で行い、この項目で伝えてくる。 */}
                  {reservation.customerPastNotesTruncated ? (
                    <p className="text-xs text-muted-foreground">
                      これより前のぶんは顧客タブの来店履歴でご確認いただけます。
                    </p>
                  ) : null}
                </Section>
              </>
            ) : null}

            <Separator />

            <div className="flex flex-wrap gap-2">
              {ACTION_CONFIG.filter(
                (cfg) =>
                  cfg.fromStatuses.includes(reservation.status) &&
                  (!cfg.privilegedOnly || isPrivileged),
              ).map((cfg) => (
                <Button
                  key={cfg.action}
                  variant={cfg.variant}
                  className={v2 && cfg.variant === "default" ? V2_PRIMARY : undefined}
                  size="sm"
                  disabled={isActioning || calendarChangePending || readUnavailable}
                  onClick={() => { setApprovalFailure(""); setConfirm({ ...cfg, version: reservation.version }); }}
                >
                  {cfg.label}
                </Button>
              ))}
              {/* On the new calendar a closed form gives focus back to these, where a held
                  Enter must not open it again (INT-12-14). */}
              {canChangeReservationTime(reservation.status) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isActioning || calendarChangeUnavailable}
                  onKeyDown={ignoreHeldEnter}
                  onClick={(event) => {
                    openForm(event.currentTarget);
                    setRescheduleTarget(reservation);
                  }}
                >
                  開始時刻を変更
                </Button>
              )}
              {canChangeReservationTime(reservation.status) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isActioning || calendarChangeUnavailable}
                  onKeyDown={ignoreHeldEnter}
                  onClick={(event) => {
                    openForm(event.currentTarget);
                    setDurationTarget(reservation);
                  }}
                >
                  長さを変更
                </Button>
              )}
              {menuChange && !menuChange.disabled && canChangeReservationMenu(reservation.status) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isActioning || menuChangeUnavailable}
                  aria-describedby={menuBusyElsewhere ? "detail-menu-busy-reason" : undefined}
                  onKeyDown={ignoreHeldEnter}
                  onClick={(event) => {
                    openForm(event.currentTarget);
                    menuChangeState?.dismiss();
                    setMenuTarget(reservation);
                  }}
                >
                  メニューを変更
                </Button>
              )}
              {menuChange && <div className="basis-full"><FormHint id="detail-menu-busy-reason" reason={menuBusyElsewhere ? "他の予約の保存の確認が終わるまで、変更はできません。" : null} /></div>}
              {/* Here as well as over the grid, so a notice closed or gone does not take it away (INT-09-15). */}
              {undoable && (undoReason
                // Not twice: just after the Undo was turned down, its notice above says the same.
                ? undoReason !== calendarChange?.notice?.text && <p className="basis-full text-sm">{undoReason}</p>
                : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isActioning || calendarChangePending || calendarReschedule?.disabled}
                    onKeyDown={ignoreHeldEnter}
                    onClick={(event) => {
                      openForm(event.currentTarget);
                      setUndoing(true);
                      calendarChange?.undo(false, () => setUndoing(false));
                    }}
                  >
                    変更を戻す
                  </Button>
                ))}
              {rebookShown && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={rebookBlocked}
                  aria-describedby={rebookBlocked ? "detail-leave-reason" : undefined}
                  onKeyDown={calendarReschedule && ignoreHeldEnter}
                  onClick={() => {
                    // 閉じる経路と同じ確認を挟む。ここを素通りさせると、書きかけの
                    // 施術メモが reservationId の切り替えで無確認に消える。
                    if (hasUnsavedNotes) {
                      setDiscardDraftNext("rebook");
                      return;
                    }
                    rebookAndClose();
                  }}
                >
                  次回予約
                </Button>
              )}
            </div>

            {/* Inside the detail: the sheet hides everything outside it from assistive tech while it is open. */}
            {menuChangeState && menuOpen && menuTarget?.id === reservationId && (
              <ReservationMenuDialog
                open
                reservation={reservation}
                change={{
                  phase: menuChangeState.phase,
                  // The booking is today's, so a choice after version_conflict is checked against the re-read version.
                  preview: (serviceIds) => { void menuChangeState.preview({ id: reservation.id, version: reservation.version }, serviceIds); },
                  commit: menuChangeState.confirm,
                  confirmation: menuChangeState.confirmation,
                  notice: menuChangeState.notice,
                }}
                onClose={() => {
                  menuChangeState.cancel();
                  setMenuTarget(null);
                }}
              />
            )}
            <CancellationFeeAction
              unpaidAt={reservation.cancellationFeeUnpaidAt}
              status={reservation.status}
              pending={isUpdatingFee}
              onChange={(unpaid) => updateCancellationFee({ reservationId: reservation.id, unpaid })}
            />

            {showNotesPrompt && (
              <>
                <Separator />
                <Section title="施術メモを記録">
                  {conflictNotice}
                  <NotesEditor
                    value={notesText}
                    onChange={setNotesText}
                    saving={isSavingNotes}
                    saveDisabled={isSavingNotes || notesConflict || !notesText.trim() || !latestVisit || isFetching}
                    saveLabel={getNotesSaveLabel(isSavingNotes, isFetching, !!latestVisit)}
                    onSave={() => {
                      const visit = latestVisit;
                      if (visit) handleSaveNotes(visit.id);
                    }}
                    onCancel={closePanel}
                    cancelLabel="スキップ"
                    autoFocus
                    v2={v2}
                  />
                </Section>
              </>
            )}
          </div>
        )}
      </DetailFrame>

      <AlertDialog open={!!confirm} onOpenChange={(open) => {
        if (!open && isActioning) return;
        if (!open) {
          setConfirm(null);
          setApprovalFailure("");
          setRejectReason("");
        }
      }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.label}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.description}
              {confirm?.action === "approve" && approvalReason && <span className="block">{approvalReason}</span>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {approvalFailure && <p role="alert" className="text-sm text-destructive">{approvalFailure}</p>}
          {readNotice}
          {confirm?.action === "reject" && (
            <div className="space-y-1.5">
              <Label htmlFor="detail-reject-reason">却下理由（任意・お客様に通知されます）</Label>
              <Textarea
                id="detail-reject-reason"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                maxLength={500}
                rows={3}
                className={v2 ? V2_INPUT : undefined}
                placeholder="例: 同時間帯に別のご予約が重なったため"
                disabled={isActioning}
              />
              <p className="text-xs text-muted-foreground">
                入力した理由は操作記録に保存され、お客様への却下通知にもそのまま届きます。社内メモは書かないでください。
              </p>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isActioning}>戻る</AlertDialogCancel>
            {/* 任意の却下理由を保ちつつ、PendingConfirmDialog と同じ危険操作の見た目に揃える。 */}
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); handleAction(); }}
              disabled={isActioning || readUnavailable || (confirm?.action === "approve" && !!approvalReason)}
              className={confirm?.variant === "destructive" ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : undefined}
            >
              {isActioning ? "処理中..." : confirm?.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <PendingConfirmDialog
        open={!!clearNotesVisitId}
        pending={isSavingNotes}
        title="施術メモを消しますか？"
        description="この予約に記録されている施術メモが消えます。この操作は取り消せません。"
        confirmLabel="消して保存"
        pendingLabel="保存中..."
        cancelLabel="やめる"
        destructive
        onOpenChange={() => setClearNotesVisitId(null)}
        onConfirm={() => { if (clearNotesVisitId) handleSaveNotes(clearNotesVisitId); }}
      />

      <PendingConfirmDialog
        open={discardDraftNext !== null}
        pending={false}
        title="書きかけの施術メモがあります"
        description="保存していない内容は失われます。閉じてよろしいですか？"
        confirmLabel="破棄して閉じる"
        cancelLabel="編集に戻る"
        destructive
        onOpenChange={() => setDiscardDraftNext(null)}
        onConfirm={{ rebook: rebookAndClose, chart: openChart, close: closePanel }[discardDraftNext ?? "close"]}
      />

      {/* パネル(Sheet)は常時マウントで reservationId 切替のみ。開始時刻の変更ダイアログを詳細パネルの
          対象に同期させ、別予約へ切替・パネルを閉じた後に前回対象で開いたままにならないようにする。 */}
      <ReservationRescheduleDialog
        reservation={rescheduleTarget?.id === reservationId ? rescheduleTarget : null}
        onClose={() => setRescheduleTarget(null)}
        calendarSave={calendarChange && {
          pending: calendarChange.pending,
          confirming: calendarChange.confirmation !== undefined,
          error: formError,
          save: (startAt) => {
            if (!rescheduleTarget) return;
            void calendarChange.save(rescheduleTarget, { kind: "move", startAt }, () =>
              setRescheduleTarget((current) => current === rescheduleTarget ? null : current),
            );
          },
        }}
      />
      <ReservationDurationDialog
        reservation={durationTarget?.id === reservationId ? durationTarget : null}
        onClose={() => setDurationTarget(null)}
        calendarSave={calendarChange && {
          pending: calendarChange.pending,
          confirming: calendarChange.confirmation !== undefined,
          error: formError,
          save: (treatmentMinutes) => {
            if (!durationTarget) return;
            void calendarChange.save(durationTarget, { kind: "resize", treatmentMinutes }, () =>
              setDurationTarget((current) => current === durationTarget ? null : current),
            );
          },
        }}
      />
    </>
  );
}

function Section({ title, children }: Readonly<{ title: string; children: React.ReactNode }>) {
  return (
    <div className="space-y-1">
      <h4 className="text-sm font-medium text-muted-foreground">{title}</h4>
      {children}
    </div>
  );
}

function NotesEditor({
  value,
  onChange,
  saving,
  saveDisabled,
  saveLabel,
  onSave,
  onCancel,
  cancelLabel,
  autoFocus,
  v2,
}: Readonly<{
  value: string;
  onChange: (v: string) => void;
  saving: boolean;
  saveDisabled: boolean;
  saveLabel: string;
  onSave: () => void;
  onCancel: () => void;
  cancelLabel: string;
  autoFocus?: boolean;
  v2: boolean;
}>) {
  return (
    <div className="space-y-2">
      <Textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        maxLength={2000}
        rows={4}
        placeholder="施術内容やメモを入力..."
        aria-label="施術メモ"
        className={v2 ? V2_INPUT : undefined}
        autoFocus={autoFocus}
      />
      <p className="text-xs text-muted-foreground text-right">{value.length}/2000</p>
      <div className="flex gap-2">
        <Button size="sm" className={v2 ? V2_PRIMARY : undefined} disabled={saveDisabled} onClick={onSave}>
          {saveLabel}
        </Button>
        <Button size="sm" variant="outline" disabled={saving} onClick={onCancel}>
          {cancelLabel}
        </Button>
      </div>
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="space-y-4 pt-4">
      <Skeleton className="h-6 w-20" />
      <Skeleton className="h-8 w-40" />
      <Skeleton className="h-px w-full" />
      <div className="space-y-2">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-5 w-full" />
        ))}
      </div>
    </div>
  );
}
