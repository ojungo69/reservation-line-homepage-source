import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { readMiniAppEntrances } from "../src/auth/line-entrances";
import { createMigratedSqliteD1 } from "./helpers/sqlite-d1";

const LIFF = "1000000001";
const MINI = "2000000001";
const REVIEW = "2000000002";
const LINE_USER_ID = "U" + "a".repeat(32);
const MINI_APP = {
  mini: { channelId: MINI, liffId: `${MINI}-MiniTest`, channelSecret: "mini-secret-value" },
  "mini-review": { channelId: REVIEW, liffId: `${REVIEW}-MiniTest`, channelSecret: "review-secret-value" }
};
const LINE_ENV = { LINE_CHANNEL_ID: LIFF, LINE_LIFF_ID: `${LIFF}-LiffTest` };

type Claims = { sub: string; aud: unknown; exp: number; iat: number; nonce: string };
// exp is 2100-01-01, so that the tokens do not expire as time goes by.
const LIFF_CLAIMS: Claims = { sub: LINE_USER_ID, aud: LIFF, exp: 4_102_444_800, iat: 1_700_000_000, nonce: "nonce_1" };

const jwt = (payload: string) => `header.${Buffer.from(payload).toString("base64url")}.signature`;
const idToken = (claims: Partial<Claims>) => jwt(JSON.stringify({ ...LIFF_CLAIMS, ...claims }));

let d1: ReturnType<typeof createMigratedSqliteD1>;
let friendFlag: boolean;
let verifyAnswer: (claims: Claims) => Claims;
let channelTokenAnswer: (init?: RequestInit) => Response | Promise<Response>;
let takeKeyAnswer: (init?: RequestInit) => Response | Promise<Response>;

// LINE verifies a token only for the channel it was issued to. A token that is no JWT stands for one of the LIFF app's.
const fakeLine = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/siteverify")) return Response.json({ success: true });
  if (url.endsWith("/oauth2/v2.1/verify")) {
    const body = new URLSearchParams(String(init?.body));
    const payload = body.get("id_token")?.split(".")[1];
    const claims: Claims = payload ? JSON.parse(Buffer.from(payload, "base64url").toString()) : LIFF_CLAIMS;
    if (claims.aud !== body.get("client_id")) return Response.json({ error: "invalid_request" }, { status: 400 });
    return Response.json(verifyAnswer(claims));
  }
  if (url.endsWith("/oauth2/v3/token")) return channelTokenAnswer(init);
  if (url.endsWith("/message/v3/notifier/token")) return takeKeyAnswer(init);
  if (url.endsWith("/v2/profile")) {
    return Response.json({ userId: new Headers(init?.headers).get("Authorization")?.replace("Bearer access-of-", "") });
  }
  return Response.json({ friendFlag });
});

const askedChannels = () =>
  fakeLine.mock.calls
    .filter(([url]) => String(url).endsWith("/oauth2/v2.1/verify"))
    .map(([, init]) => new URLSearchParams(String(init?.body)).get("client_id"));
const askedLine = () => fakeLine.mock.calls.some(([url]) => String(url).includes("api.line.me"));

type Env = Record<string, unknown>;
const send = (path: string, init: RequestInit = {}, env: Env = {}) =>
  createApp().request(path, init, {
    DB: d1,
    ...LINE_ENV,
    LINE_MINI_APP_JSON: JSON.stringify(MINI_APP),
    TURNSTILE_SECRET_KEY: "turnstile_secret",
    ...env
  });

const post = (path: string, body: Record<string, unknown>, env?: Env) =>
  send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
    body: JSON.stringify({ nonce: "nonce_1", lineAccessToken: `access-of-${LINE_USER_ID}`, turnstileToken: "turnstile_token", ...body })
  }, env);

const gate = (token: string, body: Record<string, unknown> = {}, env?: Env) =>
  post("/api/public/reservation-gate", { stage: "form", idToken: token, ...body }, env);

