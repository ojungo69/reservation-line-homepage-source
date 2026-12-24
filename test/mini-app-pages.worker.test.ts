import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { WorkerBindings } from "../src/bindings";
import { toMiniAppPage } from "../src/customer/mini-app-pages";
import worker from "../src/index";

// The pages of a mini app entrance, made from the real files by the real asset server and HTMLRewriter.

const PAGES = [
  "/", "/customer/reservations", "/legal/terms", "/legal/notice", "/legal/cancellation", "/legal/privacy", "/legal/tokusho", "/source"
];
const LIFF_ID = "2000000001-MiniTest";
const MINI_APP = JSON.stringify({
  mini: { channelId: "2000000001", liffId: LIFF_ID, channelSecret: "mini-secret-value" },
  "mini-review": { channelId: "2000000002", liffId: "2000000002-MiniTest", channelSecret: "review-secret-value" }
});

const open = (path: string, init: RequestInit = {}, setting: { LINE_MINI_APP_JSON?: string } = { LINE_MINI_APP_JSON: MINI_APP }) =>
  worker.fetch(
    new Request(`https://reservation.test${path}`, { redirect: "manual", ...init }) as Parameters<typeof worker.fetch>[0],
    { ...env, LINE_CHANNEL_ID: "1000000001", LINE_LIFF_ID: "1000000001-LiffTest", ...setting } as unknown as WorkerBindings,
    createExecutionContext()
  );
const present = (path: string, init?: RequestInit) => open(path, init, {});

const META = /<meta name="line-liff-id"[^>]*>/g;
const links = (html: string) => [...html.matchAll(/<a\s[^>]*?href="([^"]*)"/g)].map(([, href]) => href);
const isPage = (href: string) => PAGES.includes(href.split("#")[0]);
const headersOf = (response: Response) =>
  Object.fromEntries([...response.headers].map(([name, value]) => [name, value.replace(/'nonce-[0-9a-f]{32}'/, "'nonce'")]));

describe("mini app pages", () => {
  it.each(PAGES)("serves %s as the present page with its own LIFF ID and links", async (path) => {
    const [before, page] = await Promise.all([present(path), open(`/mini${path}`)]);
    expect(page.status).toBe(200);
    const [beforeHtml, html] = await Promise.all([before.text(), page.text()]);

    // Its LIFF ID is the only one in the page, also where the present page carries the present one.
    expect(html.match(META)).toEqual([`<meta name="line-liff-id" content="${LIFF_ID}" data-mini-app />`]);
    expect(links(beforeHtml).some(isPage)).toBe(true);
    expect(links(html)).toEqual(links(beforeHtml).map((href) => (isPage(href) ? `/mini${href}` : href)));
    // Take those two changes back, and nothing else differs.
    expect(html.replace(META, "").replaceAll('href="/mini/', 'href="/')).toBe(beforeHtml.replace(META, ""));

    // The ETag names the asset server's file, which is not this page.
    const { etag: _etag, ...headers } = headersOf(before);
    expect(headersOf(page)).toEqual(headers);
  });

  it("drops the length of the present page, which HTMLRewriter would keep", async () => {
    const present = new Response("<head></head>", { headers: { "Content-Length": "13", "Content-Type": "text/html" } });
    const page = toMiniAppPage(present, { name: "mini", channelId: "2000000001", liffId: LIFF_ID });
    expect(page.headers.has("content-length")).toBe(false);
    expect(await page.text()).toContain(LIFF_ID);
  });

  it("gives each entrance its own LIFF ID and links", async () => {
    const html = await (await open("/mini-review/")).text();
    expect(html).toContain('content="2000000002-MiniTest"');
    expect(html).toContain('href="/mini-review/customer/reservations"');
    expect(html).not.toContain('href="/mini/');
    expect(html).not.toContain(LIFF_ID);
  });

  // LINE forbids a redirect before liff.init() has finished, and nothing in the request says whether it has: the tokens are in the fragment.
  it.each([
    ["/mini/", "reservation-form"],
    ["/mini/?liff.state=%2Fcustomer%2Freservations", "reservation-form"],
    ["/mini", "reservation-form"],
    ["/mini?liff.state=%2Fcustomer%2Freservations", "reservation-form"],
    ["/mini/customer/reservations?from=line", "status-banner"],
    ["/mini/customer/reservations/", "status-banner"],
    ["/mini/legal/terms/", "<h1>利用規約</h1>"]
  ])("answers %s itself, without a redirect", async (path, content) => {
    const response = await open(path);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(content);
    expect(html).toContain(`content="${LIFF_ID}"`);
  });

  it("keeps the server's redirect of liff.state for the present entrance", async () => {
    const response = await open("/?liff.state=%2Fcustomer%2Freservations");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/customer/reservations");
  });

  it.each(PAGES)("answers a conditional request for %s in full", async (path) => {
    // A browser may still hold a page from before a changed setting: the asset server would call that one current.
    const etag = (await present(path)).headers.get("etag") ?? '"none"';
    const response = await open(`/mini${path}`, { headers: { "If-None-Match": etag, "If-Modified-Since": new Date().toUTCString() } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(LIFF_ID);
  });

  it.each(PAGES)("answers HEAD for %s like the present page", async (path) => {
    const [before, page] = await Promise.all([present(path, { method: "HEAD" }), open(`/mini${path}`, { method: "HEAD" })]);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("");
    const { etag: _etag, ...headers } = headersOf(before);
    expect(headersOf(page)).toEqual(headers);
  });

  it.each([
    "/mini/app.js", "/mini/customer/reservations.js", "/mini/admin", "/mini/admin-app/index.html",
    "/mini/api/health", "/mini/api/public/reservation-options", "/mini/mini/", "/mini/mini-review/", "/mini//", "/mini//admin",
    "/mini/customer%2Freservations", "/mini/%2Fadmin", "/mini/..%2fadmin", "/mini/legal/terms.html", "/mini/index.html"
  ])("answers 404 for %s", async (path) => {
    const response = await open(path);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Not Found");
  });

  it.each([
    ["no setting", {}],
    ["an empty setting", { LINE_MINI_APP_JSON: "" }],
    ["a malformed setting", { LINE_MINI_APP_JSON: '{"mini":' }],
    ["a setting without this entrance", { LINE_MINI_APP_JSON: JSON.stringify({ "mini-review": JSON.parse(MINI_APP)["mini-review"] }) }]
  ])("answers as before with %s", async (_name, setting) => {
    for (const path of ["/mini/", "/mini", "/mini/customer/reservations", "/mini/legal/terms"]) {
      // Before the mini app, the asset server answered every unknown address with the booking page.
      const [unknown, page] = await Promise.all([present("/unknown"), open(path, {}, setting)]);
      expect(page.status).toBe(unknown.status);
      expect(headersOf(page)).toEqual(headersOf(unknown));
      expect(await page.text()).toBe(await unknown.text());
    }
  });

  it("changes no present page when a mini app is configured", async () => {
    for (const path of PAGES) {
      const [before, page] = await Promise.all([present(path), open(path)]);
      expect(headersOf(page)).toEqual(headersOf(before));
      expect(await page.text()).toBe(await before.text());
    }
  });
});
