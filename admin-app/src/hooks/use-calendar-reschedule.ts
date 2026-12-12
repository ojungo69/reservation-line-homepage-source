import { use, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import type { ChangeEffects, ChangeSummaryProps, ChangeWindow, NotificationPlan } from "@/components/calendar-v2/change-summary";
import { api, ApiError } from "@/lib/api-client";
import { actionErrorMessage, errorMessage } from "@/lib/error-messages";
import { MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES } from "@/lib/service-selection";
import type {
  CalendarRescheduleCommitRequest,
  CalendarRescheduleIntent,
  CalendarReschedulePreviewRequest,
  Reservation,
  ReservationDetailResponse,
} from "@/types/api";
import { sha256Hex } from "../../../src/crypto-utils";
import { reservationDetailKey } from "./use-reservations";

const CONTRACT = "calendar-interactions-v1";
const CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;
const REJECTION_STATUS: Readonly<Record<string, number>> = {
  invalid_request: 400,
  unsupported_contract: 400,
  invalid_time: 400,
  outside_business_hours: 400,
  store_closed: 400,
  forbidden: 403,
  not_found: 404,
  feature_disabled: 404,
  direct_manipulation_disabled: 404,
  version_conflict: 409,
  invalid_transition: 409,
  preview_stale: 409,
  no_change: 409,
  slot_unavailable: 409,
  customer_time_conflict: 409,
  idempotency_conflict: 409,
  operation_not_applied: 409,
  undo_not_available: 409,
  rate_limited: 429,
};
const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  version_conflict: "他の操作で予約が更新されました。最新の予約をご確認ください。",
  no_change: "変更内容は現在の予約と同じです。",
  idempotency_conflict: "保存内容を確認できませんでした。最新の予約をご確認ください。",
};
// INT-09-11: what to do next, after the reason the shared error messages give.
const NEXT_STEPS: Readonly<Record<string, string>> = {
  slot_unavailable: "別の時間を選んでください。",
  customer_time_conflict: "このお客様の別の予約と重ならない時間を選んでください。",
  outside_business_hours: "清掃を含めて営業時間内に収まる時間を選んでください。",
  store_closed: "営業している日時を選んでください。",
  // A moved start in the past or off the 5-minute grid (validateRescheduleTime in src/admin/reservation-reschedule.ts).
  invalid_time: "これから先の時刻を5分単位で選んでください。",
  // From this screen, in practice a treatment length out of range (isValidRescheduleTreatmentMinutes).
  invalid_request: `施術時間を変えた場合は5〜${MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES}分の5分刻みで選び、もう一度操作してください。`,
  invalid_transition: "予約の状態が変わった可能性があります。最新の予約をご確認ください。",
  forbidden: "この予約の変更が必要な場合は、管理者にご相談ください。",
  not_found: "予約が削除された可能性があります。最新の予約をご確認ください。",
};

// Contract §5: a time or length the form can choose again keeps the form open to do so.
const EDITABLE_REJECTIONS = new Set([
  "slot_unavailable", "customer_time_conflict", "outside_business_hours", "store_closed", "invalid_time", "invalid_request",
]);

// An Undo turned down (contract §8.3–4): why the saved change cannot be put back, and what can be done instead.
const UNDO_VERSION_MOVED = "この後に予約が変更されたため、変更を戻せません。最新の予約をご確認ください。";
const CHOOSE_AGAIN = "必要な場合は「開始時刻を変更」「長さを変更」から選び直してください。";
const UNDO_REJECTIONS: Readonly<Record<string, string>> = {
  // The server compares the version before it reads the original operation (validateRescheduleProposal).
  version_conflict: UNDO_VERSION_MOVED,
  undo_not_available: UNDO_VERSION_MOVED,
  slot_unavailable: `元の時間にほかの予定が入ったため、変更を戻せません。${CHOOSE_AGAIN}`,
  customer_time_conflict: `元の時間にほかの予定が入ったため、変更を戻せません。${CHOOSE_AGAIN}`,
  invalid_time: `元の開始時刻を過ぎたため、変更を戻せません。${CHOOSE_AGAIN}`,
  outside_business_hours: `元の時間が営業時間外か休業のため、変更を戻せません。${CHOOSE_AGAIN}`,
  store_closed: `元の時間が営業時間外か休業のため、変更を戻せません。${CHOOSE_AGAIN}`,
  invalid_transition: "予約の状態が変わったため、変更を戻せません。最新の予約をご確認ください。",
};