const book = (token: string, body: Record<string, unknown> = {}, env?: Env) =>
  post("/api/public/reservations", {
    idToken: token,
    idempotencyKey: "booking_1",
    storeId: "kyoto",
    serviceId: "service_kyoto_default_60",
    resourceId: "resource_kyoto_calendar",
    startAt: "2026-06-01T01:00:00.000Z",
    customer: { displayName: "架空 花子", displayNameKana: "カクウ ハナコ", phone: "075-123-4567" },
    consents: {
      noticeVersion: "notice-terms-2026-06",
      cancellationPolicyVersion: "cancel-2026-08-31",
      privacyPolicyVersion: "privacy-2026-06",
      duplicateReservationWarningVersion: "dup-warning-2026-08-31"
    },
    ...body
  }, env);

const myReservations = (token: string, env?: Env) =>
  send("/api/public/my-reservations", {
    headers: {
      "Sec-Fetch-Site": "same-origin",
      "CF-Connecting-IP": "203.0.113.10",
      "X-LINE-IdToken": token,
      "X-LINE-AccessToken": `access-of-${LINE_USER_ID}`,
      "X-LINE-Nonce": "nonce_1"
    }
  }, env);

const customerCount = () => d1.sqlite.prepare("SELECT COUNT(*) AS n FROM customers").get()?.n as number;
const bookingEntrances = () =>
  d1.sqlite.prepare("SELECT json_extract(metadata_json, '$.entrance') AS entrance FROM audit_logs WHERE action = 'public_reservation_created' ORDER BY rowid")
    .all().map((row) => row.entrance);

beforeEach(() => {
  // Only the clock is fixed, so that the example dates stay in the future.
  vi.useFakeTimers({ now: new Date("2026-05-09T00:00:00.000Z"), toFake: ["Date"] });
  vi.stubGlobal("fetch", fakeLine);
  fakeLine.mockClear();
  friendFlag = true;
  verifyAnswer = (claims) => claims;
  channelTokenAnswer = () => Response.json({ access_token: "channel-token-value", expires_in: 900 });
  takeKeyAnswer = () => Response.json({ notificationToken: "key-1", remainingCount: 5 });
  d1 = createMigratedSqliteD1();
});

