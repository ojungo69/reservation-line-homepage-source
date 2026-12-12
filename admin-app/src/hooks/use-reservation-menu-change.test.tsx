import { act, renderHook, waitFor } from "@testing-library/react";
import type { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, ApiOutcomeUnknownError } from "@/lib/api-client";
import { createTestQueryClient, createQueryWrapper } from "@/test-utils/query-client";
import type { Reservation } from "@/types/api";
import { canChangeReservationMenu, useReservationMenuChange } from "./use-reservation-menu-change";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  api,
}));

// Spec 011 contracts §3 and §5. The hook returns undefined (no menu change at all) or
// { disabled, change }; change.state is one of idle | previewing | confirming | committing | unknown.
const PREVIEW_PATH = "/api/admin/reservations/res-1/menu-change/preview";
const COMMIT_PATH = "/api/admin/reservations/res-1/menu-change/commit";
const CONTRACT = "reservation-menu-change-v1";
const FINGERPRINT = "0123456789abcdef".repeat(4);
// SHA-256 of the 64 characters above, taken with shasum (not by the code under test).
const FINGERPRINT_SHA256 = "a8ae6e6ee929abea3afcfc5258c8ccd6f85273e0d4626d26c7279f3250f77c8e";
const KEY_PATTERN = new RegExp(`^menu-v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:${FINGERPRINT_SHA256}$`);

const reservation = { id: "res-1", version: 3, storeId: "store-1", status: "confirmed" } as Reservation;
const SERVICE_IDS = ["service-cut", "service-color"];

const snapshot = (minutes: number, endAt: string) => ({
  services: [{ serviceId: "service-cut", name: "カット", durationMinutes: minutes - 5 }],
  treatmentMinutes: minutes - 5,
  occupancyMinutes: minutes,
  startAt: "2027-01-10T01:00:00.000Z",
  endAt,
});
const previewResponse = {
  ok: true,
  contractVersion: CONTRACT,
  reservationId: "res-1",
  version: 3,
  status: "confirmed",
  before: snapshot(65, "2027-01-10T02:05:00.000Z"),
  after: snapshot(95, "2027-01-10T02:35:00.000Z"),
  lockPlan: "rewrite",
  notificationPlan: { kind: "none", reason: "menu_change_not_notified" },
  calendarPlan: "enqueue_upsert",
  previewFingerprint: FINGERPRINT,
};
const commitResponse = {
  ok: true,
  contractVersion: CONTRACT,
  replayed: false,
  operationId: "op-1",
  change: { before: previewResponse.before, after: previewResponse.after, beforeVersion: 3, appliedVersion: 4 },
  reservation: {
    id: "res-1", version: 4, status: "confirmed", storeId: "store-1", resourceId: "resource-1",
    startAt: "2027-01-10T01:00:00.000Z", endAt: "2027-01-10T02:35:00.000Z", durationMinutes: 95,
  },
  effects: {
    notification: { kind: "none", reason: "menu_change_not_notified" },
    calendar: { kind: "enqueue_upsert", jobId: "job-1" },
    locks: { kind: "rewritten" },
  },
};

const rejection = (status: number, reason?: string) => new ApiError(status, reason ? { ok: false, reason } : {});
const sent = () => api.post.mock.calls as [string, Record<string, unknown>][];
const menuCalls = (suffix: string) => sent().filter(([path]) => path.endsWith(suffix));

function setup(enabled = true, client: QueryClient = createTestQueryClient()) {
  const view = renderHook(
    ({ on, scope }: { on: boolean; scope?: string }) => useReservationMenuChange({ scope: scope ?? "login-1", enabled: on }),
    { wrapper: createQueryWrapper(client), initialProps: { on: enabled } as { on: boolean; scope?: string } },
  );
  const menu = () => view.result.current!;
  return { ...view, client, menu, state: () => menu().change.state };
}
type Harness = ReturnType<typeof setup>;