function rejectionText(error: unknown, reason: string | undefined, undo = false) {
  if (undo && reason && UNDO_REJECTIONS[reason]) return UNDO_REJECTIONS[reason];
  if (!reason) return "日時を変更できませんでした。時間をおいて再度お試しください。";
  const next = NEXT_STEPS[reason];
  return FAILURE_MESSAGES[reason] ?? (next ? `${errorMessage(reason)}。${next}` : actionErrorMessage(error));
}

export type CalendarRescheduleOptions = Readonly<{
  scope: string;
  disabled: boolean;
  directDisabled?: boolean;
  onUnavailable: (reason?: "feature_disabled" | "unsupported_contract") => void;
  onDirectUnavailable?: () => void;
  onCommitSessionChange?: (open: boolean) => void;
}>;

type SavedChange = ChangeEffects & Readonly<{
  // Whose Google calendar, if any, decides the Google line.
  storeId: string;
  // The booking changed again after this save: the screen shows the latest one (contract §4).
  changedSince: boolean;
}>;
type Notice = Readonly<{ text: string; error?: boolean; saved?: SavedChange; directDisabled?: boolean }>;
/** The last change this screen saw saved, which 変更を戻す puts back (INT-09-14, contract §8). */
type Undoable = Readonly<{
  // The booking at the version that change applied: the Undo's expected version (contract §8.3).
  reservation: Reservation & Readonly<{ version: number }>;
  operationId: string;
  // It queued a LINE notice, which putting it back does not take back (contract §7).
  notified: boolean;
  // Why it cannot be put back, once a save or the server said so (INT-09-17, INT-09-18).
  blocked?: string;
}>;
type ChangeRequestContext = Readonly<{
  // A drop's commit session ends with its final result; a form's stays until its detail closes.
  fromGrid: boolean;
  // The form waiting behind the confirmation; the commit's result closes it.
  onCloseEditor?: () => void;
  stale?: boolean;
  // The saved change this request puts back.
  undo?: Undoable;
}>;
type Confirmation = ChangeRequestContext & Readonly<{
  reservation: Reservation;
  body: CalendarRescheduleCommitRequest;
  summary: ChangeSummaryProps;
}>;
type PreparedPreview = { proposed: unknown; body: CalendarRescheduleCommitRequest };
// What a first commit's rejection asks of the form behind it: the same change checked again, or a new choice.
type CommitFollowUp = "stale" | "edit" | undefined;
type Operation = Readonly<{
  id: string;
  body: CalendarRescheduleCommitRequest;
  sentAt: number;
  confirmation: Confirmation;
}>;
type ChangeState =
  | { kind: "idle"; notice?: Notice }
  | { kind: "previewing"; direct: boolean; directDrag?: boolean; stale?: boolean }
  | { kind: "confirming"; confirmation: Confirmation }
  | { kind: "committing"; operation: Operation }
  | { kind: "unknown"; operation: Operation; checking: boolean };
const IDLE: ChangeState = { kind: "idle" };
const STALE_NOT_SAVED: Notice = { text: "保存の前に予約の条件が変わったため、この変更は保存されていません。", error: true };
const directDisabledNotice = (): Notice => ({
  text: errorMessage("direct_manipulation_disabled"),
  error: true,
  directDisabled: true,
});

function operationOf(state: ChangeState) {
  return state.kind === "committing" || state.kind === "unknown" ? state.operation : null;
}

function checkTimeLeft(operation: Operation) {
  return CHECK_WINDOW_MS - (performance.now() - operation.sentAt);
}

