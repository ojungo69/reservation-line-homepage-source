import { generateKeyPairSync, verify } from "node:crypto";
import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerBindings } from "../src/bindings";
import { notifyAppDevices, sendDueAppNotices } from "../src/notifications/apns";
import { OperationsHealth } from "../src/operations-health";
import type { AppEnvironment } from "../src/routes/types";
import { createAppFixture } from "./helpers/app-device";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// No environment has the group yet, so it is switched on here.
const groups = vi.hoisted(() => ({ push: true }));
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (...[env, group]: Parameters<typeof real.isAppApiEnabled>) => (group === "push" ? groups.push : real.isAppApiEnabled(env, group)) };
});

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const now = Date.parse("2027-01-10T05:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
/** As the table's own default writes it: no T, no Z, whole seconds. */
const stored = (ms: number) => iso(ms).slice(0, 19).replace("T", " ");

const newKey = (namedCurve = "P-256") => generateKeyPairSync("ec", { namedCurve });
const pem = (key: ReturnType<typeof newKey>) => key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const signingKey = newKey();
const keyJson = (parts: Record<string, unknown> = {}) => JSON.stringify({ teamId: "TEAM000001", keyId: "KEY0000001", privateKey: pem(signingKey), topic: "example.invalid.app", ...parts });

type Sent = { url: string; init: RequestInit; headers: Record<string, string>; body: { aps: Record<string, unknown>; booking: string } };
type Apple = (request: Sent) => Response | Promise<Response>;
const accept: Apple = () => new Response(null, { status: 200 });
const refuse = (status: number, reason?: unknown): Apple => () => new Response(reason === undefined ? null : JSON.stringify({ reason }), { status });

let db: SqliteD1Database;
let phone: ReturnType<typeof createAppFixture>;
let env: WorkerBindings;
let sent: Sent[];
let apple: Apple;
let logged: unknown[][];

const addDevice = (id: string, token: string, environment = "production") => {
  phone.addDevice(id, { paired: true, publicKey: id.padEnd(87, "A") });
  setDevice(id, `push_token = '${token}', push_environment = '${environment}', last_seen_at = '${iso(now)}'`);
};
const setDevice = (id: string, set: string) => db.sqlite.exec(`UPDATE app_devices SET ${set} WHERE id = '${id}'`);
const address = (id = "device-1") => {
  const row = db.sqlite.prepare("SELECT push_token, push_environment FROM app_devices WHERE id = ?").get(id);
  return row?.push_token && `${row.push_environment}:${row.push_token}`;
};

/** A request as the public form stores it. Its deadline is a day after it was made, and the visit is in two days. */
const ask = (id: string, values: { at?: number; start?: number; expires?: number | null; status?: string; told?: string; warned?: string; changed?: number } = {}) => {
  const at = values.at ?? now - 5 * MINUTE, start = values.start ?? now + 2 * DAY;
  db.sqlite.prepare("INSERT INTO customers (id, display_name, phone_normalized) VALUES (?, '山田花子', ?)").run(id, `0901234${String(db.sqlite.prepare("SELECT COUNT(*) AS n FROM customers").get()?.n).padStart(4, "0")}`);
  db.sqlite.prepare(`
    INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes, pending_expires_at, created_at, app_request_pushed_at, app_expiring_pushed_at, updated_at)
    VALUES (?1, ?1, 'kyoto', 'service_kyoto_default_60', ?1, 'resource_kyoto_calendar', 'web_line', ?2, ?3, ?4, 60, ?5, ?6, ?7, ?8, ?9)
  `).run(id, values.status ?? "pending_approval", iso(start), iso(start + HOUR), values.expires === null ? null : iso(values.expires ?? at + DAY), stored(at), values.told ?? null, values.warned ?? null, stored(values.changed ?? at));
};
const move = (start: number, id = "r1") => db.sqlite.prepare("UPDATE reservations SET start_at = ?, end_at = ? WHERE id = ?").run(iso(start), iso(start + HOUR), id);
const booking = (id = "r1") => db.sqlite.prepare("SELECT * FROM reservations WHERE id = ?").get(id);
const marks = (id = "r1") => [booking(id)?.app_request_pushed_at, booking(id)?.app_expiring_pushed_at];

const tick = (at = now) => sendDueAppNotices(env, env.DB, at);
/** The first notice, as the public form's route starts it. Resolves with what it handed to waitUntil. */
const first = (id = "r1") => {
  const waiting: Promise<unknown>[] = [];
  notifyAppDevices({ env, executionCtx: { waitUntil: (work: Promise<unknown>) => { waiting.push(work); } } } as unknown as Context<AppEnvironment>, id);
  return waiting;
};
const titles = () => sent.map(({ body }) => [body.booking, (body.aps.alert as { title: string }).title]);
const NEW = "新しい申込み", SOON = "返事の期限が近づいています";

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  groups.push = true;
  sent = [];
  apple = accept;
  logged = [];
  db = createMigratedSqliteD1();
  phone = createAppFixture(db);
  const access = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.includes(".cloudflareaccess.com")) return access(input, init);
    const request = { url, init, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    sent.push(request);
    return apple(request);
  }));
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...line) => { logged.push(line); });
  db.sqlite.exec("UPDATE stores SET name = '京都店' WHERE id = 'kyoto'");
  setDevice("device-1", `push_token = 'ab12', push_environment = 'production', last_seen_at = '${iso(now)}'`);
  env = { ENVIRONMENT: "staging", DB: db as unknown as D1Database, APNS_KEY_JSON: keyJson() } as WorkerBindings;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.sqlite.close();
});