async function previewIt(harness: Harness) {
  await act(async () => { await harness.menu().change.preview(reservation, SERVICE_IDS); });
}
async function confirmIt(harness: Harness) {
  await act(async () => { harness.menu().change.confirm(); });
}

beforeEach(() => {
  vi.clearAllMocks();
  api.post.mockImplementation(async (path: string) => {
    if (path === PREVIEW_PATH) return previewResponse;
    if (path === COMMIT_PATH) return commitResponse;
    throw new Error(`unexpected POST ${path}`);
  });
});

describe("canChangeReservationMenu", () => {
  it.each([
    ["pending_approval", true],
    ["confirmed", true],
    ["checked_in", true],
    ["completed", false],
    ["cancelled", false],
    ["no_show", false],
    ["", false],
  ])("%s -> %s", (status, expected) => {
    expect(canChangeReservationMenu(status)).toBe(expected);
  });
});

describe("useReservationMenuChange: switch", () => {
  it("returns nothing while the switch is off and no key is held", () => {
    const { result } = setup(false);
    expect(result.current).toBeUndefined();
  });

  it("returns an enabled entry while the switch is on", () => {
    const harness = setup(true);
    expect(harness.menu().disabled).toBe(false);
    expect(harness.state().kind).toBe("idle");
  });

  it("keeps the state of a held key, disabled, after the switch goes off", async () => {
    let finish!: (value: unknown) => void;
    api.post.mockImplementation((path: string) =>
      path === COMMIT_PATH ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve(previewResponse));
    const harness = setup(true);
    await previewIt(harness);
    await confirmIt(harness);
    expect(harness.state().kind).toBe("committing");

    harness.rerender({ on: false });
    expect(harness.menu().disabled).toBe(true);
    expect(harness.state().kind).toBe("committing");

    await act(async () => { finish(commitResponse); });
  });

  it("drops a confirmation that is on screen when the switch goes off, and sends nothing", async () => {
    const harness = setup(true);
    await previewIt(harness);
    expect(harness.state().kind).toBe("confirming");

    harness.rerender({ on: false });

    // Idle with no notice: the hook returns nothing at all.
    expect(harness.result.current).toBeUndefined();
    expect(menuCalls("/commit")).toHaveLength(0);
  });

  it("does not send a save for a confirmation shown before the switch went off", async () => {
    const harness = setup(true);
    await previewIt(harness);
    const shown = harness.menu().change;

    harness.rerender({ on: false });
    await act(async () => { shown.confirm(); });

    expect(menuCalls("/commit")).toHaveLength(0);
  });

  it("drops a preview that answers after the switch went off", async () => {
    let answer!: (value: unknown) => void;
    api.post.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const harness = setup(true);
    let pending!: Promise<void>;
    act(() => { pending = harness.menu().change.preview(reservation, SERVICE_IDS); });
    expect(harness.state().kind).toBe("previewing");

    harness.rerender({ on: false });
    await act(async () => { answer(previewResponse); await pending; });

    expect(harness.result.current).toBeUndefined();
    expect(menuCalls("/commit")).toHaveLength(0);
  });

  it("takes the entry back only after /me is read again once feature_disabled stopped it", async () => {
    api.post.mockRejectedValueOnce(rejection(404, "feature_disabled"));
    const harness = setup(true);
    await previewIt(harness);
    expect(harness.result.current === undefined || harness.result.current.disabled).toBe(true);

    act(() => { harness.client.setQueryData(["auth", "me"], { ok: true }); });
    harness.rerender({ on: true });
    expect(harness.menu().disabled).toBe(false);
    expect(harness.state().kind).toBe("idle");
  });
});

