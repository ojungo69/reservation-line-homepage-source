import { afterEach, describe, expect, it, vi } from "vitest";

import { parseMinimoConfig } from "../src/minimo/config";
import { formatMinimoDateTimeJst, parseMinimoSchedule } from "../src/minimo/schedule";
import { openSession, sealSession } from "../src/minimo/session";
import { MinimoClient, MinimoClientError } from "../src/minimo/client";
import { createMinimoFixture } from "./helpers/minimo";

afterEach(() => { vi.restoreAllMocks(); });

const key = btoa("k".repeat(32));

// Existing transport cases isolate schedule/login behavior; account identity has
// its own HTTP contract tests in minimo-identity.test.ts. `sent` still records the
// account check answered here, so a test can prove that nothing at all was sent.
function testClient(options: ConstructorParameters<typeof MinimoClient>[0], sent: string[] = []): MinimoClient {
  const fetchImpl = options.fetchImpl;
  return new MinimoClient({ ...options, pace: async () => {},
    fetchImpl: fetchImpl ? async (input, init) => {
      const path = new URL(String(input)).pathname;
      sent.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/v1/salontool/accounts") {
        return Response.json({ current_account: { salon_id: options.account.salonId } });
      }
      return fetchImpl(input, init);
    } : undefined
  });
}
const account = {
  storeId: "kyoto",
  salonId: "salon-test",
  password: "test-password",
  staff: [{ rimaUserId: "artist-test", resourceId: "resource-test", maxDurationMinutes: 90 }]
};
const enabled = (accounts: unknown = [account]) => ({
  MINIMO_SYNC_MODE: "preview",
  MINIMO_ACCOUNTS_JSON: JSON.stringify(accounts),
  MINIMO_SESSION_KEY: key
});

describe("Minimo configuration", () => {
  it("keeps unused malformed credentials disabled and defaults enabled intervals", () => {
    expect(parseMinimoConfig({ MINIMO_ACCOUNTS_JSON: "invalid", MINIMO_SESSION_KEY: "invalid" }))
      .toEqual({ mode: "off", accounts: [], sessionKey: "" });
    expect(parseMinimoConfig(enabled())).toEqual({
      mode: "preview", accounts: [{ ...account, intervalMinutes: 30, inboundIntervalMinutes: 20 }], sessionKey: key
    });
  });

  it("rejects ambiguous mappings and invalid secrets without disclosing input", () => {
    for (const env of [
      { ...enabled(), MINIMO_SYNC_MODE: "unknown" },
      { ...enabled(), MINIMO_SESSION_KEY: btoa("short") },
      enabled([{ ...account, unexpected: "secret-detail" }]),
      enabled([account, { ...account, storeId: "osaka", salonId: "another-salon" }]),
      enabled([{ ...account, staff: [...account.staff, account.staff[0]] }]),
      enabled([{ ...account, staff: [{ ...account.staff[0], maxDurationMinutes: 91 }] }]),
      enabled([{ ...account, intervalMinutes: 9 }]),
      enabled([{ ...account, intervalMinutes: null }]),
      enabled([{ ...account, inboundIntervalMinutes: 9 }]),
      // Outbound needs an inbound pass completed within the last 20 minutes, so a longer interval would throttle it.
      enabled([{ ...account, inboundIntervalMinutes: 21 }]),
      enabled([{ ...account, inboundIntervalMinutes: 1441 }]),
      enabled([{ ...account, inboundIntervalMinutes: null }])
    ]) {
      expect(() => parseMinimoConfig(env)).toThrow(/^Invalid Minimo configuration$/);
    }
  });

  it("validates all four isolated accounts and bounded values", () => {
    const four = ["kyoto", "osaka", "nagoya", "wakayama"].map((storeId) => ({
      ...account, storeId, salonId: `salon-${storeId}`, intervalMinutes: 1440,
      staff: [{ ...account.staff[0], resourceId: `resource-${storeId}` }]
    }));
    expect(parseMinimoConfig({ ...enabled(four), MINIMO_SYNC_MODE: "apply" }).accounts).toHaveLength(4);
    for (const accounts of [[], [...four, four[0]], [{ ...account, storeId: "unknown" }],
      [{ ...account, password: " " }], [{ ...account, salonId: "invalid\nsecret" }],
      [{ ...account, password: "x".repeat(1025) }], [{ ...account, staff: [] }],
      [{ ...account, staff: Array(21).fill(account.staff[0]) }],
      [account, { ...account, storeId: "osaka", staff: [{ ...account.staff[0], resourceId: "another" }] }],
      [account, { ...account, salonId: "another", staff: [{ ...account.staff[0], resourceId: "another" }] }],
      [{ ...account, staff: [{ ...account.staff[0], unrecognized: true }] }]
    ]) expect(() => parseMinimoConfig(enabled(accounts))).toThrow(/^Invalid Minimo configuration$/);
  });
});

const rawSchedule = (reservation: unknown[] = [{
  reservation_id: "booking-test", status: 1, visit_datetime: "2026-10-01 09:00:00",
  new_menu_entity: { time_required: 90, menu_name: "discard" },
  customer_profile: { new_entity: { phone_number: "discard", first_name: "discard" } }
}]) => ({ entries: [{
  staff: { rima_user_id: "artist-test", name: "discard" },
  schedule: ["2026-10-01 09:00:00", "2026-10-01T01:30:00.000Z"], reservation
}] });