describe("which devices hear of a request", () => {
  const daysAgo = (days: number) => iso(now - days * DAY);
  // States the table or its triggers would not allow are forced, so that each part of the condition is tried by itself.
  it.each<[string, boolean, string]>([
    ["paired and in use", true, ""],
    ["last used 89 days ago", true, `UPDATE app_devices SET last_seen_at = '${daysAgo(89)}'`],
    ["last used 91 days ago", false, `UPDATE app_devices SET last_seen_at = '${daysAgo(91)}'`],
    ["paired 89 days ago and never used", true, `UPDATE app_devices SET last_seen_at = NULL, paired_at = '${daysAgo(89)}'`],
    ["paired 91 days ago and never used", false, `UPDATE app_devices SET last_seen_at = NULL, paired_at = '${daysAgo(91)}'`],
    ["last used at a time nobody can read", false, "UPDATE app_devices SET last_seen_at = 'soon'"],
    ["not paired yet", false, "UPDATE app_devices SET paired_at = NULL"],
    ["paired without a key", false, "UPDATE app_devices SET public_key = NULL"],
    ["stopped", false, `UPDATE app_devices SET stopped_at = '${daysAgo(0)}'`],
    ["of a person who was turned off", false, "UPDATE admin_users SET active = 0"],
    ["of an owner", false, "UPDATE admin_users SET role = 'owner'"],
    ["of a store login", false, "UPDATE admin_users SET role = 'staff'"],
    ["of a machine", false, "UPDATE admin_users SET is_service_token = 1"]
  ])("a device %s: %s, the same as the app's API lets it in", async (_name, usable, sql) => {
    db.sqlite.exec(`
      PRAGMA ignore_check_constraints = ON;
      DROP TRIGGER trg_app_devices_forward_only; DROP TRIGGER trg_admin_users_stop_app_devices;
      ${sql};
    `);
    ask("r1");
    await tick();
    expect(sent).toHaveLength(usable ? 1 : 0);
    const { status } = await phone.send("PUT", "/device", { pushToken: null });
    expect(status).toBe(usable ? 200 : 401);
  });

  it("is told on every device with an address, each through the host its build belongs to", async () => {
    addDevice("device-2", "cd34", "sandbox");
    phone.addDevice("device-3", { paired: true, publicKey: "C".repeat(87) });
    ask("r1");
    await tick();
    expect(sent.map(({ url }) => url)).toEqual(["https://api.push.apple.com/3/device/ab12", "https://api.sandbox.push.apple.com/3/device/cd34"]);
  });
});

describe("what a notice says", () => {
  it("is the store and the time of the visit, with nothing about the customer", async () => {
    ask("other", { told: iso(now) });
    ask("r1", { start: Date.parse("2027-01-12T05:00:00.000Z") });
    await Promise.all(first());
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual({
      aps: {
        alert: { title: NEW, body: "京都店 1月12日(火) 14:00" }, sound: "default", badge: 2, "thread-id": "kyoto", "interruption-level": "time-sensitive"
      },
      booking: "r1"
    });
    expect(sent[0].headers).toEqual({
      authorization: expect.stringMatching(/^bearer [\w-]+\.[\w-]+\.[\w-]{86}$/),
      "apns-topic": "example.invalid.app",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String((now + HOUR) / SECOND),
      "apns-collapse-id": "request:r1"
    });
    expect(sent[0].init).toMatchObject({ method: "POST", redirect: "manual" });
  });

  it("gives the time on the clock of the store", async () => {
    db.sqlite.exec("UPDATE stores SET timezone = 'Pacific/Honolulu' WHERE id = 'kyoto'");
    ask("r1", { start: Date.parse("2027-01-12T05:00:00.000Z") });
    await tick();
    expect(sent[0].body.aps.alert).toEqual({ title: NEW, body: "京都店 1月11日(月) 19:00" });
  });

  it("takes the place of the first one when the deadline is near, and is not kept beyond the deadline", async () => {
    ask("r1", { at: now - 23 * HOUR - 30 * MINUTE, told: iso(now - 23 * HOUR) });
    await tick();
    expect(titles()).toEqual([["r1", SOON]]);
    expect(sent[0].headers).toMatchObject({ "apns-collapse-id": "request:r1", "apns-expiration": String((now + 30 * MINUTE) / SECOND) });
  });
});

