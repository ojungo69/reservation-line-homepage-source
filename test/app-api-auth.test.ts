import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessToken, createAppFixture, createDeviceKey, PAIR_CODE, PERSON, type SendOptions } from "./helpers/app-device";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import { readDeviceProof } from "../src/app-api/proof";

let db: SqliteD1Database;
let phone: ReturnType<typeof createAppFixture>;
const seconds = () => Math.floor(Date.now() / 1000);
const empty = createHash("sha256").digest("hex");
const setDevice = (set: string) => db.sqlite.exec(`UPDATE app_devices SET ${set} WHERE id = 'device-1'`);
const device = (id = "device-1") => db.sqlite.prepare("SELECT * FROM app_devices WHERE id = ?").get(id);
const address = { pushToken: "ab12", pushEnvironment: "production", appVersion: "1.0", expiresAt: "2027-12-01T00:00:00Z" };
const put = (options?: SendOptions, body: unknown = address) => phone.send("PUT", "/device", body, options);

beforeEach(() => {
  db = createMigratedSqliteD1();
  phone = createAppFixture(db);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.sqlite.close();
});

describe("app API authentication", () => {
  it("lets a paired device through and remembers when it was last seen", async () => {
    const { status, headers, json } = await put();
    expect([status, json]).toEqual([200, { ok: true }]);
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(device()).toMatchObject({ push_token: "ab12", push_environment: "production", app_expires_at: "2027-12-01T00:00:00.000Z", last_seen_at: expect.any(String) });
  });

  // Refused on what the request itself says: the database is never asked.
  it.each<[string, SendOptions, number, string]>([
    ["no Access assertion", { access: null }, 401, "device"],
    ["an expired Access assertion", { access: accessToken("device-1.access", { exp: 1 }) }, 401, "device"],
    ["a person's Access assertion", { access: accessToken("", { common_name: undefined, email: PERSON, sub: "operator-sub" }) }, 401, "device"],
    ["no proof", { proof: null }, 401, "device"],
    ["a proof for another method", { proof: { m: "POST" } }, 401, "device"],
    ["a proof for another URL", { proof: { u: empty } }, 401, "device"],
    ["a proof for another body", { proof: { b: empty } }, 401, "device"],
    ["a body changed on the way", { sentBody: JSON.stringify({ ...address, pushToken: "ff" }) }, 401, "device"],
    ["another algorithm", { proof: { header: Buffer.from('{"alg":"none","typ":"device-proof+jwt"}').toString("base64url") } }, 401, "device"],
    ["a DER signature", { proof: { der: true } }, 401, "device"],
    ["a browser", { headers: { Origin: "https://admin.example.invalid" } }, 401, "device"],
    ["a browser fetch", { headers: { "Sec-Fetch-Site": "same-origin" } }, 401, "device"],
    ["a query", { rawPath: "/device?x=1" }, 404, "off"],
    ["another spelling of the path", { rawPath: "/%64evice" }, 404, "off"]
  ])("refuses %s without reading the database", async (_name, options, status, error) => {
    const prepare = vi.spyOn(db, "prepare");
    const result = await put(options);
    expect([result.status, result.json]).toEqual([status, { ok: false, error }]);
    expect(prepare).not.toHaveBeenCalled();
    expect(device()).toMatchObject({ push_token: null });
  });

  it.each([[-61, false], [-60, true], [60, true], [61, false]])("with a clock %i seconds off, the device gets through: %s", async (off, passes) => {
    vi.useFakeTimers({ now: seconds() * 1000, toFake: ["Date"] });
    const prepare = vi.spyOn(db, "prepare");
    const { status, json } = await put({ proof: { iat: seconds() + off } });
    expect([status, json]).toEqual(passes ? [200, { ok: true }] : [401, { ok: false, error: "clock" }]);
    if (!passes) expect(prepare).not.toHaveBeenCalled();
  });

  it("says that a body is malformed only to the device itself", async () => {
    const broken = { sentBody: "{", proof: { b: createHash("sha256").update("{").digest("hex") } };
    expect(await put(broken)).toMatchObject({ status: 400, json: { error: "invalid" } });
    expect(await put({ ...broken, proof: { ...broken.proof, key: createDeviceKey().privateKey } })).toMatchObject({ status: 401, json: { error: "device" } });
  });

  it("keeps reading while the database refuses writes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.sqlite.exec("CREATE TRIGGER locked BEFORE UPDATE ON app_devices BEGIN SELECT RAISE(ABORT, 'D1_ERROR: Currently processing a long-running export.'); END");
    expect((await phone.send("GET", "/customers/nobody")).status).toBe(404);
  });

  it("refuses a body over the limit", async () => {
    expect((await put({}, { ...address, pad: "x".repeat(65 * 1024) })).status).toBe(413);
  });

  it.each([["", 503], ["null", 200]])("does not mistake a fault at Access for a lost pairing (%j, %i)", async (text, status) => {
    vi.stubGlobal("fetch", async () => new Response(text, { status }));
    expect(await put()).toMatchObject({ status: 503, json: { error: "busy" } });
  });

  it("refuses another device's key and an unknown service token", async () => {
    expect(await put({ proof: { key: createDeviceKey().privateKey } })).toMatchObject({ status: 401, json: { error: "device" } });
    expect(await put({ access: accessToken("someone-else.access") })).toMatchObject({ status: 401, json: { error: "device" } });
  });

  it("tells only the device itself that it was stopped", async () => {
    setDevice("stopped_at = '2027-01-01T00:00:00.000Z'");
    expect(await put()).toMatchObject({ status: 401, json: { error: "stopped" } });
    expect(await put({ proof: { key: createDeviceKey().privateKey } })).toMatchObject({ status: 401, json: { error: "device" } });
  });

  it.each([
    ["is turned off", "active = 0", "stopped"],
    ["becomes an owner", "role = 'owner'", "stopped"]
  ])("refuses the devices of a person who %s", async (_name, set, error) => {
    db.sqlite.exec(`UPDATE admin_users SET ${set} WHERE id = 'operator'`);
    expect(await put()).toMatchObject({ status: 401, json: { error } });
  });

  it("refuses a device that was not used for 90 days", async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    setDevice(`last_seen_at = '${daysAgo(89)}'`);
    expect((await put()).status).toBe(200);
    setDevice(`last_seen_at = '${daysAgo(91)}'`);
    expect(await put()).toMatchObject({ status: 401, json: { error: "device" } });
  });

  it("is off in production until a group is switched on in code", async () => {
    vi.unstubAllGlobals();
    db.sqlite.close();
    db = createMigratedSqliteD1();
    phone = createAppFixture(db, { ENVIRONMENT: "production" });
    expect(await put()).toMatchObject({ status: 404, json: { error: "off" } });
  });

  it("does not open the admin API to a device's service token", async () => {
    const response = await phone.app.fetch(new Request("https://admin.example.invalid/api/admin/reservations/pending", {
      headers: { "Cf-Access-Jwt-Assertion": accessToken("device-1.access") }
    }), { ...phone.bindings, STAGING_SERVICE_TOKEN_AUTH: "true", STAGING_SERVICE_TOKEN_ADMIN_API_AUTH: "true" });
    expect(response.status).toBe(403);
  });

  it.each([[{ ...address, pushToken: "xyz" }], [{ ...address, pushEnvironment: "other" }], [{ ...address, expiresAt: "soon" }], [{ ...address, expiresAt: "2027" }], [{ ...address, expiresAt: "2027-02-30T00:00:00Z" }], [{}], [[]], [{ appVersion: null }], [{ appVersion: "   " }], [{ appVersion: "1.1", pushEnvironment: "sandbox" }]])("refuses a malformed address %#", async (body) => {
    expect(await put({}, body)).toMatchObject({ status: 400, json: { error: "invalid" } });
  });

  it("keeps the date a build stops opening when the app does not repeat it", async () => {
    await put();
    await put(undefined, { pushToken: null });
    expect(device()).toMatchObject({ push_token: null, app_version: "1.0", app_expires_at: "2027-12-01T00:00:00.000Z" });
  });

  it.each(["1\0", "   "])("leaves out the version %j and keeps the rest", async (appVersion) => {
    expect((await put({}, { ...address, appVersion })).status).toBe(200);
    expect(device()).toMatchObject({ push_token: "ab12", app_version: null });
  });

  it.each([
    [{ appVersion: "1.1" }, { app_version: "1.1", app_expires_at: "2027-12-01T00:00:00.000Z" }],
    [{ expiresAt: "2028-01-01T00:00:00Z" }, { app_version: "1.0", app_expires_at: "2028-01-01T00:00:00.000Z" }]
  ])("keeps the address when the app reports only %j", async (body, stored) => {
    await put();
    expect((await put({}, body)).status).toBe(200);
    expect(device()).toMatchObject({ push_token: "ab12", push_environment: "production", ...stored });
  });

  it("forgets the address when the app has none", async () => {
    await put();
    expect((await put({}, { pushToken: null, appVersion: "1.0" })).status).toBe(200);
    expect(device()).toMatchObject({ push_token: null, push_environment: null });
  });
});

