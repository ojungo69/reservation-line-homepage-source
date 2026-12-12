import type { PropsWithChildren } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient as createClient } from "@/test-utils/query-client";
import { mocks } from "@/test-utils/hook-mocks";
import {
  resetAdminPushReconciliationForTest,
  useAdminPush,
  useAdminPushReconcile,
} from "./use-admin-push";
import { AuthContext, type AuthContextValue, type AuthUser } from "@/providers/auth-context";

// 65 bytes of the right shape (0x04 + 64), built rather than pasted: the hook
// only base64url-decodes it, and a random-looking literal reads as live key
// material to a secret scanner.
const VAPID = btoa(String.fromCharCode(4, ...Array.from({ length: 64 }, (_, i) => i)))
  .replaceAll("+", "-")
  .replaceAll("/", "_")
  .replace(/=+$/, "");

const authValue = (
  vapidPublicKey: string,
  user: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null },
): AuthContextValue => ({
  user,
  isPrivileged: user.role === "owner" || user.role === "system_admin",
  vapidPublicKey,
});

const createWrapper = (vapidPublicKey: string, user?: AuthUser) => {
  const client = createClient();
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(vapidPublicKey, user)}>{children}</AuthContext>
      </QueryClientProvider>
    );
  };
};

/** Minimal stand-ins for the browser push APIs jsdom does not implement. */
const installPushApis = (options: { permission: NotificationPermission; endpoint?: string; ready?: Promise<unknown> }) => {
  const subscription = {
    endpoint: options.endpoint ?? "https://web.push.apple.com/QAAAAA_hook_test",
    toJSON: () => ({
      endpoint: options.endpoint ?? "https://web.push.apple.com/QAAAAA_hook_test",
      keys: { p256dh: "p256dh-value", auth: "auth-value" },
    }),
    unsubscribe: vi.fn(async () => true),
  };
  const registration = {
    pushManager: {
      getSubscription: vi.fn<() => Promise<unknown>>(async () => null),
      subscribe: vi.fn(async () => subscription),
    },
  };
  const requestPermission = vi.fn(async () => options.permission);

  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  vi.stubGlobal("PushManager", class {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration),
      ready: options.ready ?? Promise.resolve(registration),
    },
  });

  return { registration, requestPermission, subscription };
};

const removePushApis = () => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
};

