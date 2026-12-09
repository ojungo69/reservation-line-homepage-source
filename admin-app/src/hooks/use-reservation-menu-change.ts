import { use, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { api, ApiError, ApiOutcomeUnknownError } from "@/lib/api-client";
import { setHeldMenuReservationId } from "@/lib/reservation-action-lock";
import { actionErrorMessage } from "@/lib/error-messages";
import { sha256Hex } from "../../../src/crypto-utils";

const CONTRACT = "reservation-menu-change-v1";
// The client limits checks using elapsed time because wall-clock changes should not end the hold.
const CHECK_WINDOW_MS = 24 * 60 * 60 * 1000;

export type MenuChangeSnapshot = Readonly<{
  services: ReadonlyArray<{ serviceId: string; name: string; durationMinutes: number }>;
  treatmentMinutes: number;
  occupancyMinutes: number;
  startAt: string;
  endAt: string;
}>;
export type MenuChangePreview = Readonly<{
  before: MenuChangeSnapshot;
  after: MenuChangeSnapshot;
  lockPlan: "unchanged" | "rewrite";
  previewFingerprint: string;
}>;
type MenuChangeCommitBody = Readonly<{
  contractVersion: typeof CONTRACT;
  expectedVersion: number;
  serviceIds: string[];
  previewFingerprint: string;
  idempotencyKey: string;
}>;
// The reservation as the detail read it: `version` is the one the preview and the save are checked against.
export type MenuChangeTarget = Readonly<{ id: string; version?: number }>;
// `ends`: choosing again would not get through, so the dialog closes and the detail shows the error.
// `reservationId`: the booking it is about, so the detail shows it only there.
type Notice = Readonly<{ text: string; reservationId: string; error?: boolean; ends?: boolean }>;
type Operation = Readonly<{ reservationId: string; body: MenuChangeCommitBody; sentAt: number }>;
export type MenuChangeState =
  | { kind: "idle"; notice?: Notice }
  | { kind: "previewing" }
  | {
    kind: "confirming";
    preview: MenuChangePreview;
    reservation: { id: string; version: number };
    serviceIds: string[];
    fingerprintHash: string;
  }
  // The preview stays so the dialog keeps showing what is being saved.
  | { kind: "committing"; operation: Operation; preview: MenuChangePreview }
  // Outcome not known: the key stays with the hook until a check answers or the window ends.
  | { kind: "unknown"; operation: Operation; checking: boolean };
// The refusals that are the menu change's own words; the rest read from the shared table (contract §5).
const MENU_MESSAGES = new Map([
  // The wording the reschedule already shows for the same refusal.
  ["version_conflict", "他の操作で予約が更新されました。最新の予約をご確認ください。"],
  ["slot_unavailable", "次の予約や予定と重なるため変更できません。"],
  ["customer_time_conflict", "お客様のほかの予約と重なるため変更できません。"],
  ["outside_business_hours", "営業時間を過ぎるため変更できません。"],
  ["store_closed", "休業日にかかるため変更できません。"],
  ["preview_stale", "メニューの内容が確認のあとで変わりました。もう一度確認してください。"],
  ["operation_not_applied", "保存されていません。この変更はこの後も保存されません。"],
]);
// Choosing again would not get through: the dialog closes and the sentence shows in the detail as an error.
const ENDS_DIALOG = new Set(["invalid_transition", "not_found", "forbidden"]);
const READS_RESERVATIONS = new Set(["version_conflict", "operation_not_applied", "invalid_transition", "not_found"]);
const IDLE: MenuChangeState = { kind: "idle" };

// What the detail reads of the hook (contract §5); the rest of the state belongs to the dialog.
export type ReservationMenuChange = Readonly<{
  state: MenuChangeState;
  preview: (reservation: MenuChangeTarget, serviceIds: string[]) => Promise<void>;
  confirm: () => void;
  cancel: () => void;
  // Clears the notice of a finished change; never a choice being made or a key held.
  dismiss: () => void;
  // The key is held (sending, or an outcome not known): nothing else is written meanwhile.
  busy: boolean;
  // Only the send itself holds the detail open; a result not known may be left.
  pending: boolean;
  phase: "idle" | "previewing" | "confirming" | "committing";
  confirmation?: Readonly<{ before: MenuChangeSnapshot; after: MenuChangeSnapshot }>;
  unknown: Readonly<{ checking: boolean }> | null;
  notice?: Notice;
  // The booking the save in flight, the unknown outcome or the notice belongs to.
  reservationId?: string;
  // Only while an outcome is not known: the detail shows 確認する with it.
  check?: () => void;
}>;

export const MENU_CHANGE_APPROVAL_BLOCKED_REASON = "メニューの変更を保存できたか確認するまで、承認・却下はできません。";

// The admin API exposes check-in separately even though the stored status is confirmed.
export function canChangeReservationMenu(status: string) {
  return status === "pending_approval" || status === "confirmed" || status === "checked_in";
}

function checkTimeLeft(operation: Operation) {
  return CHECK_WINDOW_MS - (performance.now() - operation.sentAt);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function rejectionReason(error: unknown) {
  if (!(error instanceof ApiError) || !isRecord(error.body) || error.body.ok !== false) return;
  const reason = error.body.reason ?? error.body.error;
  return typeof reason === "string" ? reason : undefined;
}

// FR-010: these stop the entry until /me is read again; nothing falls back to an older write route.
function stopsEntry(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  const reason = rejectionReason(error);
  if (reason) return reason === "feature_disabled" || reason === "unsupported_contract";
  return error.status === 404 || error.status === 405;
}

function path(id: string, step: "preview" | "commit") {
  return `/api/admin/reservations/${encodeURIComponent(id)}/menu-change/${step}`;
}

function previewOf(value: unknown, id: string, version: number): MenuChangePreview {
  if (!isRecord(value) || value.ok !== true || value.contractVersion !== CONTRACT ||
      value.reservationId !== id || value.version !== version ||
      typeof value.previewFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(value.previewFingerprint) ||
      !isRecord(value.before) || !isRecord(value.after) ||
      (value.lockPlan !== "unchanged" && value.lockPlan !== "rewrite")) {
    throw new Error("Invalid menu change preview response");
  }
  return value as unknown as MenuChangePreview;
}

export function useReservationMenuChange({ scope, enabled }: Readonly<{ scope: string; enabled: boolean }>) {
  // The context itself: a screen rendered without a provider (its tests) still gets the hook.
  const queryClient = use(QueryClientContext);
  // The next successful /me response takes precedence over a rejection observed here.
  const meRevision = () => queryClient?.getQueryState(["auth", "me"])?.dataUpdateCount ?? 0;
  const [stoppedAt, setStoppedAt] = useState<number | null>(null);
  const [held, setHeld] = useState<{ scope: string; state: MenuChangeState }>({ scope, state: IDLE });
  // Mirrors the state so two quick presses see the first one's move.
  const stateRef = useRef<MenuChangeState>(IDLE);
  const scopeRef = useRef(scope);
  const token = useRef(0);

  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    stateRef.current = IDLE;
    token.current += 1;
    // Drops the held state for good: it must not come back when the scope returns.
    setHeld({ scope, state: IDLE });
  }
  const state = held.scope === scope ? held.state : IDLE;
  const disabled = !enabled || stoppedAt === meRevision();

  useLayoutEffect(() => () => {
    stateRef.current = IDLE;
    token.current += 1;
    setHeldMenuReservationId(undefined);
  }, [scope]);

  const move = (next: MenuChangeState) => {
    stateRef.current = next;
    setHeldMenuReservationId(next.kind === "committing" || next.kind === "unknown" ? next.operation.reservationId : undefined);
    setHeld({ scope: scopeRef.current, state: next });
  };
  const fail = (error: unknown, reservationId: string) => {
    if (stopsEntry(error)) setStoppedAt(meRevision());
    const reason = rejectionReason(error);
    // The dialog stays on the picker for most of these, so the staff choose again from what is current.
    if (reason && READS_RESERVATIONS.has(reason)) void queryClient?.invalidateQueries({ queryKey: ["reservations"] });
    if (reason === "service_not_available") void queryClient?.invalidateQueries({ queryKey: ["settings"] });
    if (reason === "no_change") return move({ kind: "idle", notice: { text: "変更がありません", reservationId } });
    const text = (reason && MENU_MESSAGES.get(reason)) || actionErrorMessage(error);
    // Without `error`, or with `ends`, the dialog closes and the detail shows the sentence.
    move({ kind: "idle", notice: reason && ENDS_DIALOG.has(reason) ? { text, reservationId, error: true, ends: true } : { text, reservationId, error: true } });
  };

  const preview = async (reservation: MenuChangeTarget, serviceIds: string[]) => {
    const { version } = reservation;
    if (disabled || stateRef.current.kind !== "idle" || version === undefined) return;
    const mine = ++token.current;
    move({ kind: "previewing" });
    try {
      const response = await api.post<unknown>(path(reservation.id, "preview"), {
        contractVersion: CONTRACT, expectedVersion: version, serviceIds,
      }, { read: true });
      const result = previewOf(response, reservation.id, version);
      const fingerprintHash = await sha256Hex(result.previewFingerprint);
      if (token.current !== mine) return;
      move({ kind: "confirming", preview: result, reservation: { id: reservation.id, version }, serviceIds, fingerprintHash });
    } catch (error) {
      if (token.current === mine) fail(error, reservation.id);
    }
  };

  const confirm = () => {
    const current = stateRef.current;
    if (disabled || current.kind !== "confirming") return;
    const { reservation, serviceIds, preview: shown, fingerprintHash } = current;
    const operation: Operation = {
      reservationId: reservation.id,
      sentAt: performance.now(),
      body: {
        contractVersion: CONTRACT,
        expectedVersion: reservation.version,
        serviceIds,
        previewFingerprint: shown.previewFingerprint,
        idempotencyKey: `menu-v1:${crypto.randomUUID()}:${fingerprintHash}`,
      },
    };
    move({ kind: "committing", operation, preview: shown });
    void send(operation, false);
  };

  // The same key and body again; the server answers from the saved operation (contracts §3).
  const send = async (operation: Operation, check: boolean) => {
    const target = path(operation.reservationId, "commit");
    try {
      const response = await api.post<unknown>(check ? `${target}?mode=check` : target, operation.body);
      if (!isRecord(response) || response.ok !== true || response.contractVersion !== CONTRACT) {
        throw new ApiOutcomeUnknownError(new Error("Invalid menu change commit response"));
      }
      // A check that is not a replay says nothing about the first send.
      if (check && response.replayed !== true) throw new ApiOutcomeUnknownError(new Error("Check was not a replay"));
      void queryClient?.invalidateQueries({ queryKey: ["reservations"] });
      void queryClient?.invalidateQueries({ queryKey: ["customers"] });
      if (scopeRef.current === scope && holds(operation)) {
        move({ kind: "idle", notice: { text: "メニューを変更しました", reservationId: operation.reservationId } });
      }
    } catch (error) {
      if (scopeRef.current !== scope || !holds(operation)) return;
      if (rejectionReason(error) === "operation_not_applied") {
        fail(error, operation.reservationId);
      } else if (check || error instanceof ApiOutcomeUnknownError || (error instanceof ApiError && error.status >= 500)
        || rejectionReason(error) === "idempotency_in_progress") {
        // A write that may have landed is never retried or dropped; 5xx and a copy still in progress cannot say "not applied".
        if (stopsEntry(error)) setStoppedAt(meRevision());
        move({ kind: "unknown", operation, checking: false });
      } else {
        fail(error, operation.reservationId);
      }
    }
  };
  const holds = (operation: Operation) => {
    const current = stateRef.current;
    return (current.kind === "committing" || current.kind === "unknown") && current.operation === operation;
  };

  const expire = (operation: Operation) => {
    if (scopeRef.current !== scope || !holds(operation)) return;
    void queryClient?.invalidateQueries({ queryKey: ["reservations"] });
    move({ kind: "idle", notice: { text: "保存結果の確認期限が過ぎました。最新の予約情報をご確認ください。", reservationId: operation.reservationId } });
  };
  const expireFromTimer = useEffectEvent(expire);
  const heldOperation = state.kind === "unknown" ? state.operation : undefined;
  useEffect(() => {
    if (!heldOperation) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const checkDeadline = () => {
      clearTimeout(timer);
      const remaining = checkTimeLeft(heldOperation);
      if (remaining <= 0) expireFromTimer(heldOperation);
      else timer = setTimeout(checkDeadline, remaining);
    };
    checkDeadline();
    document.addEventListener("visibilitychange", checkDeadline);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkDeadline);
    };
  }, [heldOperation]);

  const check = () => {
    const current = stateRef.current;
    if (current.kind !== "unknown" || current.checking) return;
    if (checkTimeLeft(current.operation) <= 0) return expire(current.operation);
    move({ ...current, checking: true });
    void send(current.operation, true);
  };

  const cancel = () => {
    if (stateRef.current.kind === "confirming" || stateRef.current.kind === "previewing") {
      token.current += 1;
      move(IDLE);
    }
  };

  const dismiss = () => {
    const current = stateRef.current;
    if (current.kind === "idle" && current.notice) move(IDLE);
  };
  // As the time change's hook does: a choice not sent yet goes when the switch goes off (a late preview answer with it); a held key stays.
  const cancelFromEffect = useEffectEvent(cancel);
  useLayoutEffect(() => {
    if (disabled) cancelFromEffect();
  }, [disabled]);

  const holdsKey = state.kind === "committing" || state.kind === "unknown";
  if (disabled && !holdsKey && state.kind === "idle" && !state.notice) return undefined;
  let reservationId: string | undefined;
  if (state.kind === "unknown" || state.kind === "committing") reservationId = state.operation.reservationId;
  else if (state.kind === "idle") reservationId = state.notice?.reservationId;
  const change: ReservationMenuChange = {
    state, preview, confirm, cancel, dismiss,
    busy: holdsKey,
    pending: state.kind === "committing",
    phase: state.kind === "unknown" ? "idle" : state.kind,
    confirmation: state.kind === "confirming" || state.kind === "committing" ? state.preview : undefined,
    unknown: state.kind === "unknown" ? { checking: state.checking } : null,
    notice: state.kind === "idle" ? state.notice : undefined,
    reservationId,
    check: state.kind === "unknown" ? check : undefined,
  };
  return { disabled, change };
}