// The app's own tests build the same statement from the same parts, so the two sides cannot drift apart unnoticed.
describe("the sample proof shared with the app", () => {
  const url = "https://admin.example.invalid/api/admin/app/v1/bookings/r-1/approve", body = '{"key":"00000000-0000-4000-8000-000000000001","version":1}';
  const publicKey = "BCWHi9L0eJkZrvdHTdsurcPaavxu_xBJJyQ9Z2E2qESAB1zessEiQ3uRb1o0WbrIQbBEygjhaqhNjtLJjkO6JTM";
  const proof = [
    "eyJhbGciOiJFUzI1NiIsInR5cCI6ImRldmljZS1wcm9vZitqd3QifQ",
    "eyJpYXQiOjE3OTgzMDA4MDAsIm0iOiJQT1NUIiwidSI6ImQ2ODVmZTRiZDlmYzQxZjk1ZDIzYjE3ZDBlMDU5NDA4Nzg2ZGYxOGM4YmIzNmNiMDQ3NTQ0MWQwNzRiM2FkY2YiLCJiIjoiOTU5NTYwNDI1NmMyN2Y4NDY5OTVjN2QyZjgzYjZiMDExZmVhNTFkYmM5MDY1MWU5ODFhMzE5MzU0ZjU4YmVhNiJ9",
    "IeIvhRE2E2prOM4XrnJYaGwqhgA8wCLgDXyHURILyayzNmnbS_C5lceATxerI8FaFWNCjZDQh2N9k7yIyWZkKQ"
  ].join(".");
  const read = (values: { url?: string; body?: string; method?: string } = {}) => readDeviceProof({
    proof, method: values.method ?? "POST", url: values.url ?? url, body: new TextEncoder().encode(values.body ?? body).buffer as ArrayBuffer, nowMs: 1798300800000
  });

  it("is accepted as it stands, and for nothing else", async () => {
    const result = await read();
    expect(result.ok && await result.signedBy(publicKey)).toBe(true);
    for (const other of [{ url: `${url}?` }, { body: `${body} ` }, { method: "PUT" }]) expect(await read(other)).toEqual({ ok: false, error: "device" });
  });
});