afterEach(() => {
  d1.sqlite.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("one customer through both entrances", () => {
  it.each([
    { name: "LIFF first", first: LIFF, second: MINI, entrances: ["liff", "mini"] },
    { name: "the mini app first", first: MINI, second: LIFF, entrances: ["mini", "liff"] }
  ])("keeps one customer, one identity and one list ($name)", async ({ first, second, entrances }) => {
    d1.sqlite.exec("UPDATE store_settings SET max_active_reservations_per_customer = 2 WHERE store_id = 'kyoto'");
    const before = customerCount();

    expect((await book(idToken({ aud: first }))).status).toBe(201);
    expect(await (await gate(idToken({ aud: second }))).json()).toMatchObject({
      allowed: true, customer: { displayName: "架空 花子" }, upcomingReservations: [{ startAt: "2026-06-01T01:00:00.000Z" }]
    });
    // Without a name and a phone number only a recognised customer can book.
    const again = await book(idToken({ aud: second }), { idempotencyKey: "booking_2", startAt: "2026-06-02T01:00:00.000Z", customer: undefined });
    expect(again.status).toBe(201);

    expect(customerCount()).toBe(before + 1);
    // Whichever entrance comes first, the row carries LINE_CHANNEL_ID: the webhook, the blocks and the linking look there.
    expect(d1.sqlite.prepare("SELECT channel_id FROM line_identities WHERE line_user_id = ?").all(LINE_USER_ID)).toEqual([{ channel_id: LIFF }]);
    const viaFirst = await (await myReservations(idToken({ aud: first }))).json();
    expect(viaFirst).toMatchObject({ ok: true, reservations: [{ startAt: "2026-06-01T01:00:00.000Z" }, { startAt: "2026-06-02T01:00:00.000Z" }] });
    expect(await (await myReservations(idToken({ aud: second }))).json()).toEqual(viaFirst);
    expect(bookingEntrances()).toEqual(entrances);
  });

  it.each([LIFF, MINI, REVIEW])("refuses a blocked customer through channel %s", async (aud) => {
    expect((await book(idToken({ aud: LIFF }))).status).toBe(201);
    d1.sqlite.exec("UPDATE customers SET block_status = 'blocked' WHERE display_name = '架空 花子'");

    expect(await (await gate(idToken({ aud }))).json()).toEqual({ allowed: false, reason: "customer_blocked" });
    expect(await (await book(idToken({ aud }), { idempotencyKey: "booking_2" })).json())
      .toEqual({ ok: false, reason: "auth_failed", authReason: "customer_blocked" });
    expect(await (await myReservations(idToken({ aud }))).json()).toEqual({ ok: false, reason: "customer_blocked" });
  });

  // LINE_CHANNEL_ID is part of every customer's key: under another one, a blocked customer would be a stranger.
  it.each([undefined, "", `${LIFF} `, `${LIFF}-LiffTest`])("opens no entrance while LINE_CHANNEL_ID is %j", async (LINE_CHANNEL_ID) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await book(idToken({ aud: LIFF }))).status).toBe(201);
    d1.sqlite.exec("UPDATE customers SET block_status = 'blocked' WHERE display_name = '架空 花子'");
    const before = customerCount();
    const env = { LINE_CHANNEL_ID };
    const booking = { idempotencyKey: "booking_2", startAt: "2026-06-02T01:00:00.000Z", customer: { displayName: "架空 花子", phone: "075-123-4568" } };

    for (const aud of [LIFF, MINI]) {
      expect(await (await gate(idToken({ aud }), {}, env)).json()).toEqual({ allowed: false, reason: "line_id_token_failed" });
      expect(await (await book(idToken({ aud }), booking, env)).json()).toEqual({ ok: false, reason: "auth_failed", authReason: "line_id_token_failed" });
      expect(await (await myReservations(idToken({ aud }), env)).json()).toEqual({ ok: false, reason: "line_id_token_failed" });
    }
    expect(customerCount()).toBe(before);
    expect(d1.sqlite.prepare("SELECT channel_id FROM line_identities WHERE line_user_id = ?").all(LINE_USER_ID)).toEqual([{ channel_id: LIFF }]);
    expect(log).toHaveBeenCalledWith("line_mini_app_config_invalid");
  });

  it("treats a retry through the other entrance as the same booking", async () => {
    expect((await book(idToken({ aud: LIFF }))).status).toBe(201);
    expect(await (await book(idToken({ aud: MINI }))).json()).toMatchObject({ ok: true, replayed: true });
    expect(bookingEntrances()).toEqual(["liff"]);
  });

  it("counts both entrances against one rate limit", async () => {
    for (let i = 0; i < 30; i += 1) expect((await gate(idToken({ aud: i % 2 ? MINI : LIFF }))).status).toBe(200);
    expect(await (await gate(idToken({ aud: MINI }))).json()).toEqual({ allowed: false, reason: "rate_limited" });
  });
});

