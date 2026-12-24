import { readMiniAppEntrances, type LineEntranceEnv, type MiniAppEntrance } from "../auth/line-entrances";

// With and without a slash at the end: the LIFF SDK keeps the one a link ends with, and LINE allows no redirect before liff.init() has finished.
const MINI_APP_PAGES: ReadonlyMap<string, string> = new Map(
  ["", "/customer/reservations", "/legal/terms", "/legal/notice", "/legal/cancellation", "/legal/privacy", "/legal/tokusho", "/source"]
    .flatMap((path): [string, string][] => [[path, path || "/"], [`${path}/`, path || "/"]])
);

/** The entrance that an address belongs to and the present page it stands for, if it stands for one. */
export const findMiniAppPage = (
  pathname: string,
  env: LineEntranceEnv
): { entrance: MiniAppEntrance; page: string | undefined } | undefined => {
  if (!pathname.startsWith("/mini")) return undefined;
  const entrance = readMiniAppEntrances(env).find(({ name }) => `${pathname}/`.startsWith(`/${name}/`));
  return entrance && { entrance, page: MINI_APP_PAGES.get(pathname.slice(entrance.name.length + 1)) };
};

/** Keeps a link to one of the entrance's pages inside the entrance, and leaves every other link as it is. */
export const miniAppHref = (href: string, name: string): string =>
  href.startsWith("/") && MINI_APP_PAGES.has(href.split(/[?#]/, 1)[0]) ? `/${name}${href}` : href;

/** Tells the page's script which LIFF app it runs in, and that this is the mini app. */
export const miniAppMeta = (liffId: string): string => `<meta name="line-liff-id" content="${liffId}" data-mini-app />`;

/** Turns a present page into the entrance's: its LIFF ID and its links, and nothing else. */
export const toMiniAppPage = (page: Response, { name, liffId }: MiniAppEntrance): Response => {
  const headers = new Headers(page.headers);
  // Both describe the present page, before the changes below.
  headers.delete("ETag");
  headers.delete("Content-Length");
  return new HTMLRewriter()
    .on('meta[name="line-liff-id"]', { element: (meta) => { meta.remove(); } })
    .on("head", { element: (head) => { head.prepend(miniAppMeta(liffId), { html: true }); } })
    .on("a[href]", {
      element: (link) => {
        const href = link.getAttribute("href") ?? "";
        const inside = miniAppHref(href, name);
        if (inside !== href) link.setAttribute("href", inside);
      }
    })
    .transform(new Response(page.body, { status: page.status, headers }));
};