describe("the token a notice is sent with", () => {
  const parts = ({ headers }: Sent) => {
    const [header, claims, signature] = headers.authorization.slice("bearer ".length).split(".");
    const read = (text: string) => JSON.parse(Buffer.from(text, "base64url").toString());
    return { header: read(header), claims: read(claims), signed: `${header}.${claims}`, signature: Buffer.from(signature, "base64url") };
  };
  const step = 40 * MINUTE, start = Math.floor(now / step) * step;

  it("is signed by the key in the form a JWT needs, and says who and when", async () => {
    ask("r1");
    await tick(start + 39 * MINUTE);
    const { header, claims, signed, signature } = parts(sent[0]);
    expect(header).toEqual({ alg: "ES256", kid: "KEY0000001" });
    expect(claims).toEqual({ iss: "TEAM000001", iat: start / SECOND });
    expect(signature).toHaveLength(64);
    expect(verify("sha256", Buffer.from(signed), { key: signingKey.publicKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
  });

  it("stays the same for 40 minutes, for both hosts, and until the key changes", async () => {
    addDevice("device-2", "cd34", "sandbox");
    apple = refuse(503);
    ask("r1", { at: start - 5 * MINUTE });
    for (const at of [start, start + step - 1, start + step]) await tick(at);
    const tokens = sent.map(({ headers }) => headers.authorization);
    expect(new Set(tokens.slice(0, 4)).size).toBe(1);
    expect(new Set(tokens.slice(4)).size).toBe(1);
    expect(tokens[4]).not.toBe(tokens[0]);
    expect(sent.map((request) => parts(request).claims.iat * SECOND)).toEqual([start, start, start, start, start + step, start + step]);

    env.APNS_KEY_JSON = keyJson({ keyId: "KEY0000002" });
    await tick(start + step);
    expect(parts(sent[6]).header.kid).toBe("KEY0000002");
  });
});

describe("what Apple answers", () => {
  // [answer, the request is marked, the address is kept]
  it.each<[string, Apple, boolean, boolean]>([
    ["200", accept, true, true],
    ["200 with a body", () => new Response("{}"), true, true],
    ["410 Unregistered", refuse(410, "Unregistered"), false, false],
    ["410 without a word", refuse(410), false, false],
    ["400 BadDeviceToken", refuse(400, "BadDeviceToken"), false, false],
    // A wrong topic in our own key gets this answer for every device.
    ["400 DeviceTokenNotForTopic", refuse(400, "DeviceTokenNotForTopic"), false, true],
    ["400 BadCollapseId", refuse(400, "BadCollapseId"), false, true],
    ["400 without a word", refuse(400), false, true],
    ["400 with a reason that is no text", refuse(400, ["BadDeviceToken"]), false, true],
    ["400 with a body that is no JSON", () => new Response("BadDeviceToken", { status: 400 }), false, true],
    ["403 InvalidProviderToken", refuse(403, "InvalidProviderToken"), false, true],
    ["403 BadDeviceToken", refuse(403, "BadDeviceToken"), false, true],
    ["404", refuse(404, "BadPath"), false, true],
    ["429", refuse(429, "TooManyRequests"), false, true],
    ["500", refuse(500, "InternalServerError"), false, true],
    ["503 Unregistered", refuse(503, "Unregistered"), false, true],
    ["a redirect", () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } }), false, true],
    ["another success", () => new Response(null, { status: 202 }), false, true],
    ["nothing, the connection broke", () => { throw new TypeError("fetch failed"); }, false, true],
    ["nothing in time", () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, false, true]
  ])("%s", async (_name, answer, marked, kept) => {
    apple = answer;
    ask("r1");
    await Promise.all(first());
    expect(sent).toHaveLength(1);
    expect(marks()).toEqual([marked ? iso(now) : null, null]);
    expect(address()).toBe(kept ? "production:ab12" : null);
  });

  it.each([
    ["another address", "push_token = 'ff99'", "production:ff99"],
    ["the same address for another build", "push_environment = 'sandbox'", "sandbox:ab12"]
  ])("leaves %s alone that the app stored in the meantime", async (_name, set, kept) => {
    apple = (request) => {
      setDevice("device-1", set);
      return refuse(410, "Unregistered")(request);
    };
    ask("r1");
    await tick();
    expect(address()).toBe(kept);
  });

  it("forgets only the address that was refused", async () => {
    addDevice("device-2", "cd34");
    apple = (request) => (request.url.endsWith("ab12") ? refuse(410, "Unregistered") : accept)(request);
    ask("r1");
    await tick();
    expect([address("device-1"), address("device-2")]).toEqual([null, "production:cd34"]);
    expect(marks()).toEqual([iso(now), null]);
  });

  it("is waited for ten seconds, and a device that never answers holds up neither the other one nor the mark", async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal), asked = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
    addDevice("device-2", "cd34");
    apple = ({ url, init }) => (url.endsWith("cd34") ? new Response(null, { status: 200 })
      : new Promise((_resolve, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason)); }));
    ask("r1");
    await tick();
    expect(asked.mock.calls).toEqual([[10 * SECOND], [10 * SECOND]]);
    expect(marks()).toEqual([iso(now), null]);
    expect(address()).toBe("production:ab12");
  });

  it("is read no further than a reason goes, and every connection is let go", async () => {
    let pulls = 0;
    const cancelled: string[] = [];
    const long = (name: string) => new ReadableStream<Uint8Array>({
      pull: (stream) => { if (++pulls > 50) stream.close(); else stream.enqueue(new Uint8Array(700).fill(32)); }, cancel: () => { cancelled.push(name); }
    }, { highWaterMark: 0 });
    addDevice("device-2", "cd34");
    apple = ({ url }) => (url.endsWith("ab12") ? new Response(long("refused"), { status: 400 }) : new Response(long("accepted"), { status: 200 }));
    ask("r1");
    await tick();
    expect(pulls).toBeLessThanOrEqual(2);
    expect(cancelled.sort()).toEqual(["accepted", "refused"]);
    expect(address()).toBe("production:ab12");
  });
});