describe("useReservationMenuChange: preview, confirm, save", () => {
  it("previews with exactly the three fields of the contract and shows the confirmation", async () => {
    const harness = setup();
    await previewIt(harness);

    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(PREVIEW_PATH, { contractVersion: CONTRACT, expectedVersion: 3, serviceIds: SERVICE_IDS }, { read: true });
    const state = harness.state();
    expect(state.kind).toBe("confirming");
    expect(state).toMatchObject({ preview: { previewFingerprint: FINGERPRINT, lockPlan: "rewrite" } });
  });

  it("saves with the five fields of the contract, then reads reservations and customers again", async () => {
    const harness = setup();
    const invalidate = vi.spyOn(harness.client, "invalidateQueries");
    await previewIt(harness);
    await confirmIt(harness);

    await waitFor(() => expect(harness.state().kind).toBe("idle"));
    expect(menuCalls("/commit")).toHaveLength(1);
    const [path, body] = menuCalls("/commit")[0];
    expect(path).toBe(COMMIT_PATH);
    expect(Object.keys(body).sort()).toEqual(["contractVersion", "expectedVersion", "idempotencyKey", "previewFingerprint", "serviceIds"]);
    expect(body).toMatchObject({ contractVersion: CONTRACT, expectedVersion: 3, serviceIds: SERVICE_IDS, previewFingerprint: FINGERPRINT });
    expect(body.idempotencyKey).toMatch(KEY_PATTERN);
    expect(harness.state()).toMatchObject({ notice: { text: "メニューを変更しました" } });
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["reservations"] }));
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["customers"] }));
  });

  it("names the booking while its save is in flight, for the detail of another booking", async () => {
    let finish!: (value: unknown) => void;
    api.post.mockImplementation((path: string) =>
      path === COMMIT_PATH ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve(previewResponse));
    const harness = setup();
    await previewIt(harness);
    await confirmIt(harness);
    expect(harness.state().kind).toBe("committing");

    expect(harness.menu().change.reservationId).toBe("res-1");

    await act(async () => { finish(commitResponse); });
  });

  it("sends one save for two presses of 変更する", async () => {
    const harness = setup();
    await previewIt(harness);
    await act(async () => {
      harness.menu().change.confirm();
      harness.menu().change.confirm();
    });
    await waitFor(() => expect(harness.state().kind).toBe("idle"));
    expect(menuCalls("/commit")).toHaveLength(1);
  });

  it("makes a new key for each 変更する", async () => {
    const harness = setup();
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(harness.state().kind).toBe("idle"));
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(menuCalls("/commit")).toHaveLength(2));

    const [first, second] = menuCalls("/commit").map(([, body]) => body.idempotencyKey);
    expect(first).toMatch(KEY_PATTERN);
    expect(second).toMatch(KEY_PATTERN);
    expect(second).not.toBe(first);
  });

  it("sends nothing when the confirmation is cancelled", async () => {
    const harness = setup();
    await previewIt(harness);
    act(() => { harness.menu().change.cancel(); });
    await confirmIt(harness);
    expect(harness.state().kind).toBe("idle");
    expect(menuCalls("/commit")).toHaveLength(0);
  });

  it("dismiss clears the notice of a finished change, and only an idle one", async () => {
    const harness = setup();
    await previewIt(harness);
    expect(harness.menu().change.notice).toBeUndefined();
    act(() => { harness.menu().change.dismiss(); });
    expect(harness.state().kind).toBe("confirming");

    await confirmIt(harness);
    await waitFor(() => expect(harness.state()).toMatchObject({ kind: "idle", notice: { text: "メニューを変更しました" } }));
    act(() => { harness.menu().change.dismiss(); });

    expect(harness.state()).toEqual({ kind: "idle" });
    expect(harness.menu().change.notice).toBeUndefined();
  });

  it("does not send again with a new version after version_conflict", async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw rejection(409, "version_conflict");
    });
    const harness = setup();
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(harness.state()).toMatchObject({ kind: "idle", notice: { error: true } }));
    expect(api.post).toHaveBeenCalledTimes(2);
  });
});

