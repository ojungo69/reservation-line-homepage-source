import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { WorkerBindings } from "../src/bindings";
import { readAppPushHealth, sendDueAppNotices } from "../src/notifications/apns";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/033-app-notices. apns.test.ts covers the rules on Node. This shows what it cannot: that the runtime signs the
// token, writes the date and accepts the request in the same form, and that D1 runs the statements.
vi.mock("../src/runtime-config", async (original) => ({ ...await original<object>(), isAppApiEnabled: () => true }));

const now = Date.parse("2027-01-10T05:00:00.000Z"), at = new Date(now).toISOString();
const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const bytes = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));

beforeAll(async () => {
  for (const name of Object.keys(hotPathMigrations).sort()) {
    await env.DB.batch(migrationStatements(hotPathMigrations[name]).map((sql) => env.DB.prepare(sql)));
  }
  const device = (id: string, token: string) => [
    env.DB.prepare(`
      INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      VALUES (?1, 'operator', ?1, ?1, ?1, ?2, '2099-01-01T00:00:00.000Z', ?3, ?3)
    `).bind(id, token.padEnd(64, "0"), at),
    env.DB.prepare("UPDATE app_devices SET public_key = ? WHERE id = ?").bind(id.padEnd(87, "A"), id),
    env.DB.prepare("UPDATE app_devices SET paired_at = ?1, last_seen_at = ?1, push_token = ?2, push_environment = 'production' WHERE id = ?3").bind(at, token, id)
  ];
  await env.DB.batch([
    env.DB.prepare("INSERT INTO stores (id, name) VALUES ('kyoto', '京都店') ON CONFLICT(id) DO UPDATE SET name = excluded.name"),
    env.DB.prepare("INSERT OR IGNORE INTO store_resources (id, store_id, name) VALUES ('chair', 'kyoto', 'Chair')"),
    env.DB.prepare("INSERT INTO services (id, store_id, name, duration_minutes) VALUES ('menu', 'kyoto', 'Body', 60)"),
    env.DB.prepare("INSERT INTO customers (id, display_name) VALUES ('customer', 'Example')"),
    env.DB.prepare(`
      INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes, pending_expires_at, created_at)
      VALUES ('r1', 'r1', 'kyoto', 'menu', 'customer', 'chair', 'web_line', 'pending_approval', '2027-01-12T05:00:00.000Z', '2027-01-12T06:00:00.000Z', 60, '2027-01-11T04:00:00.000Z', '2027-01-10 04:00:00')
    `),
    env.DB.prepare("INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token) VALUES ('operator', 'operator@example.invalid', 'operator', 'system_admin', 1, 0)"),
    ...device("phone", "ab12"),
    ...device("tablet", "cd34")
  ]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("signs, sends, marks the request and forgets a refused address", async () => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${base64(await crypto.subtle.exportKey("pkcs8", keys.privateKey) as ArrayBuffer)}\n-----END PRIVATE KEY-----\n`;
  const bindings = { ENVIRONMENT: "staging", DB: env.DB, APNS_KEY_JSON: JSON.stringify({ teamId: "TEAM000001", keyId: "KEY0000001", privateKey, topic: "example.invalid.app" }) } as unknown as WorkerBindings;
  const sent: Request[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    // The runtime's own Request refuses an option it does not support, as fetch() would.
    sent.push(new Request(input, init));
    return input.endsWith("ab12") ? new Response("", { status: 200 }) : Response.json({ reason: "BadDeviceToken" }, { status: 400 });
  });

  await sendDueAppNotices(bindings, env.DB, now);

  expect(sent.map(({ url }) => url)).toEqual(["https://api.push.apple.com/3/device/ab12", "https://api.push.apple.com/3/device/cd34"]);
  expect(await sent[0].json()).toMatchObject({ aps: { alert: { title: "新しい申込み", body: "京都店 1月12日(火) 14:00" }, badge: 1 }, booking: "r1" });
  const [header, claims, signature] = (sent[0].headers.get("authorization") ?? "").slice("bearer ".length).split(".");
  expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, bytes(signature), new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
  expect(await env.DB.prepare("SELECT app_request_pushed_at, app_expiring_pushed_at, version FROM reservations WHERE id = 'r1'").first()).toEqual({ app_request_pushed_at: at, app_expiring_pushed_at: null, version: 1 });
  expect((await env.DB.prepare("SELECT id, push_token, push_environment FROM app_devices ORDER BY id").all()).results).toEqual([
    { id: "phone", push_token: "ab12", push_environment: "production" }, { id: "tablet", push_token: null, push_environment: null }
  ]);
  expect(await readAppPushHealth(bindings, now)).toEqual({ status: "ok", devices: 1, overdue: 0, deliveredAt: at, expiresAt: null });
});