describe("Minimo schedule parsing", () => {
  it("holds conflicting reservation and menu durations instead of shortening a booking", () => {
    const booking = rawSchedule().entries[0].reservation[0] as Record<string, unknown>;
    expect(() => parseMinimoSchedule(rawSchedule([{ ...booking, time_required: 120 }]), "2026-10-01"))
      .toThrow("Minimo reservation duration mismatch");
    expect(parseMinimoSchedule(rawSchedule([{ ...booking, time_required: 90 }]), "2026-10-01")
      .entries[0].reservations[0].endAt).toBe("2026-10-01T01:30:00.000Z");
  });

  it("preserves control and whitespace rejection across configuration, parsing and POST", async () => {
    const characters = Array.from({ length: 160 }, (_, point) => String.fromCodePoint(point)).concat([
      "\u00a0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003", "\u2004", "\u2005", "\u2006",
      "\u2007", "\u2008", "\u2009", "\u200a", "\u2027", "\u2028", "\u2029", "\u202f",
      "\u205f", "\u3000", "\ufefe", "\ufeff", "\uffff"
    ]);
    for (const character of characters) {
      const id = `artist${character}`;
      const point = character.codePointAt(0)!;
      const rejected = point < 32 || point === 127 || /\s/.test(character);
      const config = enabled([{ ...account, staff: [{ ...account.staff[0], rimaUserId: id }] }]);
      const raw = { entries: [{ staff: { rima_user_id: id }, schedule: [], reservation: [] }] };
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
        fetchImpl: (async () => new Response(null, { status: 204 })) as typeof fetch });
      const post = { date: "2026-10-01", entries: [{ staffId: id, openSlots: [], reservations: [] }] };
      if (rejected) {
        expect(() => parseMinimoConfig(config)).toThrow(/^Invalid Minimo configuration$/);
        expect(() => parseMinimoSchedule(raw, "2026-10-01")).toThrow("Invalid Minimo schedule");
        await expect(client.postSchedule(post)).rejects.toMatchObject({ code: "invalid_response" });
      } else {
        expect(parseMinimoConfig(config).accounts[0].staff[0].rimaUserId).toBe(id);
        expect(parseMinimoSchedule(raw, "2026-10-01").entries[0].staffId).toBe(id);
        await expect(client.postSchedule(post)).resolves.toBeUndefined();
      }
    }
  });

  it("writes back every slot it reads, even one whose UTC year is below 100", () => {
    const raw = { entries: [{ staff: { rima_user_id: "artist-test" }, schedule: ["0100-01-01 00:00:00"], reservation: [] }] };
    const [slot] = parseMinimoSchedule(raw, "0100-01-01").entries[0].openSlots;
    expect(formatMinimoDateTimeJst(slot, "0100-01-01")).toBe("0100-01-01 00:00:00");
  });

  it("rejects a malformed slot with the schedule error, not a RangeError from date arithmetic", () => {
    // The second has the canonical shape but no valid time (month 13), so it parses to NaN.
    for (const slot of ["garbage", "2026-13-01T00:00:00.000Z"]) {
      expect(() => formatMinimoDateTimeJst(slot, "2026-10-01")).toThrow("Invalid Minimo schedule");
    }
  });

  it("rejects a slot that rolls over, is off the 5-minute grid or falls on another JST date", () => {
    // Each case passes every other check: 30 February parses (as 2 March), so only the round trip catches it.
    for (const [slot, date] of [
      ["2026-02-30T00:00:00.000Z", "2026-03-02"],
      ["2026-10-01T00:01:00.000Z", "2026-10-01"],
      ["2026-10-01T00:00:00.000Z", "2026-10-02"]
    ]) {
      expect(() => formatMinimoDateTimeJst(slot, date)).toThrow("Invalid Minimo schedule");
    }
  });

  it("preserves the accepted date, time, fractional-second and timezone forms", () => {
    for (const slot of [
      "2026-10-01 09:00", "2026-10-01T09:00", "2026-10-01 09:00:00",
      "2026-10-01 09:00:00.0", "2026-10-01T09:00:00.00", "2026-10-01T09:00:00.000+09:00",
      "2026-10-01T09:00+0900", "2026-10-01T00:00Z", "2026-10-01T00:00:00.000Z",
      "2026-10-01T00:05:00+00:05"
    ]) {
      const raw = { entries: [{ staff: { rima_user_id: "artist-test" }, schedule: [slot], reservation: [] }] };
      expect(parseMinimoSchedule(raw, "2026-10-01").entries[0].openSlots).toEqual(["2026-10-01T00:00:00.000Z"]);
    }
    for (const slot of [
      "2026-10-01 09:00.0", "2026-10-01 09:00:0", "2026-10-01 09:00:00.0000",
      "2026-10-01 09:00+9:00", "2026-10-01 09:00+090", "2026-10-01 09:00+24:00",
      "2026-10-01 09:00+09:60", "2026-10-01 00:00z", "2026-10-01 09:00:00 +09:00"
    ]) {
      const raw = { entries: [{ staff: { rima_user_id: "artist-test" }, schedule: [slot], reservation: [] }] };
      expect(() => parseMinimoSchedule(raw, "2026-10-01")).toThrow("Invalid Minimo schedule");
    }
  });

  it("normalizes exact appointments and discards customer fields", () => {
    expect(parseMinimoSchedule(rawSchedule(), "2026-10-01")).toEqual({
      date: "2026-10-01", entries: [{
        staffId: "artist-test",
        openSlots: ["2026-10-01T00:00:00.000Z", "2026-10-01T01:30:00.000Z"],
        reservations: [{ id: "booking-test", staffId: "artist-test", status: "confirmed",
          startAt: "2026-10-01T00:00:00.000Z", endAt: "2026-10-01T01:30:00.000Z" }]
      }]
    });
    expect(parseMinimoSchedule(rawSchedule([
      { reservation_id: 7, status: 11 },
      { reservation_id: "unknown", status: "unknown", visit_datetime: "invalid" }
    ]), "2026-10-01").entries[0].reservations).toEqual([
      { id: "7", staffId: "artist-test", status: "cancelled", startAt: null, endAt: null },
      { id: "unknown", staffId: "artist-test", status: "ignored", startAt: null, endAt: null }
    ]);
  });

  it("keeps the time of negotiating and treated reservations and drops only an unreadable one", () => {
    const valid = rawSchedule().entries[0].reservation[0] as Record<string, unknown>;
    expect(parseMinimoSchedule(rawSchedule([0, 3, 10].map((status) => ({ ...valid, reservation_id: `held-${status}`, status }))),
      "2026-10-01").entries[0].reservations).toEqual([0, 3, 10].map((status) => ({ id: `held-${status}`, staffId: "artist-test",
      status: "held", startAt: "2026-10-01T00:00:00.000Z", endAt: "2026-10-01T01:30:00.000Z" })));
    expect(parseMinimoSchedule(rawSchedule([
      { reservation_id: "held-no-time", status: 3 },
      { ...valid, reservation_id: "held-bad-menu", status: 10, new_menu_entity: { time_required: 91 } },
      { ...valid, reservation_id: "held-mismatch", status: "0", time_required: 120 }
    ]), "2026-10-01").entries[0].reservations).toEqual(["held-no-time", "held-bad-menu", "held-mismatch"]
      .map((id) => ({ id, staffId: "artist-test", status: "held", startAt: null, endAt: null })));
  });

  it("rejects incomplete schedules and invalid appointments instead of guessing", () => {
    const valid = rawSchedule().entries[0].reservation[0] as Record<string, unknown>;
    for (const reservation of [
      { ...valid, visit_datetime: "2026-02-30 09:00:00" },
      { ...valid, visit_datetime: "2026-10-02 09:00:00" },
      { ...valid, visit_datetime: "2026-10-01 24:00:00" },
      { ...valid, visit_datetime: "2026-10-01 09:01:00" },
      { ...valid, visit_datetime: "2026-10-01 09:00:01" },
      { ...valid, visit_datetime: "2026-10-01T00:00:00.001Z" },
      { ...valid, new_menu_entity: {} },
      { ...valid, new_menu_entity: { time_required: "90" } },
      ...[0, 91, 90.5, 725].map((time_required) => ({ ...valid, new_menu_entity: { time_required } })),
      { ...valid, reservation_id: "secret\r\n" },
      { ...valid, artist_profile: { rima_user_id: "other-staff" } },
      { ...valid, artist_profile: { new_entity: { rima_user_id: "other-staff" } } }
    ]) expect(() => parseMinimoSchedule(rawSchedule([reservation]), "2026-10-01"))
      .toThrow("Invalid Minimo schedule");
    for (const value of [null, {}, { entries: null }, { entries: [{}] },
      { entries: [{ staff: { rima_user_id: "artist-test" }, schedule: [], reservation: null }] },
      { entries: Array(201).fill(rawSchedule().entries[0]) }
    ]) expect(() => parseMinimoSchedule(value, "2026-10-01")).toThrow("Invalid Minimo schedule");
    expect(() => parseMinimoSchedule({ entries: [] }, "2026-02-30")).toThrow("Invalid Minimo schedule");
  });

  it("rejects duplicate identities and equivalent duplicate slots", () => {
    const entry = rawSchedule().entries[0];
    for (const entries of [
      [entry, entry],
      [entry, { ...entry, staff: { rima_user_id: "another" } }],
      [{ ...entry, schedule: ["2026-10-01 09:00:00", "2026-10-01T00:00:00.000Z"] }],
      [{ ...entry, reservation: [...entry.reservation, ...entry.reservation] }]
    ]) expect(() => parseMinimoSchedule({ entries }, "2026-10-01")).toThrow("Invalid Minimo schedule");
  });
});