// FR-010 and constitution VII: no failure sends the change to the old write routes.
describe("useReservationMenuChange: a failure stops the entry", () => {
  const noOtherRoute = () => {
    expect(sent().every(([path]) => path === PREVIEW_PATH || path === COMMIT_PATH)).toBe(true);
    for (const method of ["get", "put", "patch", "delete"] as const) expect(api[method]).not.toHaveBeenCalled();
  };
  const unavailable = [
    ["feature_disabled", () => rejection(404, "feature_disabled")],
    ["unsupported_contract", () => rejection(400, "unsupported_contract")],
    ["404 without a reason", () => rejection(404)],
    ["405 without a reason", () => rejection(405)],
  ] as const;

  it.each(unavailable)("preview %s: stopped, nothing else sent", async (_name, error) => {
    api.post.mockRejectedValue(error());
    const harness = setup();
    await previewIt(harness);
    await previewIt(harness).catch(() => undefined);

    // The second press never leaves: the stopped entry sends no further preview.
    expect(menuCalls("/preview")).toHaveLength(1);
    expect(harness.result.current === undefined || harness.result.current.disabled).toBe(true);
    expect(harness.result.current?.change.state.kind ?? "idle").toBe("idle");
    expect(menuCalls("/commit")).toHaveLength(0);
    noOtherRoute();
  });

  it.each(unavailable)("commit %s: stopped, nothing resent or sent elsewhere", async (_name, error) => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw error();
    });
    const harness = setup();
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(harness.menu().disabled).toBe(true));

    expect(menuCalls("/commit")).toHaveLength(1);
    expect(harness.state().kind).not.toBe("confirming");
    noOtherRoute();
  });

  it("commit whose outcome is unknown keeps the state and sends nothing by itself", async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw new ApiOutcomeUnknownError(new Error("network"));
    });
    const harness = setup();
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(harness.state().kind).not.toBe("committing"));
    expect(harness.state().kind).not.toBe("confirming");
    expect(menuCalls("/commit")).toHaveLength(1);
    noOtherRoute();
  });
});

