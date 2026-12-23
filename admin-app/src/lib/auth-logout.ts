// Cloudflare Access session-logout endpoint. Hitting this path clears the
// CF_Authorization cookie at the edge (handled by Access before the Worker),
// so the next admin request re-prompts for login. Used by the account menu's
// ログアウト item. Kept as a named constant so the path is covered by a unit
// test and cannot silently drift (a wrong path would silently no-op logout).
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

export function logout(): void {
  window.location.href = ACCESS_LOGOUT_PATH;
}

// A 401 means Access no longer takes this login, so its cookie is gone or expired. The logout endpoint then
// stops at "No Access cookie found" with no way on; asking for this page again is what brings up the login
// page, and Access comes back here afterwards. On a 403 Access still takes the login and the Worker refuses
// it (the account, or its token check), so log out to start a fresh login.
export function reloginPath(status: number): string {
  const { pathname, search } = window.location;
  return status === 401 ? pathname + search : ACCESS_LOGOUT_PATH;
}

export function relogin(status: number): void {
  window.location.href = reloginPath(status);
}
