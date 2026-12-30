import { readFileSync } from "node:fs";
import { join } from "node:path";

import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

import { miniAppMeta } from "../src/customer/mini-app-pages";
import { renderCustomerReservationsPage } from "../src/customer/reservations-page";

const APPLICATION_NOTICE =
  "お申し込みから24時間以内（それより前にご予約の時間が終わる場合は、その時点まで）に店舗で確認できない場合、お申し込みは自動的に取り消されます。承認されなかったお申し込みや期限切れのお申し込みは、「予約の確認」の一覧には表示されません。ご不明な点は、公式LINEのトークからお問い合わせください。";

const SHOP_TALK = "https://line.me/R/oaMessage/%40abc123";

let dom: JSDOM;

const openPage = (reservations: unknown[], fetch = vi.fn(async () => ({
  status: 200,
  json: async () => ({ ok: true, reservations })
})), { miniApp = false, liff = {}, lineTalkUrl }: { miniApp?: boolean; liff?: Record<string, unknown>; lineTalkUrl?: string } = {}) => {
  const html = renderCustomerReservationsPage({ liffId: "test-liff", lineTalkUrl });
  // The mini app's page, as the server makes it: its own LIFF ID in place of the present one.
  dom = new JSDOM(miniApp ? html.replace(/<meta name="line-liff-id"[^>]*>/, miniAppMeta("test-mini-app")) : html, {
    runScripts: "outside-only",
    url: `https://example.com${miniApp ? "/mini" : ""}/customer/reservations`
  });
  // Exercise the page's real bootstrap; only LINE and the HTTP boundary are fake.
  Object.assign(dom.window, {
    Headers,
    fetch,
    liff: {
      init: async () => undefined,
      isLoggedIn: () => true,
      getIDToken: () => "fictional-id-token",
      getAccessToken: () => "fictional-access-token",
      getDecodedIDToken: () => ({ nonce: "fictional-nonce" }),
      ...liff
    }
  });
  dom.window.eval(readFileSync(join(process.cwd(), "public/customer/reservations.js"), "utf8"));
};

const setup = async (...args: Parameters<typeof openPage>) => {
  openPage(...args);
  await vi.waitFor(() => {
    expect(dom.window.document.querySelector("#reservations")?.hasAttribute("aria-busy")).toBe(false);
  });
  return dom.window.document;
};

