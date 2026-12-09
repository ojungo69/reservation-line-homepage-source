import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api-client";
import { showErrorToast } from "@/lib/error-messages";
import { useAuth } from "@/hooks/use-auth";
import { loginScope } from "@/providers/auth-context";
import type {
  AdminPushSubscribeRequest,
  AdminPushTestResponse,
  AdminPushUnsubscribeRequest,
  MutationOkResponse,
} from "@/types/api";

const SW_PATH = "/admin/sw.js";
const SW_STARTUP_TIMEOUT_MS = 10_000;

/**
 * The VAPID public key travels as base64url text but `pushManager.subscribe`
 * wants raw bytes.
 */
const applicationServerKey = (base64Url: string): ArrayBuffer => {
  const padded = base64Url.padEnd(base64Url.length + ((4 - (base64Url.length % 4)) % 4), "=");
  const binary = atob(padded.replaceAll("-", "+").replaceAll("_", "/"));
  // atob yields Latin-1, so every char is a single code point — but codePointAt
  // is what does not silently split a surrogate pair if that ever stops holding.
  return Uint8Array.from(binary, (char) => char.codePointAt(0) ?? 0).buffer;
};

/**
 * Whether an existing subscription was made against the key we would use now.
 * Rotating the VAPID pair invalidates every subscription, and the browser keeps
 * handing back the stale one until something notices.
 */
const matchesServerKey = (subscription: PushSubscription, base64Url: string): boolean => {
  const applied = subscription.options?.applicationServerKey;
  // Not every browser exposes `options`; without it, assume the key is current
  // rather than dropping a working subscription.
  if (!applied) return true;
  const expected = new Uint8Array(applicationServerKey(base64Url));
  const actual = new Uint8Array(applied);
  return (
    expected.length === actual.length && expected.every((byte, i) => byte === actual[i])
  );
};

const pushSupported = () =>
  typeof navigator !== "undefined" &&
  "serviceWorker" in navigator &&
  typeof window !== "undefined" &&
  "PushManager" in window &&
  "Notification" in window;

/**
 * iOS only exposes Push to a web app launched from the home screen. Safari tabs
 * report the APIs as missing, but Chrome/Edge on iOS can report them present in
 * a normal tab and then fail at subscribe time — so the card also tells the user
 * about the home-screen requirement rather than relying on this alone.
 */
const isStandalone = () =>
  typeof window !== "undefined" &&
  (window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as { standalone?: boolean }).standalone === true);

/**
 * The home-screen requirement is an iOS one. A desktop browser subscribes fine
 * from a normal tab, so telling that user about the home screen would just be
 * confusing. iPadOS reports itself as MacIntel — the touch points are the tell.
 */