describe("useAdminPush", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    removePushApis();
    // The reconcile is memoized per page load; a test process is many.
    resetAdminPushReconciliationForTest();
  });

  it("reports the feature as unavailable when the browser has no push APIs", async () => {
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(result.current.supported).toBe(false);

    await act(async () => {
      await result.current.subscribe();
    });
    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  // Without a key the SPA cannot build a subscription at all, so the card has to
  // stay off rather than prompting the user for a permission it cannot use.
  it("stays off when the deployment has no VAPID public key", async () => {
    installPushApis({ permission: "granted" });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper("") });

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(result.current.configured).toBe(false);

    await act(async () => {
      await result.current.subscribe();
    });
    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  it("does not register the device when the user declines the permission prompt", async () => {
    const { requestPermission } = installPushApis({ permission: "denied" });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    await act(async () => {
      await result.current.subscribe();
    });

    expect(requestPermission).toHaveBeenCalled();
    expect(mocks.api.post).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalled();
  });

  it("registers the device once permission is granted", async () => {
    installPushApis({ permission: "granted" });
    mocks.api.post.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    await act(async () => {
      await result.current.subscribe();
    });

    expect(mocks.api.post).toHaveBeenCalledWith("/api/admin/notifications/push/subscriptions", {
      endpoint: "https://web.push.apple.com/QAAAAA_hook_test",
      p256dh: "p256dh-value",
      auth: "auth-value",
    });
    await waitFor(() => expect(result.current.isSubscribed).toBe(true));
  });

  it.each(["registration", "activation"])("releases the queue for the next account when service worker %s stalls", async (phase) => {
    const { registration, subscription } = installPushApis({
      permission: "granted",
      ready: phase === "activation" ? new Promise<never>(() => {}) : undefined,
    });
    if (phase === "registration") {
      vi.mocked(navigator.serviceWorker.register).mockImplementationOnce(() => new Promise<never>(() => {}));
    }
    mocks.api.post.mockResolvedValue({ ok: true });
    const first = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });
    await waitFor(() => expect(first.result.current.isChecking).toBe(false));

    vi.useFakeTimers();
    try {
      await act(async () => {
        void first.result.current.subscribe();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(navigator.serviceWorker.register).toHaveBeenCalledTimes(1);

      registration.pushManager.getSubscription.mockResolvedValue(subscription);
      const staff: AuthUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
      const next = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID, staff) });
      await act(async () => { await vi.advanceTimersByTimeAsync(9_999); });
      expect(next.result.current.isChecking).toBe(true);
      expect(mocks.api.post).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(mocks.showErrorToast).toHaveBeenCalledWith(expect.any(Error), "通知の登録に失敗しました");
      expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
      expect(next.result.current.isChecking).toBe(false);
      expect(next.result.current.isSubscribed).toBe(true);
      expect(mocks.api.post).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["subscribe", "通知の登録に失敗しました"],
    ["unsubscribe", "通知の解除に失敗しました"],
  ] as const)("shows one error toast when %s fails", async (operation, message) => {
    const { showErrorToast } = await vi.importActual<typeof import("@/lib/error-messages")>("@/lib/error-messages");
    const { registration, subscription } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });
    await waitFor(() => expect(result.current.isSubscribed).toBe(true));

    mocks.api.post.mockRejectedValueOnce(new Error("Request failed"));
    mocks.showErrorToast.mockImplementation(showErrorToast);
    try {
      await act(async () => { await result.current[operation](); });
      expect(mocks.toast.error).toHaveBeenCalledExactlyOnceWith(message);
    } finally {
      mocks.showErrorToast.mockReset();
    }
  });

  // A browser subscription outlives the admin session. Without this the shared
  // shop tablet keeps delivering to whoever enabled notifications on it first,
  // and a row the server dropped never comes back.
  it("re-registers an existing subscription against the admin signed in now", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });

    await waitFor(() =>
      expect(mocks.api.post).toHaveBeenCalledWith("/api/admin/notifications/push/subscriptions", {
        endpoint: subscription.endpoint,
        p256dh: "p256dh-value",
        auth: "auth-value",
      }),
    );
    expect(result.current.isSubscribed).toBe(true);
  });

  it("retries a failed reconciliation on a later mount and reuses the confirmed subscription", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    mocks.api.post
      .mockRejectedValueOnce(new Error("一時的な通信エラー"))
      .mockResolvedValue({ ok: true });
    const renderPushHooks = () =>
      renderHook(
        () => {
          useAdminPushReconcile();
          return useAdminPush();
        },
        { wrapper: createWrapper(VAPID) },
      );

    const first = renderPushHooks();
    await waitFor(() => expect(first.result.current.isChecking).toBe(false));
    expect(first.result.current.isSubscribed).toBe(false);
    expect(mocks.api.post).toHaveBeenCalledTimes(1);
    first.unmount();

    const retry = renderPushHooks();
    await waitFor(() => expect(retry.result.current.isChecking).toBe(false));
    expect(mocks.api.post).toHaveBeenCalledTimes(2);
    expect(retry.result.current.isSubscribed).toBe(true);
    retry.unmount();

    const confirmed = renderPushHooks();
    await waitFor(() => expect(confirmed.result.current.isChecking).toBe(false));
    expect(confirmed.result.current.isSubscribed).toBe(true);
    expect(mocks.api.post).toHaveBeenCalledTimes(2);
  });

  // Rotating the VAPID pair invalidates every subscription, but the browser goes
  // on handing back the stale one. Reporting it as subscribed would leave the
  // user with a device that can never be delivered to and no button to fix it.
  it("treats a subscription made against a retired key as not subscribed", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    const retired = new Uint8Array(65).fill(9).buffer;
    registration.pushManager.getSubscription.mockResolvedValue({
      ...subscription,
      options: { applicationServerKey: retired },
    });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(result.current.isSubscribed).toBe(false);
    expect(mocks.api.post).not.toHaveBeenCalled();
  });

  // "0 sent" has two very different causes and the button exists to tell them
  // apart: nothing registered vs. registered and failing.
  it("distinguishes an empty device list from a failed delivery", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true, devices: 2, sent: 0 });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });

    await waitFor(() => expect(result.current.isSubscribed).toBe(true));
    await act(async () => {
      result.current.sendTest();
    });
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());

    mocks.api.post.mockResolvedValue({ ok: true, devices: 0, sent: 0 });
    await act(async () => {
      result.current.sendTest();
    });
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalled());
  });

  // Server first: a browser-side unsubscribe that leaves the row behind would
  // keep this device buzzing with no UI left to turn it off.
  it("tells the server before unsubscribing in the browser", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });
    const { result } = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });

    await waitFor(() => expect(result.current.isSubscribed).toBe(true));
    await act(async () => {
      await result.current.unsubscribe();
    });

    expect(mocks.api.post).toHaveBeenCalledWith("/api/admin/notifications/push/unsubscribe", {
      endpoint: subscription.endpoint,
    });
    expect(subscription.unsubscribe).toHaveBeenCalled();
  });

  it("reconciles again when the signed-in principal changes without a full page reload", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });
    const client = createClient();
    const staffUser: AuthUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
    let currentUser: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(VAPID, currentUser)}>{children}</AuthContext>
      </QueryClientProvider>
    );

    const { rerender } = renderHook(() => useAdminPushReconcile(), { wrapper: Wrapper });
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(1));

    currentUser = staffUser;
    rerender();
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(2));
  });

  it("keeps cached subscription state aligned across subscribe and unsubscribe remounts", async () => {
    const { registration } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(null);
    mocks.api.post.mockResolvedValue({ ok: true });

    const first = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });
    await waitFor(() => expect(first.result.current.isChecking).toBe(false));
    expect(first.result.current.isSubscribed).toBe(false);

    await act(async () => {
      await first.result.current.subscribe();
    });
    expect(first.result.current.isSubscribed).toBe(true);
    first.unmount();

    const afterSubscribe = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });
    await waitFor(() => expect(afterSubscribe.result.current.isChecking).toBe(false));
    expect(afterSubscribe.result.current.isSubscribed).toBe(true);

    await act(async () => {
      await afterSubscribe.result.current.unsubscribe();
    });
    expect(afterSubscribe.result.current.isSubscribed).toBe(false);
    afterSubscribe.unmount();

    const afterUnsubscribe = renderHook(() => useAdminPush(), { wrapper: createWrapper(VAPID) });
    await waitFor(() => expect(afterUnsubscribe.result.current.isChecking).toBe(false));
    expect(afterUnsubscribe.result.current.isSubscribed).toBe(false);
  });

  it("serializes reconciliation writes across login switches so the latest principal always lands last", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    let resolveFirst: () => void = () => {};
    let postCall = 0;
    mocks.api.post.mockImplementation(async () => {
      postCall += 1;
      if (postCall === 1) {
        await new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { ok: true };
    });

    const client = createClient();
    const staffUser: AuthUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
    let currentUser: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(VAPID, currentUser)}>{children}</AuthContext>
      </QueryClientProvider>
    );

    const { rerender } = renderHook(() => useAdminPushReconcile(), { wrapper: Wrapper });
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(1));

    // Switch principal while the first reconcile POST is still in flight.
    currentUser = staffUser;
    rerender();
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.api.post).toHaveBeenCalledTimes(1);

    resolveFirst();
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(2));
  });

  it("does not deadlock when principal changes before getSubscription resolves and ignores late subscribe from the old principal", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    let resolveSub: ((sub: unknown) => void) | undefined;
    registration.pushManager.getSubscription
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSub = resolve; }))
      .mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });

    const client = createClient();
    const staffUser: AuthUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
    let currentUser: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(VAPID, currentUser)}>{children}</AuthContext>
      </QueryClientProvider>
    );

    const { result, rerender } = renderHook(() => useAdminPush(), { wrapper: Wrapper });
    await waitFor(() => expect(resolveSub).toBeTypeOf("function"));

    // Switch principal while the first reconcile is still waiting on getSubscription().
    currentUser = staffUser;
    rerender();
    resolveSub?.(subscription);

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(result.current.isSubscribed).toBe(true);
    expect(mocks.api.post).toHaveBeenCalledTimes(1);

    // Late manual subscribe from the old principal must not overwrite the newer principal's scope.
    resetAdminPushReconciliationForTest();
    registration.pushManager.getSubscription.mockResolvedValueOnce(null).mockResolvedValue(subscription);
    currentUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const staleHook = renderHook(() => useAdminPush(), { wrapper: Wrapper });
    await waitFor(() => expect(staleHook.result.current.isChecking).toBe(false));

    let resolveManualPost: () => void = () => {};
    mocks.api.post.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveManualPost = resolve; }),
    );
    let manualPromise: Promise<void>;
    await act(async () => {
      manualPromise = staleHook.result.current.subscribe();
    });
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(2));

    currentUser = staffUser;
    staleHook.rerender();
    // The new scope has committed and its reconciliation is queued behind the POST.
    await waitFor(() => expect(staleHook.result.current.isChecking).toBe(true));
    await act(async () => {
      resolveManualPost();
      await manualPromise;
    });

    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(staleHook.result.current.isChecking).toBe(false));
    expect(staleHook.result.current.isSubscribed).toBe(true);
    expect(mocks.toast.success).not.toHaveBeenCalledWith("この端末で通知を受け取ります");
  });

  it("does not create a browser subscription when the account changes before getSubscription resolves", async () => {
    const { registration } = installPushApis({ permission: "granted" });
    const { getSubscription, subscribe } = registration.pushManager;
    const client = createClient();
    let currentUser: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(VAPID, currentUser)}>{children}</AuthContext>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useAdminPush(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.isChecking).toBe(false));

    let resolveSubscription: () => void = () => {};
    getSubscription.mockImplementationOnce(() =>
      new Promise((resolve) => { resolveSubscription = () => resolve(null); }),
    );
    let manualPromise: Promise<void>;
    await act(async () => {
      manualPromise = result.current.subscribe();
    });
    await waitFor(() => expect(getSubscription).toHaveBeenCalledTimes(2));

    currentUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
    rerender();
    await waitFor(() => expect(result.current.isChecking).toBe(true));
    await act(async () => {
      resolveSubscription();
      await manualPromise;
    });

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(subscribe).not.toHaveBeenCalled();
    expect(mocks.api.post).not.toHaveBeenCalled();
    expect(result.current.isSubscribed).toBe(false);
  });

  it.each(["the queue", "getSubscription"] as const)("cancels unsubscribe when the account changes while waiting on %s", async (stage) => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    const { getSubscription } = registration.pushManager;
    getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });

    let release: () => void = () => {};
    if (stage === "the queue") {
      mocks.api.post.mockImplementationOnce(() =>
        new Promise((resolve) => { release = () => resolve({ ok: true }); }),
      );
    }

    const client = createClient();
    let currentUser: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(VAPID, currentUser)}>{children}</AuthContext>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useAdminPush(), { wrapper: Wrapper });
    if (stage === "the queue") {
      await waitFor(() => expect(mocks.api.post).toHaveBeenCalledTimes(1));
    } else {
      await waitFor(() => expect(result.current.isSubscribed).toBe(true));
      getSubscription.mockImplementationOnce(() =>
        new Promise((resolve) => { release = () => resolve(subscription); }),
      );
    }

    let unsubscribe: Promise<void>;
    await act(async () => { unsubscribe = result.current.unsubscribe(); });
    await waitFor(() => expect(result.current.isBusy).toBe(true));
    const readsBeforeSwitch = stage === "the queue" ? 1 : 2;
    await waitFor(() => expect(getSubscription).toHaveBeenCalledTimes(readsBeforeSwitch));

    currentUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
    rerender();
    await act(async () => {
      release();
      await unsubscribe;
    });

    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(mocks.api.post.mock.calls.map(([url]) => url)).toEqual([
      "/api/admin/notifications/push/subscriptions",
      "/api/admin/notifications/push/subscriptions",
    ]);
    expect(getSubscription).toHaveBeenCalledTimes(readsBeforeSwitch + 1);
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
    expect(result.current.isSubscribed).toBe(true);
  });

  it("finishes browser unsubscribe before reconciling after an account switch during the POST", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    const { getSubscription } = registration.pushManager;
    getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });

    let finishBrowserUnsubscribe: () => void = () => {};
    subscription.unsubscribe.mockReturnValue(new Promise<boolean>((resolve) => {
      finishBrowserUnsubscribe = () => {
        getSubscription.mockResolvedValue(null);
        resolve(true);
      };
    }));

    const client = createClient();
    let currentUser: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(VAPID, currentUser)}>{children}</AuthContext>
      </QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useAdminPush(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.isSubscribed).toBe(true));

    let finishPost: () => void = () => {};
    mocks.api.post.mockReturnValueOnce(new Promise((resolve) => {
      finishPost = () => resolve({ ok: true });
    }));
    let unsubscribe: Promise<void>;
    await act(async () => { unsubscribe = result.current.unsubscribe(); });
    await waitFor(() => expect(mocks.api.post).toHaveBeenCalledWith(
      "/api/admin/notifications/push/unsubscribe", { endpoint: subscription.endpoint },
    ));

    currentUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
    rerender();
    expect(result.current.isChecking).toBe(true);
    expect(subscription.unsubscribe).not.toHaveBeenCalled();

    await act(async () => { finishPost(); });
    expect(subscription.unsubscribe).toHaveBeenCalledOnce();
    expect(getSubscription).toHaveBeenCalledTimes(2);

    await act(async () => {
      finishBrowserUnsubscribe();
      await unsubscribe;
    });
    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(getSubscription).toHaveBeenCalledTimes(3);
    expect(mocks.api.post).toHaveBeenCalledTimes(2);
    expect(result.current.isSubscribed).toBe(false);
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it("holds the next principal's reconciliation until browser subscription.unsubscribe resolves", async () => {
    const { subscription, registration } = installPushApis({ permission: "granted" });
    let resolveBrowserUnsub: () => void = () => {};
    subscription.unsubscribe.mockImplementation(
      () => new Promise<boolean>((resolve) => { resolveBrowserUnsub = () => resolve(true); }),
    );
    registration.pushManager.getSubscription.mockResolvedValue(subscription);
    mocks.api.post.mockResolvedValue({ ok: true });

    const client = createClient();
    const staffUser: AuthUser = { email: "staff@example.com", role: "staff", staffMemberId: "sm-1", storeId: "st-1" };
    let currentUser: AuthUser = { email: "owner@example.com", role: "owner", staffMemberId: null, storeId: null };
    const Wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={client}>
        <AuthContext value={authValue(VAPID, currentUser)}>{children}</AuthContext>
      </QueryClientProvider>
    );

    const { result, rerender } = renderHook(() => useAdminPush(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current.isSubscribed).toBe(true));

    const getSubCallsBefore = registration.pushManager.getSubscription.mock.calls.length;
    const unsubPromise = act(async () => {
      await result.current.unsubscribe();
    });
    await waitFor(() => expect(subscription.unsubscribe).toHaveBeenCalledTimes(1));

    // Switch principal while browser unsubscribe is still finishing.
    currentUser = staffUser;
    rerender();
    await act(async () => {
      await Promise.resolve();
    });
    // Next principal's reconcile must not inspect getSubscription until browser unsubscribe completes.
    expect(registration.pushManager.getSubscription.mock.calls.length).toBe(getSubCallsBefore + 1);

    registration.pushManager.getSubscription.mockResolvedValue(null);
    resolveBrowserUnsub();
    await unsubPromise;
    await waitFor(() => expect(result.current.isChecking).toBe(false));
    expect(result.current.isSubscribed).toBe(false);
  });
});