describe("the mark on the request", () => {
  it("says when a device took the notice, not when sending began", async () => {
    ask("r1");
    apple = (request) => { vi.setSystemTime(now + 3 * SECOND); return accept(request); };
    await tick();
    expect(marks()).toEqual([iso(now + 3 * SECOND), null]);
  });

  it("is of the deadline it was sent for: a later one has its own notice, whatever moved the visit", async () => {
    ask("r1", { at: now - 4 * HOUR, start: now + HOUR, told: iso(now - 4 * HOUR) });
    await tick();
    move(now + 4 * HOUR);
    await tick(now + 2 * HOUR);
    expect(sent).toHaveLength(1);
    await tick(now + 3 * HOUR);
    await tick(now + 3 * HOUR + 10 * MINUTE);
    expect(sent).toHaveLength(2);
    expect(marks()).toEqual([iso(now - 4 * HOUR), iso(now + 3 * HOUR)]);
  });

  it("holds for a deadline that a change of the visit left alone", async () => {
    ask("r1", { at: now - 23 * HOUR, start: now + 10 * HOUR, told: iso(now - 23 * HOUR) });
    await tick();
    move(now + 14 * HOUR);
    await tick(now + 10 * MINUTE);
    expect(sent).toHaveLength(1);
  });

  it("written by a notice that was on its way during the move does not count for the new deadline", async () => {
    ask("r1", { at: now - 4 * HOUR, start: now + HOUR, told: iso(now - 4 * HOUR) });
    apple = (request) => { move(now + 4 * HOUR); return accept(request); };
    await tick();
    expect(marks()[1]).toBe(iso(now));
    await tick(now + 3 * HOUR);
    expect(sent).toHaveLength(2);
  });

  it("is all that changes on it, and only when a device took the notice", async () => {
    addDevice("device-2", "cd34");
    ask("r1");
    const before = booking();
    apple = refuse(503, "ServiceUnavailable");
    await tick();
    expect(booking()).toEqual(before);
    apple = (request) => (request.url.endsWith("cd34") ? accept : refuse(503))(request);
    await tick(now + 10 * MINUTE);
    expect(booking()).toEqual({ ...before, app_request_pushed_at: iso(now + 10 * MINUTE) });
    await tick(now + 20 * MINUTE);
    expect(sent).toHaveLength(4);
  });

  it("is one, set once, when two senders meet; the device shows one notice", async () => {
    ask("r1");
    let release = () => {};
    const together = new Promise<void>((resolve) => { release = resolve; });
    apple = async (request) => {
      if (sent.length === 2) release();
      await together;
      // The second one is answered after the first one has left its mark.
      if (request === sent[1]) while (marks()[0] === null) await new Promise((resolve) => { setTimeout(resolve, 1); });
      return accept(request);
    };
    await Promise.all([tick(now), tick(now + SECOND)]);
    expect(sent.map(({ headers }) => headers["apns-collapse-id"])).toEqual(["request:r1", "request:r1"]);
    // Either sender may be first. Each lets its notice expire an hour after its own time, which tells them apart.
    expect(marks()).toEqual([iso(Number(sent[0].headers["apns-expiration"]) * SECOND - HOUR), null]);
  });

  it("is set although the answer came while the notice was on its way", async () => {
    ask("r1");
    apple = (request) => {
      db.sqlite.exec("UPDATE reservations SET status = 'confirmed' WHERE id = 'r1'");
      return accept(request);
    };
    await tick();
    expect(marks()).toEqual([iso(now), null]);
  });
});