describe("encrypted Minimo sessions", () => {
  it("uses fresh authenticated ciphertext bound to the account context", async () => {
    const cookie = "minimo_salontool=test-session";
    const first = await sealSession(cookie, key, "kyoto:connection-test");
    const second = await sealSession(cookie, key, "kyoto:connection-test");
    expect(first).not.toEqual(second);
    expect(first).not.toContain("test-session");
    await expect(openSession(first, key, "kyoto:connection-test")).resolves.toBe(cookie);
    await expect(openSession(first, key, "osaka:connection-test")).rejects.toThrow("Invalid Minimo session");
    await expect(openSession(first.replace(/^v1/, "v2"), key, "kyoto:connection-test"))
      .rejects.toThrow("Invalid Minimo session");
    const parts = first.split(".");
    parts[2] = `${parts[2][0] === "A" ? "B" : "A"}${parts[2].slice(1)}`;
    await expect(openSession(parts.join("."), key, "kyoto:connection-test"))
      .rejects.toThrow("Invalid Minimo session");
    await expect(openSession(first, btoa("x".repeat(32)), "kyoto:connection-test"))
      .rejects.toThrow("Invalid Minimo session");
    await expect(sealSession("minimo_salontool=test\r\nInjected: secret", key, "test"))
      .rejects.toThrow("Invalid Minimo session");
    await expect(sealSession("minimo=csrf-only", key, "test")).rejects.toThrow("Invalid Minimo session");
    await expect(sealSession(cookie, "invalid-secret", "test")).rejects.toThrow("Invalid Minimo session");
    await expect(openSession("v1.".repeat(3000), key, "test")).rejects.toThrow("Invalid Minimo session");
  });
});

