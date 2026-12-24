import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@/lib/api-client";
import { relogin, reloginPath } from "@/lib/auth-logout";
import { isSessionExpired } from "@/lib/error-messages";
import { trackAuthMeFetch } from "@/lib/calendar-switch-state";
import { Button } from "@/components/ui/button";
import { AuthContext, type AuthUser } from "@/providers/auth-context";

type MeResponse = {
  ok: true;
  admin: AuthUser;
  /** Absent on older deployments — treated as "push not configured". */
  vapidPublicKey?: string;
  /** Absent on older deployments — treated as off. */
  calendarV2?: boolean;
  /** Absent on older deployments — treated as off. */
  calendarV2DirectManipulation?: boolean;
  /** Absent on older deployments — treated as off. */
  menuChange?: boolean;
};

/** The status with which the login was last refused, whatever screen asked, until any read works again. */
function useRefusedLogin(): number | null {
  const cache = useQueryClient().getQueryCache();
  const [status, setStatus] = useState<number | null>(null);
  useEffect(() => cache.subscribe((event) => {
    if (event.type !== "updated") return;
    if (event.action.type === "success" && !event.action.manual) setStatus(null);
    if (event.action.type === "error" && isSessionExpired(event.action.error)) setStatus(event.action.error.status);
  }), [cache]);
  return status;
}

export function AuthProvider({ children }: Readonly<{ children: ReactNode }>) {
  const queryClient = useQueryClient();
  const { data, isPending, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["auth", "me"],
    queryFn: ({ signal }) => trackAuthMeFetch(queryClient, () => api.get<MeResponse>("/api/admin/me", { signal }), signal),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const refused = useRefusedLogin();

  const user = data?.ok ? data.admin : undefined;
  const isPrivileged = user?.role === "owner" || user?.role === "system_admin";
  const vapidPublicKey = data?.ok ? (data.vapidPublicKey ?? "") : "";
  const calendarV2 = data?.ok && data.calendarV2 === true;
  const calendarV2DirectManipulation = calendarV2 && data?.calendarV2DirectManipulation === true;
  const menuChange = data?.ok && data.menuChange === true;

  const contextValue = useMemo(
    () =>
      user
        ? {
            user,
            isPrivileged,
            vapidPublicKey,
            calendarV2,
            calendarV2DirectManipulation,
            menuChange,
          }
        : null,
    [user, isPrivileged, vapidPublicKey, calendarV2, calendarV2DirectManipulation, menuChange],
  );

  if (isPending) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="h-8 w-48 animate-pulse rounded bg-muted" />
      </div>
    );
  }

  const authError = error instanceof ApiError && (error.status === 401 || error.status === 403);
  if (!contextValue || (isError && authError)) {
    return (
      <div className="flex h-screen items-center justify-center">
        <div className="max-w-sm space-y-4 p-4 text-center" role="alert">
          <h1 className="text-lg font-semibold">{authError ? "ログイン・権限を確認してください" : "接続できませんでした"}</h1>
          <p className="text-muted-foreground">
            {authError
              ? "ログインの有効期限、または管理者アカウントの権限を確認してください。"
              : "通信またはサーバーの問題で管理画面を読み込めません。時間をおいて再取得してください。"}
          </p>
          <div className="flex justify-center gap-2">
            <Button onClick={() => { void refetch(); }} disabled={isFetching}>再取得</Button>
            {authError && <Button asChild variant="outline"><a href={reloginPath(error.status)}>再ログイン</a></Button>}
          </div>
        </div>
      </div>
    );
  }

  return (
    <AuthContext value={contextValue}>
      {refused && <div className="flex flex-wrap items-center justify-center gap-2 border-b p-2 text-sm" role="alert">
        <p>ログインの有効期限が切れた可能性があります。再ログインすると、入力中の内容は消えます。</p>
        <Button size="sm" variant="outline" onClick={() => relogin(refused)}>再ログイン</Button>
      </div>}
      {isError && <div className="flex items-center justify-center gap-2 border-b p-2 text-sm" role="alert">
        <p>ログイン状態の更新に失敗しました。入力内容は保持されています。</p>
        <Button size="sm" variant="outline" onClick={() => { void refetch(); }} disabled={isFetching}>再取得</Button>
      </div>}
      {children}
    </AuthContext>
  );
}
