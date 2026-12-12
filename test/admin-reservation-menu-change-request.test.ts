import { describe, expect, it } from "vitest";

import {
  parseMenuChangeCommitRequest,
  parseMenuChangeMode,
  parseMenuChangePreviewRequest,
} from "../src/admin/reservation-menu-change";

const CONTRACT = "reservation-menu-change-v1";
const FINGERPRINT = "a".repeat(64);
const KEY = `menu-v1:0b9f3a52-1c4d-4e8a-9f60-2d7c5e1a8b34:${"b".repeat(64)}`;
const PREVIEW = { contractVersion: CONTRACT, expectedVersion: 3, serviceIds: ["svc-a", "svc-b"] };
const COMMIT = { ...PREVIEW, idempotencyKey: KEY, previewFingerprint: FINGERPRINT };

const invalid = { ok: false, reason: "invalid_request" };

// The readers take only the parsed body (no DB, no env), so a bad request cannot reach the DB.
describe("menu change request reader: preview", () => {
  it("accepts exactly the three fields and returns them", () => {
    expect(parseMenuChangePreviewRequest(PREVIEW)).toEqual({ ok: true, request: PREVIEW });
  });

  it("is synchronous and takes the body only", () => {
    const result = parseMenuChangePreviewRequest(PREVIEW);
    expect(result).not.toBeInstanceOf(Promise);
    expect(parseMenuChangePreviewRequest).toHaveLength(1);
  });

  it("rejects a non-object body", () => {
    for (const body of [null, undefined, "x", 1, [], [PREVIEW]]) {
      expect(parseMenuChangePreviewRequest(body)).toEqual(invalid);
    }
  });

  it("rejects a fourth field instead of dropping it", () => {
    for (const extra of ["storeId", "resourceId", "durationMinutes", "endAt", "notify", "mode"]) {
      expect(parseMenuChangePreviewRequest({ ...PREVIEW, [extra]: "x" })).toEqual(invalid);
    }
  });

  it("rejects a missing field", () => {
    for (const key of Object.keys(PREVIEW)) {
      const { [key]: _omitted, ...rest } = PREVIEW as Record<string, unknown>;
      expect(parseMenuChangePreviewRequest(rest)).toEqual(invalid);
      expect(parseMenuChangePreviewRequest({ ...rest, other: 1 })).toEqual(invalid);
    }
  });

  it("rejects an expectedVersion that is not a positive safe integer", () => {
    for (const expectedVersion of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "3", null]) {
      expect(parseMenuChangePreviewRequest({ ...PREVIEW, expectedVersion })).toEqual(invalid);
    }
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, expectedVersion: Number.MAX_SAFE_INTEGER })).toMatchObject({ ok: true });
  });

  it("accepts 1 to 12 service ids and rejects 0 and 13", () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `svc-${i}`);
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ids(1) })).toMatchObject({ ok: true });
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ids(12) })).toMatchObject({ ok: true });
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ids(0) })).toEqual(invalid);
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ids(13) })).toEqual(invalid);
  });

  it("rejects duplicate service ids", () => {
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ["svc-a", "svc-b", "svc-a"] })).toEqual(invalid);
  });

  it("keeps the order of service ids", () => {
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ["svc-b", "svc-a"] })).toEqual({
      ok: true,
      request: { ...PREVIEW, serviceIds: ["svc-b", "svc-a"] },
    });
  });

  it("rejects an empty string, a 129 character string and non-string elements", () => {
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ["svc-a", ""] })).toEqual(invalid);
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ["x".repeat(128)] })).toMatchObject({ ok: true });
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ["x".repeat(129)] })).toEqual(invalid);
    for (const element of [1, null, undefined, {}, ["svc-a"], true]) {
      // Never dropped silently: the whole request is invalid.
      expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds: ["svc-a", element] })).toEqual(invalid);
    }
  });

  it("rejects serviceIds that is not an array", () => {
    for (const serviceIds of ["svc-a", { 0: "svc-a" }, null, undefined, 1]) {
      expect(parseMenuChangePreviewRequest({ ...PREVIEW, serviceIds })).toEqual(invalid);
    }
  });

  it("rejects a contractVersion that is not a string as invalid_request", () => {
    for (const contractVersion of [1, null, undefined, {}]) {
      expect(parseMenuChangePreviewRequest({ ...PREVIEW, contractVersion })).toEqual(invalid);
    }
  });

  it("reports another contract identifier as unsupported_contract", () => {
    for (const contractVersion of ["calendar-interactions-v1", "reservation-menu-change-v2", "", "v1"]) {
      expect(parseMenuChangePreviewRequest({ ...PREVIEW, contractVersion })).toEqual({ ok: false, reason: "unsupported_contract" });
    }
  });

  it("reports a malformed shape as invalid_request even when the contract differs", () => {
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, contractVersion: "other", serviceIds: [] })).toEqual(invalid);
    expect(parseMenuChangePreviewRequest({ ...PREVIEW, contractVersion: "other", extra: 1 })).toEqual(invalid);
  });
});