describe("pairing", () => {
  const later = () => new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const key = createDeviceKey(), access = () => accessToken("device-2.access");
  const pair = (values: Record<string, unknown> = {}, using = key) =>
    phone.send("POST", "/pair", { code: PAIR_CODE, publicKey: using.publicKey, model: "iPhone18,1", appVersion: "1.0", ...values }, { access: access(), proof: { key: using.privateKey } });
  const use = () => phone.send("PUT", "/device", address, { access: access(), proof: { key: key.privateKey } });
  const setNew = (set: string) => db.sqlite.exec(`UPDATE app_devices SET ${set} WHERE id = 'device-2'`);

  it("gives a new device nothing until its key is confirmed at the Mac", async () => {
    phone.addDevice("device-2", { code: PAIR_CODE, expiresAt: later() });
    expect(await pair()).toMatchObject({ status: 200, json: { state: "waiting", label: "iPhone" } });
    expect(await use()).toMatchObject({ status: 401, json: { error: "device" } });
    expect(await pair()).toMatchObject({ json: { state: "waiting" } });
    setNew(`paired_at = '${new Date().toISOString()}'`);
    expect(await pair()).toMatchObject({ json: { state: "paired" } });
    expect((await use()).status).toBe(200);
    // The app slept through the ten minutes; the same code and key still learn that it is paired.
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] });
    expect(await pair()).toMatchObject({ json: { state: "paired" } });
    expect(await pair({}, createDeviceKey())).toMatchObject({ status: 401 });
  });

  it("tells a device that the Mac confirmed it while it was asking", async () => {
    phone.addDevice("device-2", { code: PAIR_CODE, expiresAt: later() });
    await pair();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (/^\s*UPDATE app_devices/.test(sql)) setNew(`paired_at = COALESCE(paired_at, '${new Date().toISOString()}')`);
      return prepare(sql);
    });
    expect(await pair()).toMatchObject({ status: 200, json: { state: "paired" } });
  });

  it("turns away a key that another device already has, however it is spelled", async () => {
    phone.addDevice("device-2", { code: PAIR_CODE, expiresAt: later() });
    const { publicKey } = phone.key, letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias = publicKey.slice(0, -1) + letters[letters.indexOf(publicKey.slice(-1)) + 1];
    expect(Buffer.from(alias, "base64url")).toEqual(Buffer.from(publicKey, "base64url"));
    for (const spelling of [publicKey, alias]) expect(await pair({ publicKey: spelling }, phone.key)).toMatchObject({ status: 401, json: { error: "device" } });
    expect(device("device-2")).toMatchObject({ public_key: null });
  });

  it("turns away everyone after the first key", async () => {
    phone.addDevice("device-2", { code: PAIR_CODE, expiresAt: later() });
    await pair();
    expect(await pair({}, createDeviceKey())).toMatchObject({ status: 401, json: { error: "device" } });
    expect(device("device-2")).toMatchObject({ public_key: key.publicKey });
  });

  it.each([
    ["a wrong code", { code: "another" }, ""],
    ["a key it does not hold", { publicKey: createDeviceKey().publicKey }, ""],
    ["an expired QR", {}, "pair_expires_at = '2026-01-01T00:00:00.000Z'"],
    ["a stopped device", {}, "stopped_at = '2026-01-01T00:00:00.000Z'"]
  ])("refuses %s", async (_name, values, set) => {
    phone.addDevice("device-2", { code: PAIR_CODE, expiresAt: set.startsWith("pair_expires") ? "2026-01-01T00:00:00.000Z" : later() });
    if (set && !set.startsWith("pair_expires")) setNew(set);
    expect(await pair(values)).toMatchObject({ status: 401, json: { error: "device" } });
    expect(device("device-2")).toMatchObject({ public_key: null });
  });
});
