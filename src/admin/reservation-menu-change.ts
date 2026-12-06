import { isObject } from "../routes/shared";

export const MENU_CHANGE_CONTRACT = "reservation-menu-change-v1";

export type MenuChangePreviewRequest = {
  contractVersion: typeof MENU_CHANGE_CONTRACT;
  expectedVersion: number;
  serviceIds: string[];
};

export type MenuChangeCommitRequest = MenuChangePreviewRequest & {
  idempotencyKey: string;
  previewFingerprint: string;
};

type ParseFailure = { ok: false; reason: "invalid_request" | "unsupported_contract" };

// Anchored: `$` without the m flag does not match before a trailing newline.
const MENU_IDEMPOTENCY_KEY = /^menu-v1:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:[0-9a-f]{64}$/;
const PREVIEW_FINGERPRINT = /^[0-9a-f]{64}$/;
const INVALID = { ok: false, reason: "invalid_request" } as const;

// Shape first, contract version last, as the reschedule reader does. Pure: no DB or env.
export function parseMenuChangePreviewRequest(
  body: unknown
): { ok: true; request: MenuChangePreviewRequest } | ParseFailure {
  if (!isObject(body) || Object.keys(body).length !== 3) return INVALID;
  const { contractVersion, expectedVersion, serviceIds } = body;
  if (
    typeof contractVersion !== "string" ||
    typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
    !Array.isArray(serviceIds) || serviceIds.length < 1 || serviceIds.length > 12 ||
    !serviceIds.every((id) => typeof id === "string" && id.length >= 1 && id.length <= 128) ||
    new Set(serviceIds).size !== serviceIds.length
  ) return INVALID;
  if (contractVersion !== MENU_CHANGE_CONTRACT) return { ok: false, reason: "unsupported_contract" };
  return { ok: true, request: { contractVersion, expectedVersion, serviceIds: serviceIds as string[] } };
}

export function parseMenuChangeCommitRequest(
  body: unknown
): { ok: true; request: MenuChangeCommitRequest } | ParseFailure {
  if (!isObject(body) || Object.keys(body).length !== 5) return INVALID;
  const { idempotencyKey, previewFingerprint, ...preview } = body;
  if (
    typeof idempotencyKey !== "string" || !MENU_IDEMPOTENCY_KEY.test(idempotencyKey) ||
    typeof previewFingerprint !== "string" || !PREVIEW_FINGERPRINT.test(previewFingerprint)
  ) return INVALID;
  const parsed = parseMenuChangePreviewRequest(preview);
  if (!parsed.ok) return parsed;
  return { ok: true, request: { ...parsed.request, idempotencyKey, previewFingerprint } };
}

// `?mode=check` asks for a read-only check; any other value is rejected.
export function parseMenuChangeMode(
  mode: string | undefined
): { ok: true; check: boolean } | { ok: false; reason: "invalid_request" } {
  if (mode === undefined) return { ok: true, check: false };
  return mode === "check" ? { ok: true, check: true } : INVALID;
}