describe("menu change request reader: commit", () => {
  it("accepts exactly the five fields and returns them", () => {
    expect(parseMenuChangeCommitRequest(COMMIT)).toEqual({ ok: true, request: COMMIT });
    expect(parseMenuChangeCommitRequest).toHaveLength(1);
  });

  it("rejects a preview-shaped body and a sixth field", () => {
    expect(parseMenuChangeCommitRequest(PREVIEW)).toEqual(invalid);
    expect(parseMenuChangeCommitRequest({ ...COMMIT, mode: "check" })).toEqual(invalid);
    expect(parseMenuChangeCommitRequest({ ...COMMIT, storeId: "s" })).toEqual(invalid);
  });

  it("rejects a missing field", () => {
    for (const key of Object.keys(COMMIT)) {
      const { [key]: _omitted, ...rest } = COMMIT as Record<string, unknown>;
      expect(parseMenuChangeCommitRequest(rest)).toEqual(invalid);
      expect(parseMenuChangeCommitRequest({ ...rest, other: 1 })).toEqual(invalid);
    }
  });

  it("applies the preview rules to the shared fields", () => {
    expect(parseMenuChangeCommitRequest({ ...COMMIT, expectedVersion: 0 })).toEqual(invalid);
    expect(parseMenuChangeCommitRequest({ ...COMMIT, serviceIds: [] })).toEqual(invalid);
    expect(parseMenuChangeCommitRequest({ ...COMMIT, serviceIds: ["a", "a"] })).toEqual(invalid);
    expect(parseMenuChangeCommitRequest({ ...COMMIT, serviceIds: ["a", 1] })).toEqual(invalid);
  });

  it("accepts upper and lower case hex in the key UUID", () => {
    const upper = `menu-v1:0B9F3A52-1C4D-4E8A-9F60-2D7C5E1A8B34:${"c".repeat(64)}`;
    expect(parseMenuChangeCommitRequest({ ...COMMIT, idempotencyKey: upper })).toMatchObject({ ok: true });
  });

  it("rejects idempotency keys of the wrong shape", () => {
    const uuid = "0b9f3a52-1c4d-4e8a-9f60-2d7c5e1a8b34";
    const bad = [
      "",
      42,
      null,
      undefined,
      `calendar-v1:${uuid}:${"b".repeat(64)}`, // 008 prefix
      `menu-v2:${uuid}:${"b".repeat(64)}`,
      `menu-v1:${uuid}:${"b".repeat(63)}`,
      `menu-v1:${uuid}:${"b".repeat(65)}`,
      `menu-v1:${uuid}:${"B".repeat(64)}`, // digest is lower case only
      `menu-v1:${uuid}:${"g".repeat(64)}`,
      `menu-v1:not-a-uuid:${"b".repeat(64)}`,
      `menu-v1:${uuid.slice(1)}:${"b".repeat(64)}`,
      `menu-v1:${uuid}`,
      ` menu-v1:${uuid}:${"b".repeat(64)}`,
      `menu-v1:${uuid}:${"b".repeat(64)}\n`,
      `menu-v1:${uuid}:${"b".repeat(64)}:x`,
    ];
    for (const idempotencyKey of bad) {
      expect(parseMenuChangeCommitRequest({ ...COMMIT, idempotencyKey })).toEqual(invalid);
    }
  });

  it("rejects fingerprints of the wrong shape", () => {
    for (const previewFingerprint of ["", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), `${"a".repeat(64)}\n`, 1, null, undefined]) {
      expect(parseMenuChangeCommitRequest({ ...COMMIT, previewFingerprint })).toEqual(invalid);
    }
  });

  it("reports another contract identifier as unsupported_contract after the shape is valid", () => {
    expect(parseMenuChangeCommitRequest({ ...COMMIT, contractVersion: "reservation-menu-change-v2" })).toEqual({
      ok: false,
      reason: "unsupported_contract",
    });
    expect(parseMenuChangeCommitRequest({ ...COMMIT, contractVersion: "calendar-interactions-v1", previewFingerprint: "x" })).toEqual(invalid);
  });
});

describe("menu change request reader: mode", () => {
  it("accepts no mode as a normal commit and check as a reconcile", () => {
    expect(parseMenuChangeMode(undefined)).toEqual({ ok: true, check: false });
    expect(parseMenuChangeMode("check")).toEqual({ ok: true, check: true });
  });

  it("rejects every other mode", () => {
    for (const mode of ["", "Check", "CHECK", "check ", "commit", "preview", "0", "true"]) {
      expect(parseMenuChangeMode(mode)).toEqual(invalid);
    }
  });
});