describe("the maintenance cron", () => {
  const long = now - 23 * HOUR;
  // [what the request looks like, the notice it gets]
  it.each<[string, Parameters<typeof ask>[1], string | null]>([
    ["made 59 seconds ago, left to the first sender", { at: now - 59 * SECOND }, null],
    ["made a minute ago and not told", { at: now - MINUTE }, NEW],
    ["told", { told: iso(now) }, null],
    ["approved", { status: "confirmed" }, null],
    ["declined", { status: "rejected" }, null],
    ["swept as expired", { status: "expired", expires: null }, null],
    ["past its deadline, not swept yet", { at: now - DAY - MINUTE, expires: now }, null],
    ["whose visit has begun", { at: now - 3 * HOUR, start: now }, null],
    ["61 minutes before its deadline", { at: long, expires: now + 61 * MINUTE, told: iso(long) }, null],
    ["an hour before its deadline", { at: long, expires: now + HOUR, told: iso(long) }, SOON],
    ["warned", { at: long, expires: now + HOUR, told: iso(long), warned: iso(now) }, null],
    // The app shows the visit as the deadline when it comes before the stored one, which is always a day after the request.
    ["an hour before a visit on the same day", { at: now - 3 * HOUR, start: now + HOUR, told: iso(now - 3 * HOUR) }, SOON],
    ["made an hour before the visit", { at: now - 10 * MINUTE, start: now + 50 * MINUTE, told: iso(now) }, null],
    ["made 61 minutes before the visit", { at: now - 10 * MINUTE, start: now + 51 * MINUTE, told: iso(now) }, SOON],
    ["made an hour before the visit and not told", { at: now - 10 * MINUTE, start: now + 50 * MINUTE }, NEW],
    ["without a stored deadline", { expires: null }, NEW]
  ])("a request %s", async (_name, values, title) => {
    ask("r1", values);
    await tick();
    expect(titles()).toEqual(title ? [["r1", title]] : []);
  });

  it("warns of the deadline of a request nobody was told of, and then does not announce it as new", async () => {
    ask("r1", { at: long, expires: now + HOUR });
    await tick();
    expect(titles()).toEqual([["r1", SOON]]);
    expect(marks()).toEqual([iso(now), iso(now)]);
    await tick(now + 10 * MINUTE);
    expect(sent).toHaveLength(1);
  });

  it("goes through a backlog eight at a time, the nearest deadline first", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `r${String(index).padStart(2, "0")}`);
    // Made and stored in the opposite order, so that neither helps.
    for (const [index, id] of [...ids.entries()].reverse()) ask(id, { at: now - HOUR - index * MINUTE, expires: now + 2 * HOUR + index * MINUTE });
    await tick();
    expect(sent.map(({ body }) => body.booking)).toEqual(ids.slice(0, 8));
    await tick(now + 10 * MINUTE);
    expect(sent.slice(8).map(({ body }) => body.booking)).toEqual(ids.slice(8));
  });

  it("never has more than four sends open, which leaves connections to the rest of the tick", async () => {
    for (const number of [2, 3, 4, 5, 6]) addDevice(`device-${number}`, `cd3${number}`);
    ask("r1");
    ask("r2");
    let open = 0, most = 0;
    apple = async (request) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => { setTimeout(resolve, 1); });
      open--;
      return accept(request);
    };
    await tick();
    expect(sent).toHaveLength(12);
    expect(most).toBe(4);
  });

  it("looks again before each one: a request answered meanwhile is left out, and so is a device stopped meanwhile", async () => {
    addDevice("device-2", "cd34");
    for (const [index, id] of ["r1", "r2", "r3"].entries()) ask(id, { expires: now + 2 * HOUR + index * MINUTE });
    apple = (request) => {
      db.sqlite.exec("UPDATE reservations SET status = 'confirmed' WHERE id = 'r2'");
      setDevice("device-2", `stopped_at = '${iso(now)}', push_token = NULL, push_environment = NULL`);
      return accept(request);
    };
    await tick();
    expect(sent.map(({ url, body }) => [body.booking, url.slice(-4), body.aps.badge])).toEqual([["r1", "ab12", 3], ["r1", "cd34", 3], ["r3", "ab12", 2]]);
    expect(marks("r2")).toEqual([null, null]);
  });

  it("leaves out a request whose time runs out while an earlier one is sent", async () => {
    ask("r1", { expires: now + 5 * SECOND });
    ask("r2", { expires: now + 8 * SECOND });
    apple = (request) => {
      vi.setSystemTime(now + 9 * SECOND);
      return accept(request);
    };
    await tick();
    expect(sent.map(({ body }) => body.booking)).toEqual(["r1"]);
  });

  it("starts nothing more once a minute has gone, so that a round ends within the cron's 90 seconds", async () => {
    for (const id of ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"]) ask(id);
    apple = (request) => {
      vi.setSystemTime(Date.now() + 10 * SECOND);
      return refuse(503)(request);
    };
    await tick();
    expect(sent).toHaveLength(6);
  });

  it("goes on with the others when one request, or its mark, fails", async () => {
    for (const [index, id] of ["r1", "r2", "r3"].entries()) ask(id, { at: now - HOUR + index * MINUTE });
    db.sqlite.exec("CREATE TRIGGER broken BEFORE UPDATE ON reservations WHEN OLD.id = 'r2' BEGIN SELECT RAISE(ABORT, 'D1_ERROR: broken'); END");
    apple = (request) => (request.body.booking === "r1" ? refuse(503) : accept)(request);
    await tick();
    expect([marks("r1"), marks("r2"), marks("r3")]).toEqual([[null, null], [null, null], [iso(now), null]]);
  });

  it("does nothing without a device to tell, and asks for one only once", async () => {
    setDevice("device-1", "push_token = NULL, push_environment = NULL");
    ask("r1");
    ask("r2");
    const prepare = vi.spyOn(db, "prepare");
    await tick();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect([sent, marks()]).toEqual([[], [null, null]]);
  });
});