// T043: an outcome not known keeps the key with the screen's hook (contracts §5, ADR 0001).
describe("useReservationMenuChange: an outcome not known", () => {
  const CHECK_PATH = `${COMMIT_PATH}?mode=check`;
  const DAY = 86_400_000;
  const checkCalls = () => menuCalls("?mode=check");
  const unknownThenCheck = (answer: () => unknown) => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      if (path === COMMIT_PATH) throw new ApiOutcomeUnknownError(new Error("network"));
      if (path === CHECK_PATH) return answer();
      throw new Error(`unexpected POST ${path}`);
    });
  };
  const unknownKey = async (harness: Harness) => {
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(harness.state().kind).toBe("unknown"));
  };
  const checkIt = async (harness: Harness) => {
    await act(async () => { harness.menu().change.check?.(); });
  };
  const sentKey = () => menuCalls("/commit")[0][1].idempotencyKey;
  let clock: ReturnType<typeof vi.spyOn> | undefined;
  afterEach(() => { clock?.mockRestore(); clock = undefined; });

  it("holds the state, offers the check, and sends nothing by itself", async () => {
    unknownThenCheck(() => commitResponse);
    const harness = setup();
    await unknownKey(harness);

    expect(harness.menu().change.unknown).toEqual({ checking: false });
    expect(harness.menu().change.busy).toBe(true);
    expect(harness.menu().change.pending).toBe(false);
    expect(typeof harness.menu().change.check).toBe("function");
    expect(menuCalls("/commit")).toHaveLength(1);
    expect(checkCalls()).toHaveLength(0);
  });

  it("dismiss never drops the key of an outcome not known", async () => {
    unknownThenCheck(() => commitResponse);
    const harness = setup();
    await unknownKey(harness);

    act(() => { harness.menu().change.dismiss(); });

    expect(harness.state().kind).toBe("unknown");
    expect(harness.menu().change.unknown).toEqual({ checking: false });
    expect(typeof harness.menu().change.check).toBe("function");
  });

  // Green before T045: pins what US1 already holds, so T045 cannot lose it.
  it("keeps the key when the dialog is closed or another reservation is opened", async () => {
    unknownThenCheck(() => commitResponse);
    const harness = setup();
    await unknownKey(harness);
    const before = harness.state();

    act(() => { harness.menu().change.cancel(); });
    await act(async () => { await harness.menu().change.preview({ id: "res-2", version: 1 }, ["service-cut"]); });

    expect(harness.state()).toBe(before);
    expect(harness.state()).toMatchObject({ kind: "unknown", operation: { reservationId: "res-1" } });
    expect(sent().filter(([path]) => path.includes("res-2"))).toHaveLength(0);
  });

  it("checks with the same key and the same body, once, and marks it checking meanwhile", async () => {
    let answer!: (value: unknown) => void;
    api.post.mockImplementation((path: string) => {
      if (path === PREVIEW_PATH) return Promise.resolve(previewResponse);
      if (path === COMMIT_PATH) return Promise.reject(new ApiOutcomeUnknownError(new Error("network")));
      return new Promise((resolve) => { answer = resolve; });
    });
    const harness = setup();
    await unknownKey(harness);
    const body = menuCalls("/commit")[0][1];

    await checkIt(harness);
    await checkIt(harness);
    expect(checkCalls()).toHaveLength(1);
    expect(checkCalls()[0]).toEqual([CHECK_PATH, body]);
    expect(harness.menu().change.unknown).toEqual({ checking: true });
    expect(menuCalls("/commit")).toHaveLength(1);

    await act(async () => { answer({ ...commitResponse, replayed: true }); });
  });

  it("a saved result ends it: reads reservations and customers again and drops the key", async () => {
    unknownThenCheck(() => ({ ...commitResponse, replayed: true }));
    const harness = setup();
    const invalidate = vi.spyOn(harness.client, "invalidateQueries");
    await unknownKey(harness);
    const firstKey = sentKey();

    await checkIt(harness);
    await waitFor(() => expect(harness.state().kind).toBe("idle"));
    expect(harness.menu().change.unknown).toBeNull();
    expect(harness.menu().change.busy).toBe(false);
    expect(harness.state()).toMatchObject({ notice: { text: expect.any(String) } });
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["reservations"] }));
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["customers"] }));

    api.post.mockImplementation(async (path: string) => (path === PREVIEW_PATH ? previewResponse : commitResponse));
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(menuCalls("/commit")).toHaveLength(2));
    expect(menuCalls("/commit")[1][1].idempotencyKey).not.toBe(firstKey);
  });

  it("operation_not_applied ends it with an error notice and drops the key", async () => {
    unknownThenCheck(() => { throw rejection(409, "operation_not_applied"); });
    const harness = setup();
    await unknownKey(harness);
    const firstKey = sentKey();

    await checkIt(harness);
    await waitFor(() => expect(harness.state().kind).toBe("idle"));
    expect(harness.menu().change.unknown).toBeNull();
    expect(harness.state()).toMatchObject({ notice: { error: true } });
    expect(checkCalls()).toHaveLength(1);

    api.post.mockImplementation(async (path: string) => (path === PREVIEW_PATH ? previewResponse : commitResponse));
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(menuCalls("/commit")).toHaveLength(2));
    expect(menuCalls("/commit")[1][1].idempotencyKey).not.toBe(firstKey);
  });

  // The same key already in progress on the server: the first copy may still land, so the key stays (ADR 0001, as 008's table).
  it("a first save answered idempotency_in_progress keeps the outcome unknown and checks with the same key", async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw rejection(409, "idempotency_in_progress");
    });
    const harness = setup();
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(harness.state().kind).toBe("unknown"));
    const body = menuCalls("/commit")[0][1];
    expect(harness.state()).toMatchObject({ kind: "unknown", operation: { body } });
    expect(harness.menu().change.busy).toBe(true);

    api.post.mockImplementation(async () => commitResponse);
    await checkIt(harness);
    await waitFor(() => expect(menuCalls("?mode=check")).toHaveLength(1));
    expect(menuCalls("?mode=check")[0][1]).toEqual(body);
  });

  it.each([
    ["idempotency_in_progress", () => { throw rejection(409, "idempotency_in_progress"); }],
    ["feature_disabled", () => { throw rejection(404, "feature_disabled"); }],
    ["a 500", () => { throw rejection(500, "write_failed"); }],
    ["a network failure", () => { throw new ApiOutcomeUnknownError(new Error("network")); }],
    ["a check that is not a replay", () => ({ ...commitResponse, replayed: false })],
  ])("%s keeps the outcome unknown, the key and the check, and checks again with the same key", async (_name, answer) => {
    unknownThenCheck(answer);
    const harness = setup();
    await unknownKey(harness);
    const body = menuCalls("/commit")[0][1];

    await checkIt(harness);
    await waitFor(() => expect(harness.menu().change.unknown).toEqual({ checking: false }));
    expect(harness.state()).toMatchObject({ kind: "unknown", operation: { body } });
    expect(harness.menu().change.busy).toBe(true);
    expect(typeof harness.menu().change.check).toBe("function");

    await checkIt(harness);
    expect(checkCalls()).toHaveLength(2);
    expect(checkCalls()[1]).toEqual([CHECK_PATH, body]);
    expect(menuCalls("/commit")).toHaveLength(1);
  });

  it("is still held, and still checkable, after the switch goes off", async () => {
    unknownThenCheck(() => ({ ...commitResponse, replayed: true }));
    const harness = setup();
    await unknownKey(harness);

    harness.rerender({ on: false });
    expect(harness.menu().disabled).toBe(true);
    expect(harness.state().kind).toBe("unknown");
    expect(typeof harness.menu().change.check).toBe("function");

    await checkIt(harness);
    expect(checkCalls()).toHaveLength(1);
    await waitFor(() => expect(harness.state().kind).toBe("idle"));
  });

  it("throws the key away 24 hours after the send, when the screen is shown again, and sends nothing", async () => {
    clock = vi.spyOn(performance, "now").mockReturnValue(5_000);
    unknownThenCheck(() => commitResponse);
    const harness = setup();
    await unknownKey(harness);

    clock.mockReturnValue(5_000 + DAY - 1_000);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(harness.state().kind).toBe("unknown");

    clock.mockReturnValue(5_000 + DAY + 1_000);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(harness.state()).toMatchObject({ kind: "idle", notice: { text: expect.any(String) } });
    expect(harness.menu().change.unknown).toBeNull();
    expect(harness.menu().change.busy).toBe(false);
    expect(menuCalls("/commit")).toHaveLength(1);
    expect(checkCalls()).toHaveLength(0);

    // The entry is usable again.
    await previewIt(harness);
    expect(harness.state().kind).toBe("confirming");
  });

  it("sends no check once the 24 hours are over", async () => {
    clock = vi.spyOn(performance, "now").mockReturnValue(5_000);
    unknownThenCheck(() => commitResponse);
    const harness = setup();
    await unknownKey(harness);

    clock.mockReturnValue(5_000 + DAY + 1_000);
    await checkIt(harness);
    expect(checkCalls()).toHaveLength(0);
    expect(harness.state().kind).toBe("idle");
    expect(harness.menu().change.unknown).toBeNull();
  });

  // A2: the detail shows what the hook holds only on the booking it belongs to, so the hook says which that is.
  it("says which reservation the unknown outcome and the notices belong to", async () => {
    unknownThenCheck(() => ({ ...commitResponse, replayed: true }));
    const harness = setup();
    await unknownKey(harness);
    expect(harness.menu().change.reservationId).toBe("res-1");

    await checkIt(harness);
    await waitFor(() => expect(harness.state().kind).toBe("idle"));
    expect(harness.menu().change.notice).toMatchObject({ text: expect.any(String), reservationId: "res-1" });
    expect(harness.menu().change.reservationId).toBe("res-1");
  });

  it("says which reservation a refused preview belongs to", async () => {
    api.post.mockRejectedValueOnce(rejection(409, "slot_unavailable"));
    const harness = setup();
    await act(async () => { await harness.menu().change.preview({ id: "res-2", version: 1 }, SERVICE_IDS); });
    expect(harness.menu().change.notice).toMatchObject({ error: true });
    expect(harness.menu().change.reservationId).toBe("res-2");
  });

  // A10: a check that answers after the key expired must not undo a newer save.
  it("a check answered after the key expired and a new save began leaves the new save committing", async () => {
    clock = vi.spyOn(performance, "now").mockReturnValue(5_000);
    let answerCheck!: (value: unknown) => void;
    let commits = 0;
    api.post.mockImplementation((path: string) => {
      if (path === PREVIEW_PATH) return Promise.resolve(previewResponse);
      if (path === CHECK_PATH) return new Promise((resolve) => { answerCheck = resolve; });
      if (path === COMMIT_PATH) {
        commits += 1;
        return commits === 1 ? Promise.reject(new ApiOutcomeUnknownError(new Error("network"))) : new Promise(() => {});
      }
      throw new Error(`unexpected POST ${path}`);
    });
    const harness = setup();
    await unknownKey(harness);
    await checkIt(harness);
    expect(checkCalls()).toHaveLength(1);

    clock.mockReturnValue(5_000 + DAY + 1_000);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(harness.state().kind).toBe("idle");
    await previewIt(harness);
    await confirmIt(harness);
    expect(harness.state().kind).toBe("committing");

    const invalidate = vi.spyOn(harness.client, "invalidateQueries");
    await act(async () => { answerCheck({ ...commitResponse, replayed: true }); });
    expect(harness.state().kind).toBe("committing");
    expect(harness.menu().change.busy).toBe(true);
    // The late answer still tells the screen to read again.
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["reservations"] }));
  });

  it("throws the key away when the login scope changes, and does not bring it back", async () => {
    unknownThenCheck(() => commitResponse);
    const harness = setup();
    await unknownKey(harness);

    harness.rerender({ on: true, scope: "login-2" });
    expect(harness.state().kind).toBe("idle");
    expect(harness.menu().change.unknown).toBeNull();
    expect(harness.menu().change.busy).toBe(false);

    harness.rerender({ on: true, scope: "login-1" });
    expect(harness.state().kind).toBe("idle");
    expect(harness.menu().change.unknown).toBeNull();
    expect(checkCalls()).toHaveLength(0);
  });
});

