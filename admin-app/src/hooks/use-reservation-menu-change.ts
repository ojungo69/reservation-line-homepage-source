import { use, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { api, ApiError, ApiOutcomeUnknownError } from "@/lib/api-client";
import { actionErrorMessage } from "@/lib/error-messages";
import { sha256Hex } from "../../../src/crypto-utils";

const CONTRACT = "reservation-menu-change-v1";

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
type Notice = Readonly<{ text: string; error?: boolean }>;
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
  // Outcome not known: the key stays with the hook until T045 adds the check.
  | { kind: "unknown"; operation: Operation };
const IDLE: MenuChangeState = { kind: "idle" };

// What the detail reads of the hook (contract §5); the rest of the state belongs to the dialog.
export type ReservationMenuChange = Readonly<{
  state: MenuChangeState;
  preview: (reservation: MenuChangeTarget, serviceIds: string[]) => Promise<void>;
  confirm: () => void;
  cancel: () => void;
  // The key is held (sending, or an outcome not known): nothing else is written meanwhile.
  busy: boolean;
  // Only the send itself holds the detail open; a result not known may be left.
  pending: boolean;
  phase: "idle" | "previewing" | "confirming" | "committing";
  confirmation?: Readonly<{ before: MenuChangeSnapshot; after: MenuChangeSnapshot }>;
  unknown: Readonly<{ checking: boolean }> | null;
  notice?: Notice;
  // Absent until the result check exists (T045): the detail shows 確認する only with it.
  check?: () => void;
}>;

// A checked-in reservation reaches the detail as `confirmed`, so this is the whole rule.
export function canChangeReservationMenu(status: string) {
  return status === "pending_approval" || status === "confirmed";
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
  }
  const state = held.scope === scope ? held.state : IDLE;
  const disabled = !enabled || stoppedAt === meRevision();

  const move = (next: MenuChangeState) => {
    stateRef.current = next;
    setHeld({ scope: scopeRef.current, state: next });
  };
  const fail = (error: unknown) => {
    if (stopsEntry(error)) setStoppedAt(meRevision());
    move({ kind: "idle", notice: { text: actionErrorMessage(error), error: true } });
  };

  const preview = async (reservation: MenuChangeTarget, serviceIds: string[]) => {
    const { version } = reservation;
    if (disabled || stateRef.current.kind !== "idle" || version === undefined) return;
    const mine = ++token.current;
    move({ kind: "previewing" });
    try {
      const response = await api.post<unknown>(path(reservation.id, "preview"), {
        contractVersion: CONTRACT, expectedVersion: version, serviceIds,
      });
      const result = previewOf(response, reservation.id, version);
      const fingerprintHash = await sha256Hex(result.previewFingerprint);
      if (token.current !== mine) return;
      move({ kind: "confirming", preview: result, reservation: { id: reservation.id, version }, serviceIds, fingerprintHash });
    } catch (error) {
      if (token.current === mine) fail(error);
    }
  };

  const confirm = () => {
    const current = stateRef.current;
    if (current.kind !== "confirming") return;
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
    api.post<unknown>(path(reservation.id, "commit"), operation.body).then((response) => {
      if (!isRecord(response) || response.ok !== true || response.contractVersion !== CONTRACT) {
        throw new Error("Invalid menu change commit response");
      }
      void queryClient?.invalidateQueries({ queryKey: ["reservations"] });
      void queryClient?.invalidateQueries({ queryKey: ["customers"] });
      if (scopeRef.current === scope) move({ kind: "idle", notice: { text: "メニューを変更しました" } });
    }, (error: unknown) => {
      if (scopeRef.current !== scope) return;
      // A write that may have landed is never retried or dropped; 5xx cannot say "not applied".
      if (error instanceof ApiOutcomeUnknownError || (error instanceof ApiError && error.status >= 500)) {
        move({ kind: "unknown", operation });
      } else {
        fail(error);
      }
    });
  };

  const cancel = () => {
    if (stateRef.current.kind === "confirming" || stateRef.current.kind === "previewing") {
      token.current += 1;
      move(IDLE);
    }
  };

  const holdsKey = state.kind === "committing" || state.kind === "unknown";
  if (disabled && !holdsKey && state.kind === "idle" && !state.notice) return undefined;
  const change: ReservationMenuChange = {
    state, preview, confirm, cancel,
    busy: holdsKey,
    pending: state.kind === "committing",
    phase: state.kind === "unknown" ? "idle" : state.kind,
    confirmation: state.kind === "confirming" || state.kind === "committing" ? state.preview : undefined,
    unknown: state.kind === "unknown" ? { checking: false } : null,
    notice: state.kind === "idle" ? state.notice : undefined,
  };
  return { disabled, change };
}