describe("customer reservations page (JSDOM)", () => {
  afterEach(() => dom?.window.close());

  it("explains automatic expiry and omitted applications when the reservation list is empty", async () => {
    const document = await setup([]);
    const list = document.getElementById("reservations");

    expect(list?.textContent).toContain("現在ご利用可能な予約はありません。");
    expect(list?.textContent).toContain(APPLICATION_NOTICE);
    expect(list?.querySelector("article")).toBeNull();
    expect(document.getElementById("status-banner")?.textContent).toBe("");
  });

  it("shows only the start time while preserving menu snapshots and reservation badges", async () => {
    const document = await setup([
      {
        id: "reservation-confirmed",
        storeName: "サンプル店",
        serviceName: "カット｜サンプルカット 60分",
        startAt: "2026-06-01T01:00:00.000Z",
        // The stored end includes cleanup time, which customers cannot use as a finish time.
        endAt: "2026-06-01T02:15:00.000Z",
        status: "confirmed"
      },
      {
        id: "reservation-pending",
        storeName: "サンプル店",
        serviceName: "カット｜サンプルカット 60分 / メンズ｜サンプルケア 30分",
        startAt: "2026-06-02T02:30:00.000Z",
        endAt: "2026-06-02T04:15:00.000Z",
        status: "pending_approval"
      }
    ]);
    const cards = document.querySelectorAll("#reservations article");

    expect(Array.from(cards, (card) => card.querySelector("p.meta")?.textContent)).toEqual([
      "開始: 2026/06/01 10:00",
      "開始: 2026/06/02 11:30"
    ]);
    expect(Array.from(cards, (card) => card.querySelector("h2")?.textContent)).toEqual([
      "サンプル店 / サンプルカット 60分",
      "サンプル店 / サンプルカット 60分 / メンズ｜サンプルケア 30分"
    ]);
    expect(Array.from(cards, (card) => card.querySelector(".badge")?.textContent)).toEqual([
      "確定",
      "承認待ち"
    ]);
    expect(cards.item(1).querySelector(".badge")?.classList.contains("pending")).toBe(true);
    expect(document.getElementById("reservations")?.textContent).toContain(
      "ご予約の変更・キャンセルをご希望の場合は、お手数ですが当店公式LINEのトークからご連絡くださいませ。"
    );
    expect(document.querySelector("#reservations a")).toBeNull();
  });

  it.each([[false, 1], [true, 1], [false, 0]])("links to the shop's talk (mini app: %s, bookings: %i)", async (miniApp, bookings) => {
    const document = await setup(Array(bookings).fill({ status: "confirmed" }), undefined, {
      miniApp, liff: { isInClient: () => true }, lineTalkUrl: SHOP_TALK
    });
    const link = document.querySelector<HTMLAnchorElement>("#reservations .muted + .page-nav a");
    expect(link?.textContent).toBe("公式LINEのトークを開く");
    expect(link?.href).toBe(SHOP_TALK);
  });

  it("keeps one link to the shop's talk when the list cannot be read, during a retry and after it", async () => {
    let finishRetry!: (response: { status: number; json: () => Promise<unknown> }) => void;
    const fetch = vi.fn()
      .mockResolvedValueOnce({ status: 500, json: async () => ({ ok: false, reason: "internal_error" }) })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRetry = resolve; }));
    const document = await setup([], fetch, { lineTalkUrl: SHOP_TALK });
    const links = () => Array.from(document.querySelectorAll("a"), ({ href }) => href).filter((href) => href === SHOP_TALK);
    expect(document.getElementById("status-banner")?.textContent).toBe("通信に失敗しました");
    expect(links()).toHaveLength(1);

    document.querySelector<HTMLButtonElement>("button")!.click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(links()).toHaveLength(1);

    finishRetry({ status: 200, json: async () => ({ ok: true, reservations: [] }) });
    await vi.waitFor(() => expect(document.querySelector("#reservations .muted + .page-nav a")).not.toBeNull());
    expect(links()).toHaveLength(1);
  });

  it.each(["HTTP 500", "network failure"])("ends loading and can retry after %s", async (failure) => {
    let finishRetry!: (response: { status: number; json: () => Promise<unknown> }) => void;
    const fetch = vi.fn()
      .mockImplementationOnce(async () => {
        if (failure === "network failure") throw new dom.window.Error("offline");
        return { status: 500, json: async () => ({ ok: false, reason: "internal_error" }) };
      })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRetry = resolve; }));
    const document = await setup([], fetch);
    const list = document.getElementById("reservations");
    const retry = document.querySelector<HTMLButtonElement>("button");

    expect(document.getElementById("status-banner")?.textContent).toBe("通信に失敗しました");
    expect(list?.textContent).not.toContain("読み込み中");
    expect(retry?.textContent).toBe("再試行");
    expect(retry?.hidden).toBe(false);

    retry!.click();
    retry!.click();
    expect(retry?.disabled).toBe(true);
    expect(list?.getAttribute("aria-busy")).toBe("true");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    finishRetry({ status: 200, json: async () => ({ ok: true, reservations: [{
      id: "reservation-recovered", storeName: "架空店", serviceName: "サンプル施術",
      startAt: "2026-11-17T01:00:00Z", endAt: "2026-11-17T02:00:00Z", status: "confirmed"
    }] }) });
    await vi.waitFor(() => expect(list?.querySelector("article h2")?.textContent).toBe("架空店 / サンプル施術"));
    expect(list?.hasAttribute("aria-busy")).toBe(false);
    expect(retry?.hidden).toBe(true);
    expect(document.getElementById("status-banner")?.textContent).toBe("");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("maps non-JSON HTTP 502 responses to network error copy rather than invalid_request", async () => {
    const fetch = vi.fn().mockResolvedValueOnce({
      status: 502,
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      }
    });
    const document = await setup([], fetch);
    expect(document.getElementById("status-banner")?.textContent).toBe("通信に失敗しました");
    expect(document.querySelector<HTMLButtonElement>("button")?.hidden).toBe(false);
  });

  it("aborts stalled requests on timeout and allows retry", async () => {
    const origSetTimeout = globalThis.setTimeout;
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 15_000 && typeof fn === "function") {
        queueMicrotask(() => fn(...args));
        return 999999 as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);
    try {
      const fetch = vi.fn()
        .mockImplementationOnce((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new dom.window.Error("request_timeout")), { once: true });
        }))
        .mockResolvedValueOnce({ status: 200, json: async () => ({ ok: true, reservations: [] }) });

      const document = await setup([], fetch);
      expect(document.getElementById("status-banner")?.textContent).toBe("通信に失敗しました");
      const retry = document.querySelector<HTMLButtonElement>("button");
      expect(retry?.hidden).toBe(false);

      retry!.click();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(retry?.hidden).toBe(true));
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe("customer reservations page of the mini app (JSDOM)", () => {
  afterEach(() => dom?.window.close());

  const RESERVATION = {
    id: "reservation-mini", storeName: "架空店", serviceName: "サンプル施術",
    startAt: "2026-11-17T01:00:00Z", endAt: "2026-11-17T02:00:00Z", status: "confirmed"
  };
  const listFetch = () => vi.fn(async () => ({ status: 200, json: async () => ({ ok: true, reservations: [RESERVATION] }) }));
  const DECLINED =
    "LINEの許可がまだありません。もう一度ボタンを押して、LINEの画面で許可を選んでください。解決しない場合は、公式LINEのトークからお問い合わせください";
  const WAITING = "LINEの画面で許可を選んでください。画面を閉じたときは、ボタンを押すともう一度開きます";
  const banner = () => dom.window.document.getElementById("status-banner")?.textContent;
  const tone = () => dom.window.document.getElementById("status-banner")?.dataset.tone;
  const retry = () => dom.window.document.querySelector("button") as HTMLButtonElement;
  const shown = () => vi.waitFor(() => expect(dom.window.document.querySelector("#reservations article h2")?.textContent).toBe("架空店 / サンプル施術"));

  // A customer who has not allowed "profile" yet; requestAll() shows LINE's screen and does what the test says.
  const withPermission = (requestAll: () => Promise<void>, isInClient = true) => {
    const permission = { state: "prompt", asked: 0, queried: 0 };
    return {
      permission,
      liff: {
        isInClient: () => isInClient,
        permission: {
          query: async () => {
            permission.queried += 1;
            return { state: permission.state };
          },
          requestAll: () => {
            permission.asked += 1;
            return requestAll();
          }
        }
      }
    };
  };

  it("starts with its own LIFF ID and comes back from the LINE login to the same entrance", async () => {
    const init = vi.fn(async () => undefined);
    const login = vi.fn();
    openPage([], undefined, { miniApp: true, liff: { init, login, isLoggedIn: () => false } });
    await vi.waitFor(() => expect(login.mock.calls).toEqual([[{ redirectUri: "https://example.com/mini/customer/reservations" }]]));
    expect(init.mock.calls).toEqual([[{ liffId: "test-mini-app" }]]);
  });

  it("asks for the permission when it opens, before it reads the tokens", async () => {
    const order: string[] = [];
    const { permission, liff } = withPermission(async () => {
      order.push("asked");
      permission.state = "granted";
    });
    const loading: unknown[] = [];
    const fetch = vi.fn(async () => {
      loading.push([banner(), retry().disabled, dom.window.document.getElementById("reservations")?.getAttribute("aria-busy")]);
      return listFetch()();
    });
    const getIDToken = () => {
      order.push("token");
      return "fictional-id-token";
    };
    await setup([], fetch, { miniApp: true, liff: { ...liff, getIDToken } });
    await shown();
    // The customer has allowed it: the page loads like the present one, and no press starts a second request.
    expect(loading).toEqual([["読み込み中…", true, "true"]]);
    expect(order).toEqual(["asked", "token"]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(banner()).toBe("");
    expect(retry().hidden).toBe(true);
  });

  it.each([
    ["LINE's screen ends without the permission", async () => undefined],
    ["LINE rejects", async () => { throw new Error("The user closed the screen."); }]
  ])("tells the customer to press again when %s, and never asks by itself", async (_name, decline) => {
    let answer: () => Promise<void> = decline;
    const whileAsking: unknown[] = [];
    const { permission, liff } = withPermission(() => {
      whileAsking.push([banner(), tone()]);
      return answer();
    });
    const fetch = listFetch();
    await setup([], fetch, { miniApp: true, liff });
    await vi.waitFor(() => expect(permission.queried).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nobody has refused anything while LINE's screen opens.
    expect(whileAsking).toEqual([[WAITING, undefined]]);
    expect([banner(), tone()]).toEqual([DECLINED, "error"]);
    expect(retry()).toMatchObject({ hidden: false, disabled: false });
    expect(permission.asked).toBe(1);
    expect(fetch).not.toHaveBeenCalled();

    answer = async () => { permission.state = "granted"; };
    retry().click();
    await shown();
    expect(permission.asked).toBe(2);
    expect(banner()).toBe("");
  });

  it("lets the customer press again when LINE's screen never answers", async () => {
    const { permission, liff } = withPermission(() => new Promise(() => undefined));
    const fetch = listFetch();
    await setup([], fetch, { miniApp: true, liff });
    expect(permission.asked).toBe(1);
    expect(banner()).toBe(WAITING);
    expect(retry()).toMatchObject({ hidden: false, disabled: false });
    permission.state = "granted";
    retry().click();
    await shown();
    expect(permission.asked).toBe(1);
  });

  // Two runs whose LINE screens the test answers one by one.
  const pressTwice = async () => {
    const answers: (() => void)[] = [];
    const { permission, liff } = withPermission(() => new Promise<void>((resolve) => { answers.push(resolve); }));
    const fetch = listFetch();
    await setup([], fetch, { miniApp: true, liff });
    retry().click();
    await vi.waitFor(() => expect(permission.asked).toBe(2));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    return { permission, answers, fetch, settle };
  };

  it.each([["older", 0, 1], ["newer", 1, 0]])("shows the list once when the customer allows it on the %s of two screens", async (_name, allowed, late) => {
    const { permission, answers, fetch, settle } = await pressTwice();
    permission.state = "granted";
    answers[allowed]();
    await shown();
    const page = dom.window.document.body.innerHTML;
    answers[late]();
    await settle();
    expect(fetch).toHaveBeenCalledOnce();
    expect(dom.window.document.body.innerHTML).toBe(page);
    expect(retry()).toMatchObject({ hidden: true, disabled: false });
  });

  it("does not ask again over the list when LINE's answer about the permission comes late", async () => {
    let allow = () => {};
    let answerLate = () => {};
    const { permission, liff } = withPermission(() => new Promise<void>((resolve) => { allow = resolve; }));
    await setup([], listFetch(), { miniApp: true, liff });
    // The second press waits for LINE while the customer allows it on the first screen.
    const { query } = liff.permission;
    liff.permission.query = () => new Promise((resolve) => { answerLate = () => resolve({ state: "prompt" }); });
    retry().click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    liff.permission.query = query;
    permission.state = "granted";
    allow();
    await shown();
    answerLate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([banner(), retry().hidden, permission.asked]).toEqual(["", true, 1]);
  });

  it("keeps the text of the newer screen when the older one ends without the permission", async () => {
    const { permission, answers, settle } = await pressTwice();
    answers[0]();
    await vi.waitFor(() => expect(permission.queried).toBe(3));
    await settle();
    expect([banner(), retry().disabled]).toEqual([WAITING, false]);
    answers[1]();
    await vi.waitFor(() => expect(banner()).toBe(DECLINED));
  });

  type Reply = { resolve: (response: unknown) => void; reject: (error: Error) => void };
  // Two runs that have the permission and wait for the server.
  const askTwice = async () => {
    const { permission, answers, settle } = await pressTwice();
    const replies: Reply[] = [];
    dom.window.fetch = (() => new Promise<unknown>((resolve, reject) => { replies.push({ resolve, reject }); })) as typeof fetch;
    permission.state = "granted";
    for (const answer of answers) answer();
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    return { older: replies[0], newer: replies[1], settle };
  };
  const refuse = ({ resolve }: Reply) => resolve({ status: 503, json: async () => ({}) });
  const fail = ({ reject }: Reply) => reject(new Error("network"));

  it.each([["older", "newer", refuse], ["older", "newer", fail], ["newer", "older", refuse], ["newer", "older", fail]] as const)("keeps the list when the %s run ends in an error after the %s one has shown it", async (late, first, end) => {
    const runs = await askTwice();
    runs[first].resolve(await listFetch()());
    await shown();
    end(runs[late]);
    await runs.settle();
    expect(banner()).toBe("");
    expect(retry().hidden).toBe(true);
  });

  it.each([["a refusal", refuse], ["no answer", fail]] as const)("leaves the page to the newer run when the older one gets %s", async (_name, end) => {
    const { older, newer, settle } = await askTwice();
    end(older);
    await settle();
    expect([banner(), retry().disabled]).toEqual(["読み込み中…", true]);
    newer.resolve(await listFetch()());
    await shown();
  });

  it.each([
    "SkipChannelVerificationScreen is unavailable.",
    "All permissions have already been approved."
  ])("goes on as today when LINE answers %j", async (message) => {
    const { permission, liff } = withPermission(async () => { throw Object.assign(new Error(message), { code: "FORBIDDEN" }); });
    await setup([], listFetch(), { miniApp: true, liff });
    await shown();
    expect(permission.asked).toBe(1);
  });

  it("goes on as today when the SDK has no permission screen", async () => {
    await setup([], listFetch(), { miniApp: true, liff: { isInClient: () => true, permission: { query: async () => ({ state: "prompt" }) } } });
    await shown();
  });

  it("goes on as today when the SDK cannot tell the permission", async () => {
    const { permission, liff } = withPermission(async () => undefined);
    const query = async () => { throw new Error("unavailable"); };
    await setup([], listFetch(), { miniApp: true, liff: { ...liff, permission: { ...liff.permission, query } } });
    await shown();
    expect(permission.asked).toBe(0);
  });

  it("goes on as today when LINE does not answer about the permission", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { permission, liff } = withPermission(async () => undefined);
      openPage([], listFetch(), { miniApp: true, liff: { ...liff, permission: { ...liff.permission, query: () => new Promise(() => undefined) } } });
      await vi.advanceTimersByTimeAsync(15_000);
      await shown();
      expect(permission.asked).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["outside LINE", true, false],
    ["on the present page", false, true]
  ])("never asks %s", async (_name, miniApp, isInClient) => {
    const { permission, liff } = withPermission(async () => undefined, isInClient);
    await setup([], listFetch(), { miniApp, liff });
    await shown();
    expect(permission).toMatchObject({ asked: 0, queried: 0 });
  });
});
