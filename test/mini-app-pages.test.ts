import { readdirSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type { WorkerBindings } from "../src/bindings";
import { findMiniAppPage, miniAppHref } from "../src/customer/mini-app-pages";
import worker from "../src/index";
import { INSTANCE_CONFIG } from "../src/instance-config";

// Which addresses an entrance takes. The pages themselves need HTMLRewriter: test/mini-app-pages.worker.test.ts.

const MINI_APP = JSON.stringify({
  mini: { channelId: "2000000001", liffId: "2000000001-MiniTest", channelSecret: "mini-secret-value" },
  "mini-review": { channelId: "2000000002", liffId: "2000000002-MiniTest", channelSecret: "review-secret-value" }
});

describe("findMiniAppPage", () => {
  const find = (pathname: string) => {
    const found = findMiniAppPage(pathname, { LINE_CHANNEL_ID: "1000000001", LINE_MINI_APP_JSON: MINI_APP });
    return found && [found.entrance.name, found.page];
  };

  it.each([
    ["/mini", "mini", "/"],
    ["/mini/", "mini", "/"],
    ["/mini/customer/reservations", "mini", "/customer/reservations"],
    ["/mini/customer/reservations/", "mini", "/customer/reservations"],
    ["/mini/legal/tokusho", "mini", "/legal/tokusho"],
    ["/mini/source", "mini", "/source"],
    ["/mini-review/", "mini-review", "/"],
    ["/mini-review/legal/terms/", "mini-review", "/legal/terms"],
    ["/mini/api/public/my-reservations", "mini", undefined],
    ["/mini//", "mini", undefined],
    ["/mini/mini/", "mini", undefined],
    ["/mini/customer/reservations.js", "mini", undefined],
    ["/mini/customer%2Freservations", "mini", undefined]
  ])("reads %s as %s's page %s", (pathname, name, page) => {
    expect(find(pathname)).toEqual([name, page]);
  });

  it("knows every legal page", () => {
    for (const file of readdirSync("public/legal")) {
      const page = `/legal/${file.replace(".html", "")}`;
      expect(find(`/mini${page}`)).toEqual(["mini", page]);
    }
  });

  it.each(["/", "/customer/reservations", "/mini-other/", "/minimo", "/MINI/", "/admin/mini/", "/%6Dini/"])("leaves %s alone", (pathname) => {
    expect(find(pathname)).toBeUndefined();
  });

  it("does not read the setting for other addresses", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const env = { LINE_MINI_APP_JSON: "malformed" };
    expect(findMiniAppPage("/app.js", env)).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
    expect(findMiniAppPage("/mini/", env)).toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});

describe("miniAppHref", () => {
  it.each([
    ["/", "/mini/"],
    ["/?store=example", "/mini/?store=example"],
    ["/customer/reservations", "/mini/customer/reservations"],
    ["/legal/notice#minor-guardian", "/mini/legal/notice#minor-guardian"],
    ["/source", "/mini/source"]
  ])("puts the prefix onto %s", (href, expected) => {
    expect(miniAppHref(href, "mini")).toBe(expected);
  });

  it.each([
    "", "#reservation-form", "?store=example", "/app.js", "/customer/reservations.js", "/api/health", "/legal/", "legal/terms",
    "//legal/terms", "https://example.invalid/legal/terms", "https://line.me/ja/terms/policy/", "mailto:contact@example.invalid"
  ])("leaves %j as it is", (href) => {
    expect(miniAppHref(href, "mini")).toBe(href);
  });
});

describe("mini app addresses at the entrypoint", () => {
  const fetchPage = async (host: string, path: string, init: RequestInit = {}, overrides: Partial<WorkerBindings> = {}) => {
    const assets = { fetch: vi.fn(async (request: Request) => new Response(`${request.method} ${new URL(request.url).pathname}`)) };
    const response = await worker.fetch(
      new Request(`https://${host}${path}`, { ...init, headers: { host } }),
      { ENVIRONMENT: "production", LINE_CHANNEL_ID: "1000000001", LINE_MINI_APP_JSON: MINI_APP, ASSETS: assets, ...overrides } as unknown as WorkerBindings,
      { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext
    );
    return { response, assets };
  };

  it.each(["/mini/admin", "/mini/api/admin/me", "/mini/app.js", "/mini/unknown"])("answers 404 for %s without asking anyone", async (path) => {
    const { response, assets } = await fetchPage("reservation.test", path);
    expect(response.status).toBe(404);
    expect(assets.fetch).not.toHaveBeenCalled();
  });

  it("leaves other methods to the asset server, as before", async () => {
    const { response } = await fetchPage("reservation.test", "/mini/", { method: "POST" });
    expect(await response.text()).toBe("POST /mini/");
  });

  it.each([undefined, "", "malformed"])("leaves the address to the asset server when the setting is %j, as before", async (LINE_MINI_APP_JSON) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { response } = await fetchPage("reservation.test", "/mini/customer/reservations", {}, { LINE_MINI_APP_JSON });
    expect(await response.text()).toBe("GET /mini/customer/reservations");
    log.mockRestore();
  });

  it("opens no entrance on the admin host or on a machine-only host", async () => {
    const admin = await fetchPage(INSTANCE_CONFIG.adminHostname, "/mini/");
    expect(admin.response.status).toBe(301);
    expect(admin.response.headers.get("location")).toBe("/admin");
    for (const host of INSTANCE_CONFIG.machineOnlyHostnames) {
      const machine = await fetchPage(host, "/mini/");
      expect(machine.response.status).toBe(404);
      expect(machine.assets.fetch).not.toHaveBeenCalled();
    }
  });
});