describe("the first notice", () => {
  it("goes out at once, for that request alone, without holding up the caller", async () => {
    ask("waiting");
    ask("r1", { at: now });
    let answer = (_response: Response) => {};
    apple = () => new Promise((resolve) => { answer = resolve; });
    const [work] = first();
    await vi.waitFor(() => expect(titles()).toEqual([["r1", NEW]]));
    expect(marks()).toEqual([null, null]);
    answer(new Response(null, { status: 200 }));
    await work;
    expect(marks()).toEqual([expect.any(String), null]);
  });

  it("is always the one about the new request", async () => {
    // Just over an hour before the visit: the cron would already call the deadline near.
    ask("r1", { at: now - SECOND, start: now + HOUR });
    await Promise.all(first());
    expect(titles()).toEqual([["r1", NEW]]);
  });

  it("does not follow an answer that was quicker, nor a mark", async () => {
    ask("answered", { status: "confirmed" });
    ask("told", { told: iso(now) });
    await Promise.all([...first("answered"), ...first("told"), ...first("nobody")]);
    expect(sent).toEqual([]);
  });

  it("keeps a failing database to itself", async () => {
    env.DB = { prepare: () => { throw new Error("D1_ERROR: gone"); } } as unknown as D1Database;
    await expect(Promise.all(first())).resolves.toEqual([undefined]);
  });

  it("does not need an execution context", async () => {
    ask("r1");
    notifyAppDevices({ env, get executionCtx() { throw new Error("no context"); } } as unknown as Context<AppEnvironment>, "r1");
    await vi.waitFor(() => expect(marks()).toEqual([expect.any(String), null]));
  });
});

describe("a request through the public form", () => {
  const start = Date.parse("2027-01-12T05:00:00.000Z");
  /** Resolves with the customer's answer, while the work behind it may still be running. */
  const submit = async () => {
    const outside = globalThis.fetch, waiting: Promise<unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("siteverify")) return Response.json({ success: true, hostname: "reservation.test", action: "reservation-submit" });
      if (url.includes("/verify")) return Response.json({ sub: "line_user_1", aud: "channel", exp: now / SECOND + 3600, iat: now / SECOND, nonce: "nonce_1" });
      if (url.includes("/v2/profile")) return Response.json({ userId: "line_user_1" });
      if (url.includes("/friendship/")) return Response.json({ friendFlag: true });
      return outside(input, init);
    }));
    const response = await phone.app.fetch(new Request("https://reservation.test/api/public/reservations", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
      body: JSON.stringify({
        idToken: "id_token_1", nonce: "nonce_1", lineAccessToken: "line_access_token", turnstileToken: "turnstile_token", idempotencyKey: "key-1",
        storeId: "kyoto", serviceId: "service_kyoto_default_60", resourceId: "resource_kyoto_calendar", startAt: iso(start),
        customer: { displayName: "山田 花子", displayNameKana: "ヤマダ ハナコ", phone: "075-123-4568" },
        consents: { noticeVersion: "notice-terms-2026-06", cancellationPolicyVersion: "cancel-2026-08-31", privacyPolicyVersion: "privacy-2026-06" }
      })
    }), {
      ...env, LINE_CHANNEL_ID: "channel", TURNSTILE_SECRET_KEY: "secret", TURNSTILE_EXPECTED_HOSTNAME: "reservation.test", TURNSTILE_EXPECTED_ACTION: "reservation-submit"
    }, { waitUntil: (work: Promise<unknown>) => { waiting.push(work); }, passThroughOnException: () => {} } as unknown as ExecutionContext);
    const answer = await response.json() as { reservationId: string };
    return { status: response.status, answer, id: answer.reservationId, settled: () => Promise.all(waiting) };
  };

  it("is answered without waiting for Apple", async () => {
    apple = () => new Promise(() => {});
    const { status, answer, id } = await submit();
    expect([status, answer]).toEqual([201, expect.objectContaining({ ok: true, status: "pending_approval" })]);
    await vi.waitFor(() => expect(titles()).toEqual([[id, NEW]]));
    expect(marks(id)).toEqual([null, null]);
  });

  it("is answered the same when every device refuses, and the cron sends the notice until one takes it", async () => {
    apple = refuse(503, "ServiceUnavailable");
    const { status, answer, id, settled } = await submit();
    await settled();
    expect([status, answer]).toEqual([201, expect.objectContaining({ ok: true, status: "pending_approval" })]);
    // The database wrote the time by its own clock, which the test cannot set.
    db.sqlite.prepare("UPDATE reservations SET created_at = ?").run(stored(now));
    await tick(now + 10 * MINUTE);
    expect(marks(id)).toEqual([null, null]);
    apple = accept;
    await tick(now + 20 * MINUTE);
    await tick(now + 30 * MINUTE);
    expect(titles()).toEqual([[id, NEW], [id, NEW], [id, NEW]]);
    expect(marks(id)).toEqual([iso(now + 20 * MINUTE), null]);
  });

  it("is told to nobody a second time when the form is sent again", async () => {
    const { id, settled } = await submit();
    await settled();
    db.sqlite.exec("UPDATE reservations SET app_request_pushed_at = NULL");
    const again = await submit();
    await again.settled();
    expect(again).toMatchObject({ status: 200, id, answer: { replayed: true } });
    expect(sent).toHaveLength(1);
  });
});

