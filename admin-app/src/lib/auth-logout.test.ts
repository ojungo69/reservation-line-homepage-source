import { describe, it, expect, vi, afterEach } from "vitest";
import { ACCESS_LOGOUT_PATH, logout, relogin, reloginPath } from "./auth-logout";

const stubLocation = () => {
  const location = { href: "", pathname: "/admin/reservations", search: "?date=2026-12-23" };
  vi.stubGlobal("window", { location });
  return location;
};

describe("auth-logout", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("targets the Cloudflare Access logout endpoint", () => {
    // Guards against accidental path drift; a wrong path would silently no-op logout.
    expect(ACCESS_LOGOUT_PATH).toBe("/cdn-cgi/access/logout");
  });

  it("navigates the window to the Access logout endpoint", () => {
    const location = stubLocation();
    logout();
    expect(location.href).toBe("/cdn-cgi/access/logout");
  });

  it.each([
    [401, "/admin/reservations?date=2026-12-23"],
    [403, "/cdn-cgi/access/logout"],
  ])("signs in again after HTTP %s through %s", (status, path) => {
    const location = stubLocation();
    expect(reloginPath(status)).toBe(path);
    relogin(status);
    expect(location.href).toBe(path);
  });
});