function reservationPath(id: string) {
  return `/api/admin/reservations/${encodeURIComponent(id)}`;
}

export function canChangeReservationTime(status: string) {
  return status === "pending_approval" || status === "confirmed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function failureReason(error: unknown) {
  if (!(error instanceof ApiError)) return;
  if (error.status === 401) return "login_required";
  if (!isRecord(error.body) || error.body.ok !== false) return;
  const reason = error.body.reason ?? error.body.error;
  if (typeof reason === "string" && REJECTION_STATUS[reason] === error.status) return reason;
}

async function commitRequest(
  value: unknown, id: string, preview: CalendarReschedulePreviewRequest,
): Promise<CalendarRescheduleCommitRequest> {
  if (!isRecord(value) || value.ok !== true || value.contractVersion !== CONTRACT ||
      value.reservationId !== id || value.version !== preview.expectedVersion ||
      typeof value.previewFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.previewFingerprint) ||
      !isRecord(value.intent)) {
    throw new Error("Invalid reschedule preview response");
  }
  const { intent, previewFingerprint } = value;
  let normalized: CalendarRescheduleIntent;
  if (intent.kind === "move" && preview.intent.kind === "move" && typeof intent.startAt === "string" &&
      Date.parse(intent.startAt) === Date.parse(preview.intent.startAt)) {
    normalized = { kind: "move", startAt: intent.startAt };
  } else if ((intent.kind === "resize" && preview.intent.kind === "resize" && intent.treatmentMinutes === preview.intent.treatmentMinutes) ||
      (intent.kind === "undo" && preview.intent.kind === "undo" && intent.inverseOfOperationId === preview.intent.inverseOfOperationId)) {
    normalized = preview.intent;
  } else {
    throw new Error("Invalid reschedule preview intent");
  }
  const fingerprintHash = await sha256Hex(previewFingerprint);
  return {
    ...preview,
    intent: normalized,
    previewFingerprint,
    idempotencyKey: `calendar-v1:${crypto.randomUUID()}:${fingerprintHash}`,
  };
}

function currentReservation(value: unknown, id: string, expectedVersion: number, check: boolean) {
  if (!isRecord(value) || value.ok !== true || value.contractVersion !== CONTRACT ||
      typeof value.replayed !== "boolean" || (check && !value.replayed) ||
      typeof value.operationId !== "string" || !value.operationId ||
      !isRecord(value.reservation)) {
    throw new Error("Invalid reschedule commit response");
  }
  const { version, status, startAt, endAt } = value.reservation;
  if (value.reservation.id !== id || typeof version !== "number" ||
      !Number.isSafeInteger(version) || version <= expectedVersion || typeof status !== "string" ||
      typeof startAt !== "string" || typeof endAt !== "string") {
    throw new Error("Invalid reservation in reschedule commit response");
  }
  const startMs = Date.parse(startAt);
  const endMs = Date.parse(endAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    throw new Error("Invalid reservation dates in reschedule commit response");
  }
  return { version, status, startAt, endAt };
}

function previewWindow(value: unknown): ChangeWindow {
  if (!isRecord(value)) throw new Error("Invalid reschedule preview window");
  const { startAt, treatmentEndAt, endAt, treatmentMinutes } = value;
  if (typeof startAt !== "string" || typeof treatmentEndAt !== "string" || typeof endAt !== "string" ||
      ![startAt, treatmentEndAt, endAt].every((date) => Number.isFinite(Date.parse(date))) ||
      typeof treatmentMinutes !== "number" || !Number.isFinite(treatmentMinutes)) {
    throw new Error("Invalid reschedule preview window");
  }
  return { startAt, treatmentEndAt, endAt, treatmentMinutes };
}

function notificationPlan(value: unknown): NotificationPlan | undefined {
  if (!isRecord(value)) return;
  const { kind, reason } = value;
  if ((kind === "none" || kind === "time_changed") && (reason === undefined || typeof reason === "string")) return { kind, reason };
}