describe("where nothing may be sent", () => {
  const untouched = async () => {
    const asked = [vi.spyOn(db, "prepare"), vi.spyOn(db, "batch")];
    await tick();
    await Promise.all(first());
    for (const spy of asked) expect(spy).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  };

  beforeEach(() => ask("r1"));

  it("asks neither Apple nor the database without the group", async () => {
    groups.push = false;
    await untouched();
    expect(logged).toEqual([]);
  });

  it.each([undefined, "", " "])("asks neither Apple nor the database without a key (%j)", async (key) => {
    env.APNS_KEY_JSON = key;
    await untouched();
    expect(logged).toEqual([]);
  });

  it.each<[string, () => string]>([
    ["no JSON", () => `not json ${pem(signingKey)}`],
    ["null", () => "null"],
    ["a list", () => "[]"],
    ["no team", () => keyJson({ teamId: undefined })],
    ["a team that is no text", () => keyJson({ teamId: 1 })],
    ["an empty key ID", () => keyJson({ keyId: "" })],
    ["a team ID that is cut off", () => keyJson({ teamId: "TEAM" })],
    ["a key ID that is cut off", () => keyJson({ keyId: "KEY" })],
    ["a topic that is no header", () => keyJson({ topic: "example\ninvalid" })],
    ["no private key", () => keyJson({ privateKey: undefined })],
    ["an empty private key", () => keyJson({ privateKey: "" })],
    ["a private key that is cut off", () => keyJson({ privateKey: pem(signingKey).slice(0, 90) })],
    ["a private key of another curve", () => keyJson({ privateKey: pem(newKey("P-384")) })]
  ])("treats a malformed key the same and says so once, without quoting it: %s", async (_name, key) => {
    env.APNS_KEY_JSON = key();
    await untouched();
    await tick(now + HOUR);
    expect(logged).toEqual([["app_push_key_invalid"]]);
  });

  it("takes a key whose line breaks were written out twice, as a settings file may hold it", async () => {
    env.APNS_KEY_JSON = keyJson({ privateKey: pem(signingKey).replaceAll("\n", String.raw`\n`) });
    await tick();
    expect(marks()).toEqual([iso(now), null]);
  });
});