describe("Minimo HTTP boundary", () => {
  it("logs in at the fixed origin and serializes only canonical JST availability", async () => {
    const requests: Request[] = [];
    const responses = [
      new Response('<input name="csrf_token" value="csrf-test">', {
        headers: { "set-cookie": "minimo=csrf-cookie; Path=/" }
      }),
      new Response(null, { status: 302, headers: {
        location: "/salontool/home", "set-cookie": "minimo_salontool=test-session; Path=/"
      } }),
      Response.json(rawSchedule()),
      new Response(null, { status: 204 })
    ];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return responses.shift()!;
    }) as typeof fetch;
    const client = testClient({ account: parseMinimoConfig(enabled()).accounts[0], fetchImpl });
    const schedule = await client.getSchedule("2026-10-01");
    await client.postSchedule(schedule);
    expect(requests.map((request) => request.url)).toEqual([
      "https://minimodel.jp/salontool/login", "https://minimodel.jp/salontool/login",
      "https://minimodel.jp/api/v1/salontool/schedule?date=2026-10-01",
      "https://minimodel.jp/api/v1/salontool/schedule"
    ]);
    expect(requests.every((request) => request.redirect === "manual")).toBe(true);
    expect(await requests[1].text()).toBe("salon_id=salon-test&password=test-password&csrf_token=csrf-test");
    expect(await requests[3].json()).toEqual({ date: "2026-10-01", entries: [{
      rima_user_id: "artist-test", quick_reservation: ["2026-10-01 09:00:00", "2026-10-01 10:30:00"]
    }] });
    expect(client.sessionCookie).toBe("minimo=csrf-cookie; minimo_salontool=test-session");
  });

  it("reuses an encrypted-session cookie and permits only one 401 reauthentication", async () => {
    const requests: Request[] = [];
    const responses = [
      new Response("expired", { status: 401 }),
      new Response('<input value="csrf-test" type="hidden" name="csrf_token">'),
      new Response(null, { status: 303, headers: {
        location: "https://minimodel.jp/salontool/home", "set-cookie": "minimo_salontool=renewed; Path=/"
      } }),
      Response.json(rawSchedule()),
      new Response("expired again", { status: 401 })
    ];
    const client = testClient({ account: { ...account, intervalMinutes: 30 },
      cookie: "minimo_salontool=old", fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        return responses.shift()!;
      }) as typeof fetch });
    await client.getSchedule("2026-10-01");
    await expect(client.getSchedule("2026-10-02")).rejects.toMatchObject({ code: "auth_failed", status: 401 });
    await expect(client.getSchedule("2026-10-03")).rejects.toMatchObject({ code: "auth_failed", status: 401 });
    expect(requests).toHaveLength(5);
    expect(requests[0].headers.get("cookie")).toBe("minimo_salontool=old");
    expect(client.sessionCookie).toBe("minimo_salontool=renewed");
  });

  it.each([
    [202, { "x-amzn-waf-action": "challenge" }, "challenge"],
    [405, { "x-amzn-waf-action": "captcha" }, "challenge"],
    [202, {}, "auth_failed"]
  ] as const)("checks the WAF action on login status %i (%j) before sending credentials", async (status, headers, code) => {
    const sent: string[] = [];
    const client = testClient({ account: { ...account, intervalMinutes: 30 },
      fetchImpl: async () => new Response(null, { status, headers }) }, sent);
    await expect(client.getAccount()).rejects.toMatchObject({ code, status });
    await expect(client.getAccount()).rejects.toMatchObject({ code, status });
    expect(sent).toEqual(["GET /salontool/login"]);
  });

  it("stops on a challenge 401 instead of logging in again", async () => {
    const requests: Request[] = [];
    const client = testClient({ account: { ...account, intervalMinutes: 30 },
      cookie: "minimo_salontool=old", fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        return new Response("challenge", { status: 401, headers: { "cf-mitigated": "challenge" } });
      }) as typeof fetch });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "challenge", status: 401 });
    expect(requests).toHaveLength(1);
  });

  it("never logs in again or resends a schedule POST after a 401", async () => {
    const sent: string[] = [];
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
      fetchImpl: (async () => new Response("expired session", { status: 401 })) as typeof fetch }, sent);
    await expect(client.postSchedule(parseMinimoSchedule(rawSchedule(), "2026-10-01")))
      .rejects.toMatchObject({ code: "auth_failed", status: 401 });
    expect(sent).toEqual(["GET /api/v1/salontool/accounts", "POST /api/v1/salontool/schedule"]);
  });

  it.each([1, 2])("never retries a schedule read when reauthentication step %i expires the lease", async (expiredStep) => {
    let clock = 1000;
    const requests: Request[] = [];
    const responses = [
      new Response("expired session", { status: 401 }),
      new Response('<input name="csrf_token" value="csrf-test">'),
      new Response(null, { status: 302, headers: {
        location: "/salontool/home", "set-cookie": "minimo_salontool=renewed"
      } }),
      Response.json({ date: "2026-10-01", entries: [] })
    ];
    const client = testClient({ account: { ...account, intervalMinutes: 30 },
      cookie: "minimo_salontool=old", now: () => clock,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        if (requests.length - 1 === expiredStep) clock = 6000;
        else clock += 1000;
        return responses.shift()!;
      }) as typeof fetch });
    await expect(client.getSchedule("2026-10-01", 6000)).rejects.toMatchObject({ code: "aborted", message: "aborted" });
    expect(requests.map((request) => [new URL(request.url).pathname, request.method])).toEqual([
      ["/api/v1/salontool/schedule", "GET"], ["/salontool/login", "GET"],
      ...(expiredStep === 2 ? [["/salontool/login", "POST"]] : [])
    ]);
    // A login response that arrives after the deadline must not install its session.
    expect(client.sessionCookie).toBeNull();
  });

  it("treats a rate limit that carries a challenge as a challenge", async () => {
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
      fetchImpl: (async () => new Response(null, { status: 429,
        headers: { "cf-mitigated": "challenge", "retry-after": "60" } })) as typeof fetch });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "challenge", status: 429, retryAfterMs: 600_000 });
  });

  it.each([408, 425, 503])("respects Retry-After on transient HTTP %s without a global hold", async status => {
    const fetchImpl: typeof fetch = async () => new Response("busy", { status, headers: { "Retry-After": "86400" } });
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test", fetchImpl });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({
      code: "server_error", status, retryAfterMs: 86_400_000
    });
  });

  it("reports a plain server error as server_error, on a read and on the login page, but a challenge page served as one as a challenge", async () => {
    const answer = (body: string, headers: Record<string, string> = {}) =>
      (async () => new Response(body, { status: 503, headers })) as typeof fetch;
    // A cached session reads the schedule directly; without one, the login page answers first.
    for (const cookie of ["minimo_salontool=test", undefined]) {
      await expect(testClient({ account: { ...account, intervalMinutes: 30 }, cookie, fetchImpl: answer("maintenance") })
        .getSchedule("2026-10-01")).rejects.toMatchObject({ code: "server_error", status: 503 });
    }
    await expect(testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: answer('<html><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></html>', { "content-type": "text/html" }) })
      .getSchedule("2026-10-01")).rejects.toMatchObject({ code: "challenge", status: 503 });
  });

  it("reports a server error whose page cannot be read (too large, not UTF-8) as server_error, but keeps an oversized 200 a hold", async () => {
    const options = (fetchImpl: typeof fetch) => ({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test", fetchImpl });
    const big = (async () => new Response("x", { status: 503, headers: { "content-length": "2000000" } })) as typeof fetch;
    const streamed = (async () => new Response("x".repeat(1_048_577), { status: 503 })) as typeof fetch;
    const latin = (async () => new Response(new Uint8Array([0x83, 0x81, 0x83, 0x93]), { status: 503 })) as typeof fetch;
    for (const fetchImpl of [big, streamed, latin]) {
      await expect(testClient(options(fetchImpl)).getSchedule("2026-10-01")).rejects.toMatchObject({ code: "server_error", status: 503 });
    }
    // The login page has the smaller limit, and the same rule.
    await expect(testClient({ account: { ...account, intervalMinutes: 30 }, fetchImpl: (async () =>
      new Response("x".repeat(262_145), { status: 502 })) as typeof fetch }).getSchedule("2026-10-01"))
      .rejects.toMatchObject({ code: "server_error", status: 502 });
    await expect(testClient(options((async () => new Response("x", { status: 200, headers: { "content-length": "2000000" } })) as typeof fetch))
      .getSchedule("2026-10-01")).rejects.toMatchObject({ code: "body_too_large" });
  });

  // The first chunk arrives, then the connection drops while the body is read; with `delivered` false it drops before any byte.
  const cutOff = (status: number, reason: Error, headers: Record<string, string> = {}, delivered = true) => (async () => {
    let started = !delivered;
    return new Response(new ReadableStream({ pull(controller) {
      if (started) controller.error(reason);
      else { started = true; controller.enqueue(new TextEncoder().encode('{"entries":[')); }
    } }), { status, headers });
  }) as typeof fetch;

  it("respects a 503 delay even if its body is cut off", async () => {
    const fetchImpl = cutOff(503, new Error("disconnected"), { "Retry-After": "86400" });
    await expect(testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test", fetchImpl })
      .getSchedule("2026-10-01")).rejects.toMatchObject({ status: 503, retryAfterMs: 86_400_000 });
  });

  it("reports a body cut off mid-read as network_error, but keeps a complete body that is not UTF-8 a hold", async () => {
    const options = (fetchImpl: typeof fetch) => ({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test", fetchImpl });
    // Node's fetch reports a dropped connection as TypeError("terminated"); workerd's error is not a TypeError.
    for (const reason of [new TypeError("terminated"), new Error("Network connection lost.")]) {
      for (const status of [200, 503]) {
        for (const delivered of [true, false]) {
          await expect(testClient(options(cutOff(status, reason, {}, delivered))).getSchedule("2026-10-01"))
            .rejects.toMatchObject({ code: "network_error", status });
        }
      }
    }
    await expect(testClient(options((async () => new Response(new Uint8Array([0x83, 0x81, 0x83, 0x93]))) as typeof fetch))
      .getSchedule("2026-10-01")).rejects.toMatchObject({ code: "invalid_response", status: 200 });
  });

  it.each([200, 503])("stops the client when a schedule POST's %i answer is cut off, so the uncertain write is never sent again", async (status) => {
    const sent: string[] = [];
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: cutOff(status, new TypeError("terminated")) }, sent);
    const schedule = parseMinimoSchedule(rawSchedule(), "2026-10-01");
    // postSchedule must reject, never resolve: the sweep then leaves the day pending for operator reconcile.
    await expect(client.postSchedule(schedule)).rejects.toMatchObject({ code: "network_error", status });
    await expect(client.postSchedule(schedule)).rejects.toMatchObject({ code: "network_error", status });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "network_error", status });
    expect(sent).toEqual(["GET /api/v1/salontool/accounts", "POST /api/v1/salontool/schedule"]);
  });

  // A challenge page without the cf-mitigated header.
  const challengePage = (status: number, headers: Record<string, string> = {}) => (async () => new Response(
    '<html><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></html>',
    { status, headers: { "content-type": "text/html", ...headers } })) as typeof fetch;

  it("stops on a challenge page served as a 401 after one request, without logging in again", async () => {
    const sent: string[] = [];
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
      fetchImpl: challengePage(401) }, sent);
    // Only a 429 carries a cooldown; a challenged 401 must not invent one.
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "challenge", status: 401, retryAfterMs: null });
    expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
  });

  it("stops on a challenge page served as a 429, keeping the 429's cooldown", async () => {
    const sent: string[] = [];
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
      fetchImpl: challengePage(429, { "retry-after": "7200" }) }, sent);
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "challenge", status: 429, retryAfterMs: 7_200_000 });
    expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
  });

  it("keeps a 429 whose page is too large, not UTF-8, cut off, slow, aborted or late a rate limit with its cooldown", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(20));
    const headers = { "retry-after": "7200" };
    const controller = new AbortController();
    let clock = 1000;
    for (const [fetchImpl, options] of [
      [async () => new Response("x", { status: 429, headers: { ...headers, "content-length": "2000000" } }), {}],
      [async () => new Response("x".repeat(1_048_577), { status: 429, headers }), {}],
      [async () => new Response(new Uint8Array([0x83, 0x81, 0x83, 0x93]), { status: 429, headers }), {}],
      [cutOff(429, new TypeError("terminated"), headers), {}],
      [async () => new Response(new ReadableStream(), { status: 429, headers }), {}],
      [async () => { controller.abort("run-abort"); return new Response(new ReadableStream(), { status: 429, headers }); },
        { signal: controller.signal }],
      // The page arrives after the store's deadline.
      [async () => { clock = 6000; return new Response("slow down", { status: 429, headers }); }, { now: () => clock, deadline: 6000 }]
    ] as [typeof fetch, { signal?: AbortSignal; now?: () => number; deadline?: number }][]) {
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
        signal: options.signal, now: options.now, fetchImpl });
      await expect(client.getSchedule("2026-10-01", options.deadline))
        .rejects.toMatchObject({ code: "rate_limited", status: 429, retryAfterMs: 7_200_000 });
    }
  });

  const answer = (response: () => Response) => (async () => response()) as typeof fetch;
  const loginAnswers = () => [answer(() => new Response('<input name="csrf_token" value="csrf-test">')),
    answer(() => new Response(null, { status: 302, headers: { location: "/salontool/home", "set-cookie": "minimo_salontool=renewed" } }))];

  it("still logs in again once after a 401 whose page is too large, not UTF-8, cut off or slow", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(20));
    for (const expired of [
      answer(() => new Response("x", { status: 401, headers: { "content-length": "2000000" } })),
      answer(() => new Response("x".repeat(1_048_577), { status: 401 })),
      answer(() => new Response(new Uint8Array([0x83, 0x81, 0x83, 0x93]), { status: 401 })),
      cutOff(401, new TypeError("terminated")),
      answer(() => new Response(new ReadableStream(), { status: 401 }))
    ]) {
      const sent: string[] = [];
      const answers = [expired, ...loginAnswers(), answer(() => Response.json(rawSchedule()))];
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
        fetchImpl: ((input, init) => answers.shift()!(input, init)) as typeof fetch }, sent);
      await expect(client.getSchedule("2026-10-01")).resolves.toMatchObject({ date: "2026-10-01" });
      expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule", "GET /salontool/login",
        "POST /salontool/login", "GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
    }
  });

  // The login form with its reCAPTCHA badge placeholder, empty as observed, or `active` with a widget in it.
  const loginForm = (active: boolean) => '<html><input name="csrf_token" value="csrf-test"><div id="JS_inline_recaptcha" class="recaptcha-badge">'
    + (active ? '<iframe src="https://captcha.example.test/widget"></iframe>' : "") + "</div></html>";

  it("logs in again once when an expired session answers 401 with the login page and its empty badge", async () => {
    for (const active of [false, true]) {
      const sent: string[] = [];
      const expired = answer(() => new Response(loginForm(active), { status: 401, headers: { "content-type": "text/html" } }));
      const answers = [expired, ...loginAnswers(), answer(() => Response.json(rawSchedule()))];
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
        fetchImpl: ((input, init) => answers.shift()!(input, init)) as typeof fetch }, sent);
      if (active) {
        // Anything in the badge besides the observed empty placeholder is still a challenge.
        await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "challenge", status: 401 });
        expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
      } else {
        await expect(client.getSchedule("2026-10-01")).resolves.toMatchObject({ date: "2026-10-01" });
        expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule", "GET /salontool/login",
          "POST /salontool/login", "GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
      }
    }
  });

  it("keeps a 429 answered with the login page and its empty badge a rate limit with its cooldown", async () => {
    for (const active of [false, true]) {
      const sent: string[] = [];
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
        fetchImpl: answer(() => new Response(loginForm(active), { status: 429,
          headers: { "content-type": "text/html", "retry-after": "7200" } })) }, sent);
      // Anything in the badge besides the observed empty placeholder is still a challenge, with the 429's cooldown.
      await expect(client.getSchedule("2026-10-01"))
        .rejects.toMatchObject({ code: active ? "challenge" : "rate_limited", status: 429, retryAfterMs: 7_200_000 });
      expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
    }
  });

  it("keeps a 401 whose page is cut off auth_failed where a 401 stops: at login, after the one re-login and on a POST", async () => {
    const cut = cutOff(401, new TypeError("terminated"));
    const options = { account: { ...account, intervalMinutes: 30 } };
    const login: string[] = [];
    await expect(testClient({ ...options, fetchImpl: cut }, login).getSchedule("2026-10-01"))
      .rejects.toMatchObject({ code: "auth_failed", status: 401 });
    expect(login).toEqual(["GET /salontool/login"]);
    const again: string[] = [];
    const answers = [answer(() => new Response("expired", { status: 401 })), ...loginAnswers(), cut];
    await expect(testClient({ ...options, cookie: "minimo_salontool=old",
      fetchImpl: ((input, init) => answers.shift()!(input, init)) as typeof fetch }, again).getSchedule("2026-10-01"))
      .rejects.toMatchObject({ code: "auth_failed", status: 401 });
    expect(again).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule", "GET /salontool/login",
      "POST /salontool/login", "GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
    const post: string[] = [];
    await expect(testClient({ ...options, cookie: "minimo_salontool=old", fetchImpl: cut }, post)
      .postSchedule(parseMinimoSchedule(rawSchedule(), "2026-10-01"))).rejects.toMatchObject({ code: "auth_failed", status: 401 });
    expect(post).toEqual(["GET /api/v1/salontool/accounts", "POST /api/v1/salontool/schedule"]);
    // A POST 401 whose page arrives after the run is aborted or the store's deadline passed is still auth_failed.
    const controller = new AbortController();
    let clock = 1000;
    for (const [fetchImpl, extra, deadline] of [
      [async () => { controller.abort("run-abort"); return new Response(new ReadableStream(), { status: 401 }); }, { signal: controller.signal }, undefined],
      [async () => { clock = 6000; return new Response("expired", { status: 401 }); }, { now: () => clock }, 6000]
    ] as [typeof fetch, { signal?: AbortSignal; now?: () => number }, number | undefined][]) {
      await expect(testClient({ ...options, ...extra, cookie: "minimo_salontool=old", fetchImpl })
        .postSchedule(parseMinimoSchedule(rawSchedule(), "2026-10-01"), deadline)).rejects.toMatchObject({ code: "auth_failed", status: 401 });
    }
  });

  it("does not take cookies from a 401 or a 429 answer", async () => {
    for (const [status, code] of [[401, "auth_failed"], [429, "rate_limited"]] as const) {
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
        fetchImpl: (async () => new Response("slow down", { status, headers: { "set-cookie": "minimo_salontool=bad" } })) as typeof fetch });
      await expect(client.postSchedule(parseMinimoSchedule(rawSchedule(), "2026-10-01"))).rejects.toMatchObject({ code, status });
      expect(client.sessionCookie).toBe("minimo_salontool=old");
    }
  });

  it("keeps the empty reCAPTCHA badge on a server error a challenge, as only a 401 or 429 page may carry it", async () => {
    for (const status of [500, 503]) {
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=old",
        fetchImpl: answer(() => new Response(loginForm(false), { status, headers: { "content-type": "text/html" } })) });
      await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "challenge", status });
    }
  });

  it("rejects expired write and read-back deadlines before any login or HTTP dispatch", async () => {
    const sent: string[] = [];
    for (const cookie of [undefined, "minimo_salontool=cached"]) {
      for (const deadline of [1000, 999, NaN]) {
        const options = { account: { ...account, intervalMinutes: 30 }, cookie, now: () => 1000,
          fetchImpl: (async () => new Response(null, { status: 204 })) as typeof fetch };
        await expect(testClient(options, sent).postSchedule(parseMinimoSchedule(rawSchedule(), "2026-10-01"), deadline))
          .rejects.toMatchObject({ code: "aborted" });
        await expect(testClient(options, sent).getSchedule("2026-10-01", deadline))
          .rejects.toMatchObject({ code: "aborted" });
      }
    }
    // The account check counts too: a cached session must not send it either.
    expect(sent).toEqual([]);
  });

  it("rejects credential redirects without following or sending another request", async () => {
    const requests: Request[] = [];
    const responses = [new Response('<input name="csrf_token" value="csrf-test">'),
      new Response(null, { status: 302, headers: {
        location: "https://other.invalid/salontool/home", "set-cookie": "minimo_salontool=untrusted"
      } })];
    const client = testClient({ account: { ...account, intervalMinutes: 30 },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Request(input, init));
        return responses.shift()!;
      }) as typeof fetch });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "redirect", status: 302 });
    await expect(client.getSchedule("2026-10-01")).rejects.toBeInstanceOf(MinimoClientError);
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => new URL(request.url).origin === "https://minimodel.jp" && request.redirect === "manual"))
      .toBe(true);
    expect(client.sessionCookie).toBeNull();
  });

  it.each([
    [403, {}, "forbidden"],
    [302, { location: "/salontool/login" }, "redirect"],
    [200, { "cf-mitigated": "challenge" }, "challenge"]
  ])("stops a cached session on restriction %i", async (status, headers, code) => {
    const sent: string[] = [];
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: (async () => new Response(body, { status, headers })) as typeof fetch }, sent);
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code, status });
    await expect(client.getSchedule("2026-10-02")).rejects.toMatchObject({ code, status });
    expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
    expect(cancelled).toBe(true);
  });

  it.each([
    ["120", 600_000], ["172800", 172_800_000], ["0000000086400", 86_400_000],
    ["9".repeat(400), 8_640_000_000_000_000],
    ["Thu, 01 Oct 2026 03:00:00 GMT", 10_800_000], ["invalid", 600_000]
  ])("preserves Retry-After %s and stops subsequent requests", async (header, delay) => {
    const sent: string[] = [];
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      now: () => Date.parse("2026-10-01T00:00:00Z"),
      fetchImpl: (async () => new Response("secret-response", {
        status: 429, headers: { "retry-after": header }
      })) as typeof fetch }, sent);
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({
      name: "MinimoClientError", message: "rate_limited", code: "rate_limited", status: 429, retryAfterMs: delay
    });
    await expect(client.getSchedule("2026-10-02")).rejects.toMatchObject({ code: "rate_limited" });
    expect(sent).toEqual(["GET /api/v1/salontool/accounts", "GET /api/v1/salontool/schedule"]);
  });

  it("requires a real session cookie after login and never treats CSRF as authentication", async () => {
    const responses = [new Response('<input name="csrf_token" value="page-csrf">', { headers: {
      "set-cookie": "minimo=anonymous-session; Path=/"
    } }), new Response(null, { status: 302, headers: { location: "/salontool/home" } })];
    const client = testClient({ account: { ...account, intervalMinutes: 30 },
      fetchImpl: (async () => responses.shift()!) as typeof fetch });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "auth_failed" });
    expect(responses).toHaveLength(0);
    expect(client.sessionCookie).toBeNull();
  });

  it("reports account_unavailable only for a 404 from the account check, not from the login page or its POST", async () => {
    const page = () => new Response('<input name="csrf_token" value="csrf-test">');
    const missing = () => new Response(null, { status: 404 });
    const cases: [string | undefined, Response[], string][] = [
      [undefined, [missing()], "auth_failed"],
      [undefined, [page(), missing()], "auth_failed"],
      // The single re-login after a cached session expired.
      ["minimo_salontool=old", [new Response(null, { status: 401 }), missing()], "auth_failed"],
      // ... and the re-login's POST.
      ["minimo_salontool=old", [new Response(null, { status: 401 }), page(), missing()], "auth_failed"],
      [undefined, [page(), new Response(null, { status: 302, headers: { location: "/salontool/home",
        "set-cookie": "minimo_salontool=test" } }), missing()], "account_unavailable"]
    ];
    for (const [cookie, responses, code] of cases) {
      // A raw client: testClient answers the account check itself.
      const client = new MinimoClient({ account: { ...account, intervalMinutes: 30 }, cookie, pace: async () => {},
        fetchImpl: (async () => responses.shift()!) as typeof fetch });
      await expect(client.getAccount()).rejects.toMatchObject({ code, status: 404 });
      expect(responses).toHaveLength(0);
    }
    // Any other unexpected status from the account check stays invalid_response with its own status.
    for (const status of [400, 410]) {
      const client = new MinimoClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test", pace: async () => {},
        fetchImpl: (async () => new Response(null, { status })) as typeof fetch });
      await expect(client.getAccount()).rejects.toMatchObject({ code: "invalid_response", status });
    }
  });

  it("takes the login CSRF token only from the login page, never from a minimo cookie", async () => {
    const requests: string[] = [];
    // The observed anonymous cookie is opaque base64url; a page without the hidden token cannot log in.
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return requests.length === 1 ? new Response("login page without a token", { headers: {
        "set-cookie": `minimo=${btoa(JSON.stringify({ csrf_token: "cookie-csrf" }))}.signature; Path=/`
      } }) : new Response(null, { status: 302, headers: { location: "/salontool/home" } });
    }) as typeof fetch;
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, fetchImpl });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "auth_failed" });
    expect(requests).toEqual(["GET /salontool/login"]);
  });

  it("respects cookie deletion but lets Max-Age override Expires", async () => {
    const responses = [
      Response.json(rawSchedule(), { headers: {
        "set-cookie": "minimo_salontool=renewed; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=600"
      } }),
      Response.json(rawSchedule(), { headers: { "set-cookie": "minimo_salontool=deleted; Max-Age=0" } })
    ];
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: (async () => responses.shift()!) as typeof fetch });
    await client.getSchedule("2026-10-01");
    expect(client.sessionCookie).toBe("minimo_salontool=renewed");
    await client.getSchedule("2026-10-01");
    expect(client.sessionCookie).toBeNull();
  });

  it("refuses malformed schedules, challenge pages and unexpected POST success", async () => {
    for (const response of [
      Response.json({ entries: null }),
      new Response('<html><div class="g-recaptcha">secret</div></html>', { headers: { "content-type": "text/html" } })
    ]) {
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
        fetchImpl: (async () => response) as typeof fetch });
      await expect(client.getSchedule("2026-10-01")).rejects.toBeInstanceOf(MinimoClientError);
    }
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: (async () => new Response("unexpected", { status: 200 })) as typeof fetch });
    await expect(client.postSchedule(parseMinimoSchedule(rawSchedule(), "2026-10-01")))
      .rejects.toMatchObject({ code: "invalid_response", status: 200 });
  });

  it("counts a schedule POST as sent on 204 or on a 200 with no body or JSON, leaving the outcome to the read-back", async () => {
    // The salon tool's other writes answer 200 with JSON; the status of this one has not been observed.
    for (const response of [new Response(null, { status: 204 }), new Response(null, { status: 200 }), Response.json({ ok: true })]) {
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
        fetchImpl: (async () => response) as typeof fetch });
      await expect(client.postSchedule(parseMinimoSchedule(rawSchedule(), "2026-10-01"))).resolves.toBeUndefined();
    }
    // A read still has to answer 200: a 204 to a GET is not this API.
    const noContent = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: (async () => new Response(null, { status: 204 })) as typeof fetch });
    await expect(noContent.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "invalid_response", status: 204 });
  });

  it("bounds streamed and declared response sizes and cancels rejected bodies", async () => {
    for (const declared of [true, false]) {
      let cancelled = false;
      const body = new ReadableStream({
        start(controller) { if (!declared) controller.enqueue(new Uint8Array(1_048_577)); },
        cancel() { cancelled = true; }
      });
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
        fetchImpl: (async () => new Response(body, { headers: declared ? { "content-length": "1048577" } : {} })) as typeof fetch });
      await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "body_too_large" });
      expect(cancelled).toBe(true);
    }
    const login = testClient({ account: { ...account, intervalMinutes: 30 },
      fetchImpl: (async () => new Response("x".repeat(262_145))) as typeof fetch });
    await expect(login.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "body_too_large" });
  });

  it("retains the request deadline through a stalled body and combines the run abort", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => nativeTimeout(20));
    let cancelled = false;
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: (async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }))) as typeof fetch });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "timeout", status: 200 });
    expect(cancelled).toBe(true);
    const controller = new AbortController();
    const aborted = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      signal: controller.signal, fetchImpl: (async () => {
        controller.abort("secret-abort-reason");
        return new Response(new ReadableStream());
      }) as typeof fetch });
    await expect(aborted.getSchedule("2026-10-01")).rejects.toMatchObject({ code: "aborted", message: "aborted" });
  });

  it("joins the abort to one race per body, so a body sent in many chunks piles no reaction per chunk on it", async () => {
    const text = JSON.stringify(rawSchedule()).padEnd(2000);
    // The most races any one promise joined; each race leaves a reaction on it until the read ends.
    let listeners = 0;
    const mostJoined = async (chunks: number) => {
      listeners = 0;
      const joined = new Map<unknown, number>();
      const race = Promise.race.bind(Promise);
      const listen = EventTarget.prototype.addEventListener;
      const spyListen = vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(function (this: EventTarget, ...args: Parameters<typeof listen>) {
        if (this instanceof AbortSignal && args[0] === "abort") listeners += 1;
        return listen.apply(this, args);
      });
      const spy = vi.spyOn(Promise, "race").mockImplementation(((values: Iterable<unknown>) => {
        const list = [...values];
        for (const value of list) joined.set(value, (joined.get(value) ?? 0) + 1);
        return race(list);
      }) as typeof Promise.race);
      const size = Math.ceil(text.length / chunks);
      let offset = 0;
      const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
        fetchImpl: (async () => new Response(new ReadableStream({ pull(controller) {
          if (offset >= text.length) controller.close();
          else controller.enqueue(new TextEncoder().encode(text.slice(offset, offset += size)));
        } }))) as typeof fetch });
      await expect(client.getSchedule("2026-10-01")).resolves.toMatchObject({ date: "2026-10-01" });
      spy.mockRestore();
      spyListen.mockRestore();
      return { raced: Math.max(0, ...joined.values()), listeners };
    };
    // Neither the races on one promise nor the abort listeners grow with the number of chunks.
    expect(await mostJoined(1000)).toEqual(await mostJoined(10));
  });

  it("rejects invalid session headers and sanitizes fetch exceptions", async () => {
    for (const cookie of ["minimo=csrf-only", "minimo_salontool=\r\nInjected: secret", "minimo_salontool=a; minimo_salontool=b",
      "minimo_salontool=", `minimo_salontool=a; ${Array.from({ length: 20 }, (_, n) => `extra${n}=b`).join("; ")}`,
      `minimo_salontool=a; ${"n".repeat(129)}=b`]) {
      expect(() => testClient({ account: { ...account, intervalMinutes: 30 }, cookie }))
        .toThrow(expect.objectContaining({ name: "MinimoClientError", code: "invalid_session" }));
    }
    const client = testClient({ account: { ...account, intervalMinutes: 30 }, cookie: "minimo_salontool=test",
      fetchImpl: (async () => { throw new Error("password=secret cookie=secret"); }) as typeof fetch });
    await expect(client.getSchedule("2026-10-01")).rejects.toMatchObject({ message: "network_error", status: 0 });
  });
});

describe("Minimo test fixture", () => {
  it("answers only the real schedule path, so a mistyped client URL fails the fixture tests", async () => {
    const fixture = createMinimoFixture("apply");
    const salon = fixture.accounts[0].salonId;
    const headers = { Cookie: `minimo_salontool=synthetic-${salon}` };
    const body = JSON.stringify({ date: "2026-10-01", entries: [{ rima_user_id: fixture.accounts[0].staff[0].rimaUserId, quick_reservation: [] }] });
    const typo = "https://minimodel.jp/api/v1/salontool/schedule-typo";
    expect((await fixture.fetchImpl(typo, { method: "POST", headers, body })).ok).toBe(false);
    expect((await fixture.fetchImpl(`${typo}?date=2026-10-01`, { headers })).ok).toBe(false);
    expect(fixture.remote.size).toBe(0);
  });
});
