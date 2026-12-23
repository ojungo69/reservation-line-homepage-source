import { describe, it, expect, vi, afterEach } from "vitest";
import { ACCESS_LOGOUT_PATH, logout, relogin, reloginPath } from "./auth-logout";

const stubLocation = () => {
  const location = { href: "" };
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
    [401, "/admin/"],
    [403, "/cdn-cgi/access/logout"],
  ])("signs in again after HTTP %s through %s", (status, path) => {
    expect(reloginPath(status)).toBe(path);
    const location = stubLocation();
    relogin(status);
    expect(location.href).toBe(path);
  });
});