describe("GET /app-push-health", () => {
  const read = async () => {
    const response = await new OperationsHealth({} as ExecutionContext, env).fetch(new Request("https://ops.internal/app-push-health"));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return [response.status, await response.json()];
  };

  it("counts the devices that would hear of a request, and says when the first of their builds stops opening", async () => {
    expect(await read()).toEqual([200, { status: "ok", devices: 1, overdue: 0, deliveredAt: null, expiresAt: null }]);
    addDevice("device-2", "cd34", "sandbox");
    addDevice("unused", "ef56");
    phone.addDevice("silent", { paired: true, publicKey: "S".repeat(87) });
    for (const [id, days] of [["device-1", 30], ["device-2", 20], ["unused", 10], ["silent", 5]] as const) setDevice(id, `app_expires_at = '${iso(now + days * DAY)}'`);
    setDevice("unused", `last_seen_at = '${iso(now - 91 * DAY)}'`);
    ask("r1", { at: now - HOUR, told: iso(now - HOUR) });
    expect(await read()).toEqual([200, {
      status: "ok", devices: 2, overdue: 0, deliveredAt: iso(now - HOUR), expiresAt: iso(now + 20 * DAY)
    }]);
  });

  it("names the next build that stops opening, not one that already has", async () => {
    addDevice("device-2", "cd34");
    setDevice("device-1", `app_expires_at = '${iso(now - DAY)}'`);
    expect((await read())[1]).toMatchObject({ devices: 2, expiresAt: null });
    setDevice("device-2", `app_expires_at = '${iso(now + 5 * DAY)}'`);
    expect((await read())[1]).toMatchObject({ devices: 2, expiresAt: iso(now + 5 * DAY) });
  });

  // The first notice goes out with the request, so a cron that has stopped would show only in the repeats and the warnings.
  it.each<[string, number, Parameters<typeof ask>[1]]>([
    ["made 16 minutes ago and never told", 1, { at: now - 16 * MINUTE }],
    ["made 15 minutes ago and never told", 0, { at: now - 15 * MINUTE }],
    ["answered before it was told", 0, { at: now - HOUR, status: "confirmed" }],
    ["whose warning has been due for 15 minutes", 1, { at: now - 5 * HOUR, told: iso(now), expires: now + 45 * MINUTE }],
    ["whose warning has been due for 14 minutes", 0, { at: now - 5 * HOUR, told: iso(now), expires: now + 46 * MINUTE }],
    ["that has had its warning", 0, { at: now - 5 * HOUR, told: iso(now), warned: iso(now), expires: now + 30 * MINUTE }],
    ["moved to within the hour 15 minutes ago", 1, { at: now - 5 * HOUR, told: iso(now), start: now + 30 * MINUTE, changed: now - 15 * MINUTE }],
    ["moved to within the hour 14 minutes ago", 0, { at: now - 5 * HOUR, told: iso(now), start: now + 30 * MINUTE, changed: now - 14 * MINUTE }],
    ["never told, and changed a minute ago", 1, { at: now - 16 * MINUTE, changed: now - MINUTE }],
    ["whose time has run out", 0, { at: now - 5 * HOUR, expires: now - MINUTE }]
  ])("a request %s: %i overdue", async (_name, overdue, values) => {
    ask("r1", values);
    expect((await read())[1]).toMatchObject({ overdue });
  });

  it("is not kept from the first expiry by a device whose date is in the year 10000", async () => {
    addDevice("device-2", "cd34");
    setDevice("device-2", `app_expires_at = '${iso(now + 5 * DAY)}'`);
    // In UTC this is past the last year of four digits. It is stored with a sign, which sorts before every digit.
    const { status } = await phone.send("PUT", "/device", { pushToken: "ab12", pushEnvironment: "production", expiresAt: "9999-12-31T23:59:59-23:59" });
    expect(status).toBe(200);
    expect((await read())[1]).toMatchObject({ devices: 2, expiresAt: iso(now + 5 * DAY) });
  });

  it("says when a device last took a notice, of either kind and for any request", async () => {
    ask("waiting");
    expect((await read())[1]).toMatchObject({ deliveredAt: null });
    ask("answered", { at: now - DAY, status: "confirmed", told: iso(now - 20 * HOUR) });
    ask("told", { at: now - 5 * HOUR, told: iso(now - 4 * HOUR) });
    expect((await read())[1]).toMatchObject({ deliveredAt: iso(now - 4 * HOUR) });
    ask("warned", { at: now - 3 * DAY, status: "expired", told: iso(now - 2 * DAY), warned: iso(now - 3 * HOUR) });
    expect((await read())[1]).toMatchObject({ deliveredAt: iso(now - 3 * HOUR) });
  });

  it.each<[string, () => void]>([
    ["without the group", () => { groups.push = false; }],
    ["without the group, whatever stands in for the key", () => { groups.push = false; env.APNS_KEY_JSON = "?"; }]
  ])("is off %s, and does not ask the database", async (_name, change) => {
    change();
    const prepare = vi.spyOn(db, "prepare");
    expect(await read()).toEqual([200, { status: "off" }]);
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["the database cannot be read", () => { db.sqlite.exec("ALTER TABLE app_devices RENAME TO gone"); }],
    // Nothing is sent then, and "off" would pass for an environment that is not meant to send.
    ["the key is missing", () => { env.APNS_KEY_JSON = undefined; }],
    ["the key does not work", () => { env.APNS_KEY_JSON = keyJson({ privateKey: "?" }); }]
  ])("says only that it does not know when %s", async (_name, change) => {
    change();
    expect(await read()).toEqual([503, { status: "unknown" }]);
  });
});

describe("the logs", () => {
  it("name the answer, and neither the address, the token, the key, the request nor the customer", async () => {
    addDevice("device-2", "cd34");
    addDevice("device-3", "ef56");
    ask("r1");
    apple = ({ url }) => {
      if (url.endsWith("ab12")) return new Response(JSON.stringify({ reason: "ExpiredProviderToken" }), { status: 403 });
      if (url.endsWith("cd34")) return new Response(JSON.stringify({ reason: `no ${url}` }), { status: 400 });
      throw new TypeError(`could not reach ${url}`);
    };
    await tick();
    expect(logged).toHaveLength(3);
    expect(logged).toEqual(expect.arrayContaining([
      ["app_push_refused", { status: 403, reason: "ExpiredProviderToken" }], ["app_push_refused", { status: 400, reason: "" }], ["app_push_failed", { kind: "TypeError" }]
    ]));
    const text = JSON.stringify(logged);
    for (const secret of ["ab12", "cd34", "ef56", "bearer", sent[0].headers.authorization.slice(7, 30), "PRIVATE", "r1", "山田", "0901234", "京都店"]) expect(text).not.toContain(secret);
  });
});