// T067 (contracts §4 and §5): what a failed save does to the screen. The hook reads the reservations again when
// the booking itself has moved, and says so in the words of the table. Nothing is sent again or to an older route.
describe("useReservationMenuChange: a failure after the save (T067)", () => {
  const failedSave = async (error: unknown) => {
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw error;
    });
    const harness = setup();
    const invalidate = vi.spyOn(harness.client, "invalidateQueries");
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(harness.state().kind).toBe("idle"));
    return { harness, invalidate };
  };
  const readsReservations = (invalidate: { mock: { calls: unknown[][] } }) =>
    invalidate.mock.calls.some(([filter]) => JSON.stringify((filter as { queryKey?: unknown } | undefined)?.queryKey) === '["reservations"]');
  const nothingResentOrSentElsewhere = () => {
    expect(sent().map(([path]) => path)).toEqual([PREVIEW_PATH, COMMIT_PATH]);
    for (const method of ["get", "put", "patch", "delete"] as const) expect(api[method]).not.toHaveBeenCalled();
  };

  // Red before T067: the shared table has no sentence for it, so the notice says 操作に失敗しました.
  it("operation_not_applied from the save has its own notice, not the generic one", async () => {
    const { harness } = await failedSave(rejection(409, "operation_not_applied"));
    expect(harness.state()).toMatchObject({
      kind: "idle",
      notice: { text: "保存されていません。この変更はこの後も保存されません。", error: true },
    });
  });

  // Red before T067: only the check read the reservations again for this reason.
  it("operation_not_applied from the save reads the reservations again, drops the key and sends nothing again", async () => {
    const { harness, invalidate } = await failedSave(rejection(409, "operation_not_applied"));
    expect(readsReservations(invalidate)).toBe(true);
    expect(harness.menu().change.unknown).toBeNull();
    expect(harness.menu().change.busy).toBe(false);
    nothingResentOrSentElsewhere();

    // The key is gone: the next save makes a new one.
    const firstKey = menuCalls("/commit")[0][1].idempotencyKey;
    api.post.mockImplementation(async (path: string) => (path === PREVIEW_PATH ? previewResponse : commitResponse));
    await previewIt(harness);
    await confirmIt(harness);
    await waitFor(() => expect(menuCalls("/commit")).toHaveLength(2));
    expect(menuCalls("/commit")[1][1].idempotencyKey).not.toBe(firstKey);
  });

  // Red before T067: nothing reads the reservations again for these two.
  it.each([
    ["invalid_transition", 409, "この操作は現在の状態では実行できません"],
    ["not_found", 404, "対象が見つかりません"],
  ])("%s from the save reads the reservations again and says it in the shared words", async (reason, status, text) => {
    const { harness, invalidate } = await failedSave(rejection(status, reason));
    expect(readsReservations(invalidate)).toBe(true);
    expect(harness.state()).toMatchObject({ kind: "idle", notice: { text, error: true, ends: true } });
    expect(harness.menu().disabled).toBe(false);
    nothingResentOrSentElsewhere();
  });

  // Green before T067: the table says forbidden needs no new read.
  it("forbidden from the save says it in the shared words and reads nothing again", async () => {
    const { harness, invalidate } = await failedSave(rejection(403, "forbidden"));
    expect(harness.state()).toMatchObject({ kind: "idle", notice: { text: "権限がありません", error: true, ends: true } });
    expect(readsReservations(invalidate)).toBe(false);
    nothingResentOrSentElsewhere();
  });
});