function confirmationOf(
  { proposed: value, body }: PreparedPreview, reservation: Reservation, context: ChangeRequestContext,
): Confirmation {
  if (!isRecord(value) || value.storeId !== reservation.storeId || value.resourceId !== reservation.resourceId ||
      typeof value.status !== "string") {
    throw new Error("Invalid reschedule confirmation");
  }
  const notification = notificationPlan(value.notificationPlan);
  if (!notification) throw new Error("Invalid reschedule notification plan");
  return {
    ...context, reservation, body,
    summary: {
      storeName: reservation.storeName, resourceName: reservation.resourceName,
      before: previewWindow(value.before), after: previewWindow(value.after),
      notification, status: value.status, stale: context.stale,
      ...(context.undo && { undo: { notified: context.undo.notified } }),
    },
  };
}

// Read leniently: the booking is saved either way, and a part that does not parse only loses its line.
function savedChange(value: unknown, currentVersion: number, storeId: string): SavedChange {
  if (!isRecord(value)) return { storeId, changedSince: false };
  const { change, effects } = value;
  const applied = isRecord(change) ? change.appliedVersion : undefined;
  const { notification, calendar }: Record<string, unknown> = isRecord(effects) ? effects : {};
  const plan = notificationPlan(notification);
  const status = (job: unknown) => (isRecord(job) && typeof job.status === "string" ? job.status : undefined);
  return {
    storeId,
    changedSince: typeof applied === "number" && Number.isSafeInteger(applied) && applied >= 1 && applied < currentVersion,
    ...(plan && { notification: { ...plan, status: status(notification) } }),
    ...(isRecord(calendar) && calendar.kind === "enqueue_upsert" && { calendar: { status: status(calendar) } }),
  };
}

// Strictly, unlike the lines above: an Undo needs the operation and the version it applied, one past
// the version it was sent with (contract §4). Without them nothing is offered.
function undoableOf(value: unknown, { body, confirmation }: Operation, saved: SavedChange): Undoable | undefined {
  const version = body.expectedVersion + 1;
  if (!isRecord(value) || typeof value.operationId !== "string" || !isRecord(value.change) || value.change.appliedVersion !== version) return;
  return {
    reservation: { ...confirmation.reservation, version },
    operationId: value.operationId,
    notified: saved.notification?.kind === "time_changed",
    ...(saved.changedSince && { blocked: UNDO_VERSION_MOVED }),
  };
}

/**
 * Why 変更を戻す is not offered for the last saved change, given the booking's version as the detail
 * or the day's list has it now (INT-09-17). A smaller version is a read from before the save: the
 * server has the last word then (INT-09-18).
 */
export function undoUnavailableReason(undoable: Undoable, version: number | undefined) {
  return undoable.blocked ?? (version !== undefined && version > undoable.reservation.version ? UNDO_VERSION_MOVED : undefined);
}

function hasVersion(version: number | undefined): version is number {
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 1;
}

export type CalendarReschedule = ReturnType<typeof useCalendarReschedule>;