describe("which channel is trusted", () => {
  it.each([[LIFF, "liff"], [MINI, "mini"], [REVIEW, "mini-review"]])("asks LINE about the token's own channel %s", async (aud, entrance) => {
    expect((await book(idToken({ aud }))).status).toBe(201);
    expect(askedChannels()).toEqual([aud]);
    expect(bookingEntrances()).toEqual([entrance]);
  });

  it.each([
    ["another channel", idToken({ aud: "3000000001" })],
    ["no channel", idToken({ aud: undefined })],
    ["a list of channels", idToken({ aud: [MINI] })],
    ["nothing, being no JWT", "id_token_1"],
    ["nothing, with an unreadable payload", "header.%%%.signature"],
    ["nothing, with a payload that is no object", jwt("null")]
  ])("refuses a token that names %s without a request to LINE", async (_name, token) => {
    expect(await (await gate(token)).json()).toEqual({ allowed: false, reason: "line_id_token_failed" });
    expect(await (await book(token)).json()).toEqual({ ok: false, reason: "auth_failed", authReason: "line_id_token_failed" });
    const list = await myReservations(token);
    expect(list.status).toBe(401);
    expect(await list.json()).toEqual({ ok: false, reason: "line_id_token_failed" });
    expect(askedLine()).toBe(false);
  });

  it.each([[MINI, LIFF], [LIFF, MINI], [MINI, REVIEW]])("refuses a token of %s when LINE's answer names %s", async (aud, answered) => {
    verifyAnswer = (claims) => ({ ...claims, aud: answered });
    expect(await (await gate(idToken({ aud }))).json()).toEqual({ allowed: false, reason: "line_id_token_failed" });
    expect(await (await myReservations(idToken({ aud }))).json()).toEqual({ ok: false, reason: "line_id_token_failed" });
  });

  it("does not take the entrance from anything else the browser sends", async () => {
    const said = { entrance: "mini", channelId: MINI, liffId: MINI_APP.mini.liffId, line: { channelId: MINI } };
    expect((await book(idToken({ aud: LIFF }), said)).status).toBe(201);
    expect(askedChannels()).toEqual([LIFF]);
    expect(bookingEntrances()).toEqual(["liff"]);
  });

  it.each([LIFF, MINI])("keeps the nonce, expiry, friendship and access-token checks for channel %s", async (aud) => {
    const refusal = async (token: string, body?: Record<string, unknown>) =>
      ((await (await gate(token, body)).json()) as { reason?: string }).reason;
    expect(await refusal(idToken({ aud, nonce: "nonce_2" }))).toBe("line_id_token_failed");
    expect(await refusal(idToken({ aud, exp: 1_700_000_001 }))).toBe("line_id_token_failed");
    expect(await refusal(idToken({ aud }), { lineAccessToken: `access-of-U${"b".repeat(32)}` })).toBe("line_user_mismatch");
    friendFlag = false;
    expect(await refusal(idToken({ aud }))).toBe("line_not_friend");
  });
});

describe("API answers", () => {
  it.each([
    ["@abc123", "https://line.me/R/oaMessage/%40abc123"],
    ["@my_shop-1.jp", "https://line.me/R/oaMessage/%40my_shop-1.jp"],
    [undefined, undefined],
    ["", undefined],
    ["@", undefined],
    ["abc123", undefined],
    ["@abc123 ", undefined],
    ["@abc/other", undefined],
    ["@abc?text=message", undefined]
  ])("only include the shop talk link for a valid official account ID (%j)", async (LINE_OFFICIAL_ACCOUNT_ID, url) => {
    const env = { LINE_OFFICIAL_ACCOUNT_ID };
    expect((await book(idToken({ aud: LIFF }))).status).toBe(201);
    for (const response of [
      await send("/api/public/reservation-options", {}, env),
      await myReservations(idToken({ aud: MINI }), env)
    ]) {
      expect(response.status).toBe(200);
      expect((await response.json() as { lineTalkUrl?: string }).lineTalkUrl).toBe(url);
    }
  });

  it.each([LIFF, MINI])("do not name the entrance (channel %s)", async (aud) => {
    for (const stage of ["form", "submit"]) {
      expect(await (await gate(idToken({ aud }), { stage })).text()).toBe(`{"allowed":true,"lineUserId":"${LINE_USER_ID}","stage":"${stage}"}`);
    }
    expect(Object.keys((await (await book(idToken({ aud }))).json()) as object))
      .toEqual(["ok", "reservationId", "status", "storeId", "startAt", "endAt", "replayed"]);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["malformed", '{"mini":']
  ])("are the same as before when the setting is %s", async (_name, LINE_MINI_APP_JSON) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const env = { LINE_MINI_APP_JSON };
    // LINE judges every token, also one that this server cannot read, and only for LINE_CHANNEL_ID.
    expect((await gate("id_token_1", {}, env)).status).toBe(200);
    expect(await (await gate(idToken({ aud: MINI }), {}, env)).json()).toEqual({ allowed: false, reason: "line_id_token_failed" });
    expect((await book("id_token_1", {}, env)).status).toBe(201);
    expect((await myReservations("id_token_1", env)).status).toBe(200);
    expect(askedChannels()).toEqual([LIFF, LIFF, LIFF, LIFF]);
    expect(bookingEntrances()).toEqual(["liff"]);
  });

  it("never carry the setting", async () => {
    const options = await (await send("/api/public/reservation-options")).text();
    expect(JSON.parse(options)).toMatchObject({ ok: true, liffId: LINE_ENV.LINE_LIFF_ID });
    for (const { channelId, channelSecret } of Object.values(MINI_APP)) {
      expect(options).not.toContain(channelId);
      expect(options).not.toContain(channelSecret);
    }
  });
});