// T073 (contracts §5, ADR 0001 invariant 5): the key goes at exactly 24 hours by the timer alone. No
// visibilitychange is sent here, so only the setTimeout the hook sets can end it.
describe("useReservationMenuChange: the 24 hours by the timer alone (T073)", () => {
  const DAY = 86_400_000;
  afterEach(() => { vi.useRealTimers(); });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  // Green before T073: pins the timer the hook already sets.
  it("keeps the key until 24 hours less 1 ms and drops it at exactly 24 hours", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    api.post.mockImplementation(async (path: string) => {
      if (path === PREVIEW_PATH) return previewResponse;
      throw new ApiOutcomeUnknownError(new Error("network"));
    });
    const harness = setup();
    const invalidate = vi.spyOn(harness.client, "invalidateQueries");
    await previewIt(harness);
    await confirmIt(harness);
    await advance(0);
    expect(harness.state().kind).toBe("unknown");

    await advance(DAY - 1_000); // 23:59:59
    expect(harness.state().kind).toBe("unknown");
    await advance(999); // 23:59:59.999
    expect(harness.state().kind).toBe("unknown");
    expect(harness.menu().change.busy).toBe(true);

    await advance(1); // 24:00:00.000
    expect(harness.state()).toMatchObject({
      kind: "idle",
      notice: { text: "保存結果の確認期限が過ぎました。最新の予約情報をご確認ください。" },
    });
    expect(harness.menu().change.unknown).toBeNull();
    expect(harness.menu().change.busy).toBe(false);
    expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["reservations"] }));
    expect(menuCalls("/commit")).toHaveLength(1);
    expect(menuCalls("?mode=check")).toHaveLength(0);
  });
});