const isIOS = () =>
  typeof navigator !== "undefined" &&
  (/iP(hone|ad|od)/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

/**
 * Re-register the subscription this browser already has against whoever is
 * signed in NOW, and report the endpoint the server confirmed.
 *
 * A browser subscription outlives the admin session, so without this the shared
 * shop tablet keeps delivering to the row of the person who first enabled
 * notifications on it, and a row the server dropped (a 410 during an offline
 * spell) never comes back. Never prompts — the permission is already granted.
 *
 * Memoized per page load so the notifications page and the app shell, which both
 * want this, produce one request between them rather than one each.
 */
type ScopedReconciliation = {
  scopeKey: string;
  promise: Promise<string | null>;
};

let reconciliation: ScopedReconciliation | null = null;
let reconciliationQueue: Promise<unknown> = Promise.resolve();
let activePushScopeKey: string | null = null;

const reconciliationScopeKey = (
  user: Parameters<typeof loginScope>[0],
  vapidPublicKey: string,
) => `${loginScope(user)}|${vapidPublicKey}`;

const setConfirmedReconciliation = (scopeKey: string, endpoint: string | null) => {
  if (activePushScopeKey !== null && activePushScopeKey !== scopeKey) return;
  if (reconciliation && reconciliation.scopeKey !== scopeKey) return;
  reconciliation = { scopeKey, promise: Promise.resolve(endpoint) };
};

const enqueuePushWrite = <T,>(task: () => Promise<T>): Promise<T> => {
  const next = reconciliationQueue.catch(() => undefined).then(task);
  reconciliationQueue = next.catch(() => undefined);
  return next;
};

const reconcileSubscription = (
  scopeKey: string,
  vapidPublicKey: string,
): Promise<string | null> => {
  activePushScopeKey = scopeKey;
  if (!reconciliation || reconciliation.scopeKey !== scopeKey) {
    const entry: ScopedReconciliation = {
      scopeKey,
      promise: Promise.resolve(null),
    };
    entry.promise = enqueuePushWrite(async () => {
      if (reconciliation !== entry) {
        return null;
      }
      const registration = await navigator.serviceWorker.getRegistration(SW_PATH);
      const existing = await registration?.pushManager.getSubscription();
      if (!existing) return null;
      const json = existing.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return null;
      // A subscription made against a retired VAPID key can never be delivered
      // to. Report it as "not subscribed" so the button comes back and a fresh
      // subscribe replaces it.
      if (!matchesServerKey(existing, vapidPublicKey)) return null;
      if (reconciliation !== entry) {
        return null;
      }
      await api.post<MutationOkResponse>("/api/admin/notifications/push/subscriptions", {
        endpoint: json.endpoint,
        p256dh: json.keys.p256dh,
        auth: json.keys.auth,
      });
      return json.endpoint;
    }).catch((error: unknown) => {
      // 一時的な通信失敗を保持すると、再マウントしても同期を再試行できません。
      if (reconciliation === entry) reconciliation = null;
      throw error;
    });
    reconciliation = entry;
  }
  return reconciliation.promise;
};

/** Test seam: the memo above is per page load, which a test process is not. */
export const resetAdminPushReconciliationForTest = () => {
  reconciliation = null;
  reconciliationQueue = Promise.resolve();
  activePushScopeKey = null;
};

/**
 * Mount this app-wide. The rebind has to happen wherever the admin lands, not
 * only if they open the notifications page — on a shared device the row stays
 * bound to the previous admin until it runs, and the wrong store's alerts keep
 * arriving in the meantime.
 */
export function useAdminPushReconcile() {
  const { user, vapidPublicKey } = useAuth();
  const scopeKey = reconciliationScopeKey(user, vapidPublicKey);
  const supported = pushSupported();

  useLayoutEffect(() => {
    activePushScopeKey = scopeKey;
  }, [scopeKey]);

  useEffect(() => {
    if (!supported || vapidPublicKey === "") return;
    void reconcileSubscription(scopeKey, vapidPublicKey).catch(() => undefined);
  }, [supported, scopeKey, vapidPublicKey]);
}

export function useAdminPush() {
  const { user, vapidPublicKey } = useAuth();
  const scopeKey = reconciliationScopeKey(user, vapidPublicKey);
  const currentScopeRef = useRef(scopeKey);
  const supported = pushSupported();
  const configured = vapidPublicKey !== "";

  useLayoutEffect(() => {
    activePushScopeKey = scopeKey;
    currentScopeRef.current = scopeKey;
  }, [scopeKey]);

  const [permission, setPermission] = useState<NotificationPermission | "unsupported">(
    supported ? Notification.permission : "unsupported",
  );
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [isChecking, setIsChecking] = useState(supported);

  // Open the card in the right state after a reload. The endpoint comes from the
  // shared reconcile above, so the UI only claims "subscribed" once the SERVER
  // confirms the row — the browser object alone decides nothing.
  useEffect(() => {
    if (!supported) {
      setIsChecking(false);
      return;
    }
    setIsChecking(true);
    let cancelled = false;
    void reconcileSubscription(scopeKey, vapidPublicKey)
      .then((confirmed) => {
        if (!cancelled) setEndpoint(confirmed);
      })
      .catch(() => {
        if (!cancelled) setEndpoint(null);
      })
      .finally(() => {
        if (!cancelled) setIsChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [supported, scopeKey, vapidPublicKey]);

  const subscribeMutation = useMutation({
    mutationFn: (startedScope: string) =>
      enqueuePushWrite(async () => {
        if (currentScopeRef.current !== startedScope) {
          return { status: "stale" as const };
        }
        const registerAndActivate = async () => {
          const registration = await navigator.serviceWorker.register(SW_PATH);
          await navigator.serviceWorker.ready;
          return registration;
        };
        let startupTimer: ReturnType<typeof setTimeout> | undefined;
        // Registration and activation share one deadline so neither can hold the push write queue.
        const timeout = new Promise<never>((_, reject) => {
          startupTimer = setTimeout(() => reject(new Error("Service worker startup timed out")), SW_STARTUP_TIMEOUT_MS);
        });
        const registration = await Promise.race([registerAndActivate(), timeout])
          .finally(() => clearTimeout(startupTimer));
        let existing = await registration.pushManager.getSubscription();
        // The browser hands back a subscription made against a RETIRED VAPID key
        // forever unless it is explicitly dropped. Reusing it here would save the
        // stale keys and report success for a device that can never be delivered
        // to — the one case where this button silently does nothing.
        if (existing && !matchesServerKey(existing, vapidPublicKey)) {
          if (currentScopeRef.current !== startedScope) {
            return { status: "stale" as const };
          }
          await existing.unsubscribe();
          existing = null;
        }
        if (currentScopeRef.current !== startedScope) {
          return { status: "stale" as const };
        }
        const subscription =
          existing ??
          (await registration.pushManager.subscribe({
            // Required by every browser, and iOS additionally enforces it at
            // runtime: a push that shows no notification revokes the subscription.
            userVisibleOnly: true,
            applicationServerKey: applicationServerKey(vapidPublicKey),
          }));

        const json = subscription.toJSON();
        if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
          return { status: "missing" as const };
        }
        if (currentScopeRef.current !== startedScope) {
          return { status: "stale" as const };
        }
        const payload: AdminPushSubscribeRequest = {
          endpoint: json.endpoint,
          p256dh: json.keys.p256dh,
          auth: json.keys.auth,
        };
        await api.post<MutationOkResponse>("/api/admin/notifications/push/subscriptions", payload);
        return { status: "ok" as const, endpoint: json.endpoint };
      }),
    onError: (err) => showErrorToast(err, "通知の登録に失敗しました"),
  });

  const unsubscribeMutation = useMutation({
    mutationFn: ({ fallbackEndpoint, startedScope }: { fallbackEndpoint: string | null; startedScope: string }) =>
      enqueuePushWrite(async () => {
        if (currentScopeRef.current !== startedScope) return false;
        const registration = await navigator.serviceWorker.getRegistration(SW_PATH);
        if (currentScopeRef.current !== startedScope) return false;
        const subscription = await registration?.pushManager.getSubscription();
        if (currentScopeRef.current !== startedScope) return false;
        const target = subscription?.endpoint ?? fallbackEndpoint;
        if (target) {
          // Tell the server first: if the browser-side unsubscribe succeeded but
          // the row survived, this device would keep receiving pushes with no UI
          // left to turn them off. Keep both server + browser cleanup in the queue
          // so the next principal's reconcile cannot re-read a dying subscription.
          const payload: AdminPushUnsubscribeRequest = { endpoint: target };
          await api.post<MutationOkResponse>("/api/admin/notifications/push/unsubscribe", payload);
        }
        if (currentScopeRef.current !== startedScope) return false;
        await subscription?.unsubscribe();
        return true;
      }),
  });

  const testMutation = useMutation({
    mutationFn: (_startedScope: string) => api.post<AdminPushTestResponse>("/api/admin/notifications/push/test"),
    onSuccess: (result, startedScope) => {
      if (currentScopeRef.current !== startedScope) return;
      if (result.sent > 0) {
        toast.success("テスト通知を送信しました");
        return;
      }
      // Zero sent with devices registered is a delivery failure, not an empty
      // list — saying "no device registered" would send the user looking in the
      // wrong place.
      if (result.devices > 0) {
        toast.error("登録済みの端末に送信できませんでした");
        return;
      }
      toast.warning("この端末はまだ登録されていません");
      setConfirmedReconciliation(startedScope, null);
      setEndpoint(null);
    },
    onError: (err) => showErrorToast(err, "テスト通知の送信に失敗しました"),
  });

  const subscribe = useCallback(async () => {
    if (!supported || !configured) return;
    // Must run synchronously inside the click handler: iOS resolves
    // requestPermission() with "denied" — no error thrown — when it is not
    // triggered by a user gesture, and then refuses to prompt again for days.
    const granted = await Notification.requestPermission();
    setPermission(granted);
    if (granted !== "granted") {
      toast.error("通知が許可されませんでした");
      return;
    }

    try {
      const outcome = await subscribeMutation.mutateAsync(scopeKey);
      if (outcome.status === "missing") {
        toast.error("この端末の通知情報を取得できませんでした");
        return;
      }
      if (outcome.status !== "ok" || currentScopeRef.current !== scopeKey) return;
      setConfirmedReconciliation(scopeKey, outcome.endpoint);
      setEndpoint(outcome.endpoint);
      toast.success("この端末で通知を受け取ります");
    } catch {
      // The mutation's onError reports the failure.
    }
  }, [supported, configured, scopeKey, subscribeMutation]);

  const unsubscribe = useCallback(async () => {
    if (!supported) return;
    const startedScope = scopeKey;
    try {
      const unsubscribed = await unsubscribeMutation.mutateAsync({ fallbackEndpoint: endpoint, startedScope });
      if (!unsubscribed || currentScopeRef.current !== startedScope) return;
      setConfirmedReconciliation(startedScope, null);
      setEndpoint(null);
      toast.success("この端末の通知を停止しました");
    } catch (error) {
      if (currentScopeRef.current === startedScope) showErrorToast(error, "通知の解除に失敗しました");
    }
  }, [supported, scopeKey, endpoint, unsubscribeMutation]);

  return {
    supported,
    configured,
    needsHomeScreen: isIOS() && !isStandalone(),
    permission,
    isSubscribed: endpoint !== null,
    isChecking,
    isBusy: subscribeMutation.isPending || unsubscribeMutation.isPending,
    isTesting: testMutation.isPending,
    subscribe,
    unsubscribe,
    sendTest: () => testMutation.mutate(scopeKey),
  };
}