describe("LINE_MINI_APP_JSON", () => {
  const read = (value: unknown) =>
    readMiniAppEntrances({ ...LINE_ENV, LINE_MINI_APP_JSON: typeof value === "string" ? value : JSON.stringify(value) });

  it("gives the entrances without their secrets", () => {
    expect(read(MINI_APP)).toEqual([
      { name: "mini", channelId: MINI, liffId: `${MINI}-MiniTest` },
      { name: "mini-review", channelId: REVIEW, liffId: `${REVIEW}-MiniTest` }
    ]);
  });

  it.each([undefined, "", "{}"])("logs nothing when it is %j: there is no mini app", (LINE_MINI_APP_JSON) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(readMiniAppEntrances({ ...LINE_ENV, LINE_MINI_APP_JSON })).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  const { mini, "mini-review": review } = MINI_APP;
  it.each([
    ["no JSON", '{"mini":{"channelSecret":"mini-secret-value"'],
    ["null", "null"],
    ["a list", [mini]],
    ["an empty list", "[]"],
    ["a number", "5"],
    ["an entry that is no object", { mini: "mini-secret-value" }],
    ["an entry that is null", { mini: null }],
    ["a name other than mini and mini-…", { review: mini }],
    ["the name of the present entrance", { liff: mini }],
    ["a name with a slash", { "mini/x": mini }],
    ["a name in capitals", { "mini-Review": mini }],
    ["a name that ends at its hyphen", { "mini-": mini }],
    ["no channel ID", { mini: { ...mini, channelId: undefined } }],
    ["a channel ID that is a number", { mini: { ...mini, channelId: 2_000_000_001 } }],
    ["an empty channel ID", { mini: { ...mini, channelId: "" } }],
    ["no LIFF ID", { mini: { ...mini, liffId: undefined } }],
    ["a LIFF ID in the place of the channel ID", { mini: { ...mini, channelId: mini.liffId } }],
    ["a channel ID in the place of the LIFF ID", { mini: { ...mini, liffId: mini.channelId } }],
    ["a LIFF ID that would leave its HTML attribute", { mini: { ...mini, liffId: '"><script>' } }],
    ["two entrances with one channel", { mini, "mini-review": { ...review, channelId: MINI } }],
    ["two entrances with one LIFF app", { mini, "mini-review": { ...review, liffId: mini.liffId } }],
    ["the present channel", { mini: { ...mini, channelId: LIFF } }],
    ["the present LIFF app", { mini: { ...mini, liffId: LINE_ENV.LINE_LIFF_ID } }],
    ["one good and one bad entrance", { mini, "mini-review": { channelId: REVIEW } }]
  ])("turns every mini app entrance off for %s, and logs that without its content", (_name, value) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(read(value)).toEqual([]);
    expect(log.mock.calls).toEqual([["line_mini_app_config_invalid"]]);
  });
});