export function useCalendarReschedule(calendar: CalendarRescheduleOptions) {
  const queryClient = use(QueryClientContext);
  const { scope: calendarScope, onCommitSessionChange } = calendar;
  const scopeSession = useRef<{ sentCommit: boolean } | null>(null);
  const writeDisabled = useRef(calendar.disabled);
  const directOnlyDisabled = useRef(calendar.directDisabled === true);
  const isBlocked = (fromGrid: boolean, undo?: unknown) =>
    writeDisabled.current || (directOnlyDisabled.current && fromGrid && !undo);
  const [state, setState] = useState<ChangeState>(IDLE);
  // Event handlers also use the current phase before React renders disabled buttons.
  const stateRef = useRef(state);
  const transition = useCallback((next: ChangeState) => {
    stateRef.current = next;
    setState(next);
  }, []);
  // Kept apart from the notice: closing the notice (Esc, another period) leaves 変更を戻す in the detail (INT-09-15).
  const [undoable, setUndoable] = useState<Undoable>();

  useLayoutEffect(() => {
    if (stateRef.current !== IDLE) transition(IDLE);
    setUndoable(undefined);
    const session = { sentCommit: false };
    scopeSession.current = session;
    return () => {
      scopeSession.current = null;
      if (session.sentCommit) onCommitSessionChange?.(false);
    };
  }, [calendarScope, transition, onCommitSessionChange]);

  useLayoutEffect(() => {
    writeDisabled.current = calendar.disabled;
    directOnlyDisabled.current = calendar.directDisabled === true;
    const current = stateRef.current;
    if (calendar.disabled && (current.kind === "confirming" || (current.kind === "previewing" && current.direct))) {
      // A re-check confirmation closed by the switch saved nothing, as when its preview meets it.
      if (current.kind === "confirming" && current.confirmation.stale) endStale();
      else transition(IDLE);
      // As when a form's save meets the switch turned off: the form closes too.
      if (current.kind === "confirming") current.confirmation.onCloseEditor?.();
    } else if (
      calendar.directDisabled &&
      ((current.kind === "confirming" && current.confirmation.fromGrid && !current.confirmation.undo) ||
        (current.kind === "previewing" && current.directDrag))
    ) {
      // Direct manipulation kill switch cancels unsent drag/resize drafts while keeping
      // detail forms, Undo, and already-sent commit reconciliation intact.
      const isStale = current.kind === "confirming" ? current.confirmation.stale : current.stale;
      if (isStale) endStale();
      else transition({ kind: "idle", notice: directDisabledNotice() });
    } else if (!calendar.directDisabled && current.kind === "idle" && current.notice?.directDisabled) {
      transition(IDLE);
    }
  }, [calendar.disabled, calendar.directDisabled, transition]);

  const refreshReservations = () => {
    void queryClient?.invalidateQueries({ queryKey: ["reservations"] });
  };

  /** Whether the form that asked may stay open to choose again. */
  const reject = (error: unknown, reason: string | undefined, { stale, undo }: Partial<ChangeRequestContext> = {}) => {
    if (reason) refreshReservations();
    if (reason === "feature_disabled" || reason === "unsupported_contract") {
      calendar.onUnavailable(reason);
      // A re-check refused because changes went off saved nothing either (INT-09-11).
      transition(stale ? { kind: "idle", notice: STALE_NOT_SAVED } : IDLE);
      return false;
    }
    if (reason === "direct_manipulation_disabled") {
      calendar.onDirectUnavailable?.();
      transition(stale ? { kind: "idle", notice: STALE_NOT_SAVED } : { kind: "idle", notice: directDisabledNotice() });
      return false;
    }
    const text = rejectionText(error, reason, undo !== undefined);
    // A reason the server gave stands: the Undo is not offered again, its reason is (INT-09-18).
    // Only a busy server or a lapsed login may let the same Undo through later.
    if (undo && reason && reason !== "rate_limited" && reason !== "login_required") {
      setUndoable((current) => (current === undo ? { ...current, blocked: text } : current));
    }
    transition({ kind: "idle", notice: { text, error: true } });
    // An Undo has no form to choose again in.
    return !undo && reason !== undefined && EDITABLE_REJECTIONS.has(reason);
  };

  // A first commit turned down as stale saved nothing; said so when it is not checked again
  // (changes off, or a drop's re-check cancelled).
  const endStale = () => {
    refreshReservations();
    transition({ kind: "idle", notice: STALE_NOT_SAVED });
  };

  const releaseCommitSession = () => {
    const session = scopeSession.current;
    if (!session?.sentCommit) return;
    session.sentCommit = false;
    onCommitSessionChange?.(false);
  };

  // An Undo whose result was never known may have put the change back already: that change is
  // not offered again, nor is another Undo stacked on it (INT-09-20).
  const dropUnknownUndo = (operation: Operation) => {
    if (operation.body.intent.kind === "undo") setUndoable(undefined);
  };

  const expire = (operation: Operation) => {
    if (!scopeSession.current || operationOf(stateRef.current) !== operation) return;
    refreshReservations();
    dropUnknownUndo(operation);
    transition({ kind: "idle", notice: { text: "保存結果の確認期限が過ぎました。最新の予約情報をご確認ください。" } });
    operation.confirmation.onCloseEditor?.();
    if (operation.confirmation.fromGrid) releaseCommitSession();
  };
  const expireFromTimer = useEffectEvent(expire);
  const operation = operationOf(state);
  useEffect(() => {
    if (!operation) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const checkDeadline = () => {
      clearTimeout(timer);
      const remaining = checkTimeLeft(operation);
      if (remaining <= 0) expireFromTimer(operation);
      else timer = setTimeout(checkDeadline, remaining);
    };
    checkDeadline();
    document.addEventListener("visibilitychange", checkDeadline);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkDeadline);
    };
  }, [operation]);

  const handleCommitFailure = (operation: Operation, check: boolean, error: unknown): CommitFollowUp => {
    const reason = failureReason(error);
    if (reason === "operation_not_applied") {
      refreshReservations();
      transition({ kind: "idle", notice: { text: "保存されていません。この変更はこの後も保存されません。" } });
      return;
    }
    if (!check && reason === "preview_stale") {
      // Idle in this same tick, so the new preview can start from it.
      transition(IDLE);
      return "stale";
    }
    // Not stale: a re-check's own save turned down is like any other (T012).
    if (!check && reason) return reject(error, reason, { undo: operation.confirmation.undo }) ? "edit" : undefined;
    if (reason === "feature_disabled" || (!reason && error instanceof ApiError && error.status === 404)) {
      calendar.onUnavailable(reason ? "feature_disabled" : "unsupported_contract");
      refreshReservations();
    } else if (reason === "direct_manipulation_disabled") {
      calendar.onDirectUnavailable?.();
      refreshReservations();
    }
    transition({ kind: "unknown", operation, checking: false });
  };

  const commit = async (operation: Operation, check: boolean): Promise<CommitFollowUp> => {
    if (!queryClient) return;
    const { id, body } = operation;
    const canUseResult = () => {
      if (!scopeSession.current || operationOf(stateRef.current) !== operation) return false;
      if (checkTimeLeft(operation) > 0) return true;
      expire(operation);
      return false;
    };
    let followUp: CommitFollowUp;
    const directHeaders = {
      "X-Calendar-Interaction": operation.confirmation.fromGrid && !operation.confirmation.undo ? "direct" : "form",
    };
    try {
      const response = await api.post<unknown>(
        `${reservationPath(id)}/reschedule/commit${check ? "?mode=check" : ""}`,
        body,
        { headers: directHeaders },
      );
      if (!canUseResult()) return;

      const latest = currentReservation(response, id, body.expectedVersion, check);
      const queryKey = reservationDetailKey(id, calendarScope);
      void queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData<ReservationDetailResponse>(queryKey, (data) =>
        data?.ok && data.reservation.version <= latest.version
          ? { ...data, reservation: { ...data.reservation, ...latest } }
          : data,
      );
      refreshReservations();
      // The check settles an earlier press: that save is the one reported (INT-09-12).
      let text = check ? "保存済みです" : "予約を変更しました";
      if (!check && body.intent.kind === "undo") text = "変更を戻しました";
      const saved = savedChange(response, latest.version, operation.confirmation.reservation.storeId);
      transition({ kind: "idle", notice: { text, saved } });
      // Every save this screen confirms, an Undo's too, is the one 変更を戻す puts back next (INT-09-14).
      setUndoable(undoableOf(response, operation, saved));
    } catch (error) {
      if (!canUseResult()) return;
      followUp = handleCommitFailure(operation, check, error);
    }
    if (operation.confirmation.fromGrid && stateRef.current.kind !== "unknown") releaseCommitSession();
    return followUp;
  };

  const startCommit = async (confirmation: Confirmation) => {
    const session = scopeSession.current;
    if (!session || isBlocked(confirmation.fromGrid, confirmation.undo)) {
      if (confirmation.stale) endStale();
      else transition(IDLE);
      confirmation.onCloseEditor?.();
      return;
    }
    const { reservation, body, fromGrid, onCloseEditor, undo } = confirmation;
    const operation = { id: reservation.id, body, sentAt: performance.now(), confirmation };
    if (!session.sentCommit) {
      session.sentCommit = true;
      onCommitSessionChange?.(true);
    }
    transition({ kind: "committing", operation });
    const followUp = await commit(operation, false);
    if (scopeSession.current !== session) return;
    // Contract §5: the same change at the same version is checked again and confirmed anew,
    // with a new key; the form stays open behind that confirmation.
    if (followUp === "stale") await request({ ...reservation, version: body.expectedVersion }, body.intent, { fromGrid, onCloseEditor, undo, stale: true });
    else if (followUp !== "edit") onCloseEditor?.();
  };

  const refreshPreviewVersion = async (client: QueryClient, source: Reservation, current: () => boolean) => {
    const detail = await client.fetchQuery({
      queryKey: reservationDetailKey(source.id, calendarScope),
      queryFn: ({ signal }) => api.get<ReservationDetailResponse>(reservationPath(source.id), { signal }),
      staleTime: 0,
    });
    if (!current()) return;
    const latest = detail.ok ? detail.reservation : null;
    if (latest?.id !== source.id || !canChangeReservationTime(latest.status) || latest.storeId !== source.storeId ||
        latest.resourceId !== source.resourceId || Date.parse(latest.startAt) !== Date.parse(source.startAt) ||
        Date.parse(latest.endAt) !== Date.parse(source.endAt)) {
      reject(undefined, "version_conflict");
      return;
    }
    if (!hasVersion(latest.version)) throw new Error("Missing reservation version");
    return latest.version;
  };

  const preparePreview = async ({
    client, id, version, intent, source, directDrag, current,
  }: {
    client: QueryClient;
    id: string;
    version: number | undefined;
    intent: CalendarRescheduleIntent;
    source: Reservation | undefined;
    directDrag: boolean;
    current: () => boolean;
  }): Promise<PreparedPreview | undefined> => {
    let expectedVersion = version;
    if (source && !hasVersion(expectedVersion)) {
      expectedVersion = await refreshPreviewVersion(client, source, current);
      if (!current() || expectedVersion === undefined) return;
    }
    if (!hasVersion(expectedVersion)) throw new Error("Missing reservation version");
    const preview = { contractVersion: CONTRACT, expectedVersion, intent } satisfies CalendarReschedulePreviewRequest;
    const proposed = await api.post<unknown>(
      `${reservationPath(id)}/reschedule/preview`,
      preview,
      { read: true, headers: { "X-Calendar-Interaction": directDrag ? "direct" : "form" } },
    );
    if (!current()) return;
    const body = await commitRequest(proposed, id, preview);
    if (!current()) return;
    return { proposed, body };
  };

  /** Whether the form that asked may stay open to choose again. */
  const handlePreviewFailure = (error: unknown, context: ChangeRequestContext) => {
    const reason = failureReason(error) ?? (error instanceof ApiError && error.status === 404 ? "unsupported_contract" : undefined);
    return reject(error, reason, context);
  };

  const request = async (reservation: Reservation, intent: CalendarRescheduleIntent, context: ChangeRequestContext) => {
    const { fromGrid, onCloseEditor, stale } = context;
    const session = scopeSession.current;
    if (!session || !queryClient || stateRef.current.kind !== "idle") return;
    if (!fromGrid && !hasVersion(reservation.version)) return;
    if (isBlocked(fromGrid, context.undo)) {
      if (stale) endStale();
      else if (!writeDisabled.current && directOnlyDisabled.current && fromGrid && !context.undo) {
        transition({ kind: "idle", notice: directDisabledNotice() });
      }
      onCloseEditor?.();
      return;
    }
    const draft = { kind: "previewing", direct: fromGrid, directDrag: fromGrid && !context.undo, stale } as const;
    const current = () => scopeSession.current === session && stateRef.current === draft;
    transition(draft);
    let confirming = false;
    let chooseAgain = false;
    try {
      const prepared = await preparePreview({
        client: queryClient, id: reservation.id, version: reservation.version, intent, current,
        // Only a drop has to fetch a version the day's list left out; a form has the detail's.
        source: fromGrid ? reservation : undefined,
        directDrag: fromGrid && !context.undo,
      });
      if (!current() || !prepared) return;
      if (isBlocked(fromGrid, context.undo)) {
        if (stale) endStale();
        else transition(IDLE);
        return;
      }
      transition({ kind: "confirming", confirmation: confirmationOf(prepared, reservation, context) });
      confirming = true;
    } catch (error) {
      if (current()) chooseAgain = handlePreviewFailure(error, context);
    } finally {
      // A form stays open behind its confirmation (the commit's result closes it), and to choose
      // again after a turn-down it can fix.
      if (!confirming && !chooseAgain && scopeSession.current === session) onCloseEditor?.();
    }
  };

  const check = () => {
    const current = stateRef.current;
    if (current.kind !== "unknown" || current.checking) return;
    if (checkTimeLeft(current.operation) <= 0) {
      expire(current.operation);
      return;
    }
    transition({ ...current, checking: true });
    void commit(current.operation, true);
  };

  let confirmation: Confirmation | undefined;
  if (state.kind === "confirming") {
    confirmation = state.confirmation;
  } else if (state.kind === "committing") {
    confirmation = state.operation.confirmation;
  }

  return {
    save: (reservation: Reservation & { version: number }, intent: CalendarRescheduleIntent, onCloseEditor: () => void) =>
      request(reservation, intent, { fromGrid: false, onCloseEditor }),
    previewDrop: (reservation: Reservation, intent: CalendarRescheduleIntent) =>
      request(reservation, intent, { fromGrid: true }),
    undoable,
    // 変更を戻す (contract §8): a new change at the version the saved one applied, with a new key; never
    // a time put together here. fromGrid: from the bar over the grid, whose commit session ends as a drop's.
    // onCloseEditor: the detail it was pressed in, told when the Undo ends there.
    undo: (fromGrid: boolean, onCloseEditor?: () => void) => {
      if (!undoable || undoable.blocked) return;
      void request(undoable.reservation, { kind: "undo", inverseOfOperationId: undoable.operationId }, { fromGrid, onCloseEditor, undo: undoable });
    },
    confirm: () => {
      const current = stateRef.current;
      if (current.kind === "confirming") void startCommit(current.confirmation);
    },
    // periodChanged: the shown period moved on its own (midnight, a narrower screen), not by the user's キャンセル.
    cancel: ({ periodChanged = false }: { periodChanged?: boolean } = {}) => {
      const current = stateRef.current;
      // A drop's re-check follows a save turned down as stale: cut short, it still says nothing was saved (INT-09-11).
      const staleDrop = current.kind === "previewing"
        ? current.direct && current.stale
        : current.kind === "confirming" && periodChanged && current.confirmation.fromGrid && current.confirmation.stale;
      if (staleDrop) endStale();
      else if (current.kind === "confirming" || (current.kind === "previewing" && current.direct)) transition(IDLE);
      // No form waits behind an Undo's confirmation: closing it ends the Undo.
      if (current.kind === "confirming" && current.confirmation.undo) current.confirmation.onCloseEditor?.();
    },
    // Drops an idle notice: what it reported has left the screen, or a new change starts.
    dismiss: () => {
      const current = stateRef.current;
      if (current.kind === "idle" && current.notice) transition(IDLE);
    },
    check,
    close: () => {
      const current = stateRef.current;
      if (current.kind === "committing") return;
      if (current.kind === "unknown") {
        refreshReservations();
        dropUnknownUndo(current.operation);
      }
      if (current !== IDLE) transition(IDLE);
      releaseCommitSession();
    },
    busy: state.kind !== "idle",
    confirmation,
    pending: state.kind === "previewing" || state.kind === "committing",
    unknown: state.kind === "unknown" ? state : null,
    notice: state.kind === "idle" ? state.notice : undefined,
  };
}