describe("the key for the free notices of a new booking", () => {
  const SECRETS = JSON.stringify({ mini: "mini-secret-value", "mini-review": "review-secret-value" });
  const keyed = (secrets: string | undefined = SECRETS) => ({ ENVIRONMENT: "staging", LINE_MINI_APP_SECRETS_JSON: secrets });
  const bookMini = (env: Env = keyed(), aud = MINI) => book(idToken({ aud }), {}, env);
  const stored = () => d1.sqlite.prepare("SELECT line_service_token AS key, version, updated_at FROM reservations").get();
  const keyRequests = () => fakeLine.mock.calls.filter(([url]) => /oauth2\/v3\/token|notifier\/token/.test(String(url)));
  const logs = () => (["log", "info", "warn", "error", "debug"] as const)
    .map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  const said = (spies: ReturnType<typeof logs>) =>
    spies.flatMap((spy) => spy.mock.calls).map((call) => call.map((part) => `${part instanceof Error ? part.stack : JSON.stringify(part)}`).join(" "));

  it.each([["mini", MINI, "mini-secret-value"], ["mini-review", REVIEW, "review-secret-value"]])(
    "keeps the key of a new booking with its entrance: %s", async (name, aud, secret) => {
      expect((await bookMini(keyed(), aud)).status).toBe(201);
      const [[, token], [, take]] = keyRequests();
      expect([token?.redirect, take?.redirect]).toEqual(["manual", "manual"]);
      expect(Object.fromEntries(new URLSearchParams(String(token?.body))))
        .toEqual({ grant_type: "client_credentials", client_id: aud, client_secret: secret });
      expect(new Headers(take?.headers).get("Authorization")).toBe("Bearer channel-token-value");
      expect(JSON.parse(String(take?.body))).toEqual({ liffAccessToken: `access-of-${LINE_USER_ID}` });
      expect(stored()?.key).toBe(`${name}:key-1`);
    });

  const failure = (code: number) => () => new Response(null, { status: code });
  const unreachable = () => Promise.reject(new Error("no connection"));
  it.each([
    ["channel_token", failure(400), 400], ["channel_token", () => Response.json({}), "no-token"],
    ["take_key", failure(400), 400], ["take_key", failure(401), 401], ["take_key", failure(403), 403], ["take_key", failure(500), 500],
    ["take_key", unreachable, "no-answer"], ["take_key", () => new Response("not json"), "unreadable"],
    ["take_key", () => Response.json({ notificationToken: "", detail: "private" }), "no-token"]
  ])("answers the same and keeps an empty key when LINE gives none (%s, case %#)", async (step, answer, status) => {
    logs();
    if (step === "take_key") takeKeyAnswer = answer;
    else channelTokenAnswer = answer;
    const res = await bookMini();
    expect(res.status).toBe(201);
    expect(vi.mocked(console.warn).mock.calls).toEqual([["line_service_message_failed", { step, status }]]);
    const body = await res.json() as Record<string, unknown>;
    expect(stored()?.key).toBe("");
    d1.sqlite.close();
    d1 = createMigratedSqliteD1();
    const liff = await (await book(idToken({ aud: LIFF }))).json() as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(Object.keys(liff));
  });

  it.each([
    ["no setting", undefined], ["malformed", "{mini-secret-value"], ["null", "null"], ["a list", '["mini-secret-value"]'],
    ["another entrance's name", '{"mini-review":"review-secret-value"}'], ["a number", '{"mini":1}'], ["an empty text", '{"mini":""}']
  ])("takes bookings without a usable secret, and says so once: %s", async (_name, secrets) => {
    const spies = logs();
    // Not keyed(undefined): that would use the default.
    expect((await bookMini({ ENVIRONMENT: "staging", LINE_MINI_APP_SECRETS_JSON: secrets })).status).toBe(201);
    expect(keyRequests()).toEqual([]);
    expect(stored()?.key).toBe("");
    const lines = said(spies);
    expect(lines.filter((line) => line.includes("line_mini_app_secret_invalid"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("secret-value");
  });

  it.each(["channel token", "key", "body of the key"])("answers after three seconds, whichever step LINE leaves open: %s", async (step) => {
    logs();
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => ms === 3000 ? deadline.signal : timeout(ms));
    const expired = () => new DOMException("expired", "TimeoutError");
    const open = (init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(expired()));
      deadline.abort();
    });
    if (step === "channel token") channelTokenAnswer = open;
    else if (step === "key") takeKeyAnswer = open;
    else takeKeyAnswer = (init) => new Response(new ReadableStream({
      pull: (controller) => {
        init?.signal?.addEventListener("abort", () => controller.error(expired()));
        deadline.abort();
      }
    }));
    expect((await bookMini()).status).toBe(201);
    expect(stored()?.key).toBe("");
  });

  it.each([
    ["the LIFF entrance", null, () => book(idToken({ aud: LIFF }), {}, keyed())],
    ["an environment without templates", "", () => bookMini({ LINE_MINI_APP_SECRETS_JSON: SECRETS })]
  ])("takes no key and asks LINE for nothing: %s", async (_name, saved, request) => {
    expect((await request()).status).toBe(201);
    expect(keyRequests()).toEqual([]);
    expect(stored()?.key).toBe(saved);
  });

  it("takes no key once the shop has answered", async () => {
    takeKeyAnswer = () => {
      d1.sqlite.exec("UPDATE reservations SET status = 'confirmed'");
      return Response.json({ notificationToken: "key-1" });
    };
    expect((await bookMini()).status).toBe(201);
    expect(stored()?.key).toBe("");
  });

  it("takes no second key for a repeated request", async () => {
    await bookMini();
    takeKeyAnswer = () => Response.json({ notificationToken: "key-2" });
    const repeated = await bookMini();
    expect(await repeated.json()).toMatchObject({ replayed: true });
    expect(keyRequests()).toHaveLength(2);
    expect(stored()?.key).toBe("mini:key-1");
  });

  it("answers 201 when the key cannot be stored", async () => {
    const spies = logs();
    d1.sqlite.exec("CREATE TRIGGER no_key BEFORE UPDATE OF line_service_token ON reservations BEGIN SELECT RAISE(ABORT, 'no'); END");
    expect((await bookMini()).status).toBe(201);
    expect(said(spies).join("\n")).toContain("line_service_token_write_failed");
    expect(stored()?.key).toBe("");
  });

  it("leaves the version and the time of the last change alone", async () => {
    let before: ReturnType<typeof stored>;
    takeKeyAnswer = () => {
      d1.sqlite.exec("UPDATE reservations SET updated_at = '2026-01-01 00:00:00'");
      before = stored();
      return Response.json({ notificationToken: "key-1" });
    };
    await bookMini();
    expect(stored()).toEqual({ ...before!, key: "mini:key-1" });
  });

  it("logs no key, token or secret", async () => {
    const spies = logs();
    await bookMini();
    d1.sqlite.close();
    d1 = createMigratedSqliteD1();
    takeKeyAnswer = () => new Response(`key-1 channel-token-value access-of-${LINE_USER_ID}`, { status: 500 });
    await bookMini();
    const all = said(spies).join("\n");
    expect(all).toContain("line_service_message_failed");
    for (const value of ["key-1", "channel-token-value", `access-of-${LINE_USER_ID}`, "mini-secret-value", "review-secret-value"]) {
      expect(all).not.toContain(value);
    }
  });
});
