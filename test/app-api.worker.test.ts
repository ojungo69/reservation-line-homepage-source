import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppContext, AppRequest } from "../src/app-api/auth";
import { cancelHold, createHold } from "../src/app-api/blocks";
import { readBookingDetail, readCustomer, searchCustomers } from "../src/app-api/bookings";
import { readDesk } from "../src/app-api/desk";
import { bookPlan } from "../src/app-api/plans";
import { DEVICE_PROOF_HEADER, readDeviceProof } from "../src/app-api/proof";
import { approveBooking, cancelBooking, createBooking, moveBooking, readSent, rejectBooking } from "../src/app-api/writes";
import type { AppEnvironment } from "../src/routes/types";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/030-operator-app-api. The other app-api tests run on node:sqlite. These run the same statements on D1, whose
// limits differ (bound parameters, pattern length, batches), and check a signature with the runtime's own crypto.
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
// Ten in the morning, Japan time, a week from now.
const tenOn = (days: number) => new Date(Math.floor((Date.now() + 9 * 60 * MINUTE) / DAY) * DAY + days * DAY + 60 * MINUTE).toISOString();
const first = tenOn(7), later = tenOn(8);
const admin: AppRequest["admin"] = { id: "operator", email: "operator@example.invalid", role: "system_admin", staff_member_id: null, store_id: null, deviceId: "phone" };

const call = async (handle: (request: AppRequest) => Promise<Response>, id = "", body: Record<string, unknown> = {}) => {
  const app = new Hono<AppEnvironment>();
  for (const path of ["/:id?", "/:operation/:key"]) {
    app.post(path, (c) => handle({ c: c as unknown as AppContext, db: env.DB, admin, deviceId: "phone", body, nowMs: Date.now() }));
  }
  const response = await app.request(`/${id}`, { method: "POST" }, { ...env, LINE_CHANNEL_ID: "channel", LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "token" }, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);
  return { status: response.status, json: await response.json() as Record<string, unknown> };
};

const ask = (id: string, start: string) => {
  const end = new Date(Date.parse(start) + 65 * MINUTE).toISOString();
  const slots = Array.from({ length: 13 }, (_, index) => new Date(Date.parse(start) + index * 5 * MINUTE).toISOString());
  return env.DB.batch([
    env.DB.prepare(`
      INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes, pending_expires_at, line_identity_id)
      VALUES (?1, ?1, 'kyoto', 'menu-60', 'hana', 'resource_kyoto_calendar', 'phone_admin', 'pending_approval', ?2, ?3, 65, ?4, 'hana-line')
    `).bind(id, start, end, new Date(Date.now() + DAY).toISOString()),
    env.DB.prepare("INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes) VALUES (?, 'menu-60', 0, 'Body', 60)").bind(id),
    ...slots.flatMap((slot) => [
      env.DB.prepare("INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status) VALUES (?1 || ?2, 'kyoto', 'resource_kyoto_calendar', ?2, 'reservation', ?1, 'pending')").bind(id, slot),
      env.DB.prepare("INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status) VALUES (?1 || ?2, 'hana', ?2, 'reservation', ?1, 'pending')").bind(id, slot)
    ])
  ]);
};

beforeAll(async () => {
  for (const name of Object.keys(hotPathMigrations).sort()) {
    await env.DB.batch(migrationStatements(hotPathMigrations[name]).map((sql) => env.DB.prepare(sql)));
  }
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO stores (id, name, timezone) VALUES ('kyoto', 'Kyoto', 'Asia/Tokyo')"),
    env.DB.prepare("INSERT OR IGNORE INTO store_resources (id, store_id, name) VALUES ('resource_kyoto_calendar', 'kyoto', 'Kyoto')"),
    env.DB.prepare("DELETE FROM store_business_hours"),
    env.DB.prepare("INSERT INTO services (id, store_id, name, duration_minutes) VALUES ('menu-60', 'kyoto', 'Body', 60)"),
    env.DB.prepare("INSERT INTO customers (id, display_name, display_name_kana, phone_normalized) VALUES ('hana', 'Hana', 'ハナ', '09000001234')"),
    env.DB.prepare("INSERT INTO line_identities (id, customer_id, provider, channel_id, line_user_id, official_friend_status) VALUES ('hana-line', 'hana', 'line', 'channel', 'U-hana', 'friend')"),
    env.DB.prepare("INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token) VALUES ('operator', 'operator@example.invalid', 'operator-sub', 'system_admin', 1, 0)"),
    env.DB.prepare(`
      INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      VALUES ('phone', 'operator', 'phone.access', 'phone-token', 'iPhone', ?1, ?2, ?3, ?3)
    `).bind("0".repeat(64), new Date(Date.now() + 10 * MINUTE).toISOString(), new Date().toISOString()),
    env.DB.prepare(`UPDATE app_devices SET public_key = '${"B".repeat(87)}'`),
    env.DB.prepare("UPDATE app_devices SET paired_at = ?").bind(new Date().toISOString()),
    ...Array.from({ length: 7 }, (_, weekday) => env.DB.prepare("INSERT INTO store_business_hours (id, store_id, weekday, opens_at, closes_at, active) VALUES (?, 'kyoto', ?, '10:00', '19:00', 1)").bind(`h${weekday}`, weekday))
  ]);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("the app API on D1", () => {
  it("reads, books, moves and cancels", async () => {
    const press = { key: crypto.randomUUID(), customerId: "hana", storeId: "kyoto", menuIds: ["menu-60"], start: first };
    const made = await call(createBooking, "", press), { id } = made.json.booking as { id: string };
    expect(made).toMatchObject({ status: 200, json: { tell: "line", booking: { status: "confirmed", start: first } } });
    expect((await call(createBooking, "", press)).json).toEqual(made.json);
    expect((await call(readSent, `create/${press.key}`)).json).toEqual({ ...made.json, done: true });
    expect((await call(readSent, `cancel/${press.key}`)).json).toEqual({ ok: true, done: false });

    expect(await call(searchCustomers, "", { text: "はな" })).toMatchObject({ status: 200, json: { customers: [{ id: "hana", next: { start: first } }] } });
    expect(await call(searchCustomers, "", { text: "0001234" })).toMatchObject({ json: { customers: [{ id: "hana" }] } });
    expect(await call(readCustomer, "hana")).toMatchObject({ status: 200, json: { tell: "line", next: [{ id }] } });
    expect(await call(readBookingDetail, id)).toMatchObject({ status: 200, json: { can: { move: "line", cancel: "line" }, clashes: [] } });

    const move = { key: crypto.randomUUID(), version: 1, start: later };
    expect(await call(moveBooking, id, move)).toMatchObject({ status: 200, json: { booking: { start: later, version: 2 } } });
    expect(await call(moveBooking, id, move)).toMatchObject({ status: 200, json: { booking: { start: later, version: 2 } } });
    const desk = (await call(readDesk)).json as { bookings: { id: string }[]; hours: { storeId: string; date: string; free: { start: string }[] }[] };
    expect(desk.bookings.map((booking) => booking.id)).toEqual([id]);
    expect(desk.hours.flatMap((day) => day.free).map((span) => span.start)).toContain(first);
    expect(desk.hours.flatMap((day) => day.free).map((span) => span.start)).not.toContain(later);

    expect(await call(cancelBooking, id, { key: crypto.randomUUID(), version: 2 })).toMatchObject({ status: 200, json: { booking: { status: "cancelled" } } });
    expect((await env.DB.prepare("SELECT DISTINCT json_extract(metadata_json, '$.deviceId') AS device FROM audit_logs WHERE target_id = ?").bind(id).all()).results).toEqual([{ device: "phone" }]);
  });

  it("holds time under a name and lets go of it", async () => {
    // Two days are the longest hold: 576 locks, each with a line of history, in one batch.
    const press = { key: crypto.randomUUID(), storeId: "kyoto", start: tenOn(20), end: tenOn(22), label: "改装" };
    const made = await call(createHold, "", press), { id } = made.json.block as { id: string };
    expect(made).toMatchObject({ status: 200, json: { block: { start: press.start, end: press.end, source: "desk", label: "改装" } } });
    expect((await call(createHold, "", press)).json).toEqual(made.json);
    expect((await call(readSent, `hold/${press.key}`)).json).toEqual({ ...made.json, done: true });
    expect(await call(createHold, "", { ...press, key: crypto.randomUUID(), start: tenOn(21) })).toMatchObject({ status: 409, json: { error: "taken" } });
    expect((await call(readDesk)).json).toMatchObject({ blocks: [{ id }] });
    expect(await call(cancelHold, id, { key: crypto.randomUUID() })).toEqual({ status: 200, json: { ok: true, block: null } });
    expect((await call(readDesk)).json).toMatchObject({ blocks: [] });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_id = ?").bind(id).first())).toEqual({ n: 0 });
  });

  it("makes a plan from Google a booking, and keeps the rest of its time", async () => {
    // Twelve hours: the block lets go of 13 locks and keeps 131.
    const start = tenOn(24), end = new Date(Date.parse(start) + 720 * MINUTE).toISOString(), release = new Date(Date.parse(start) + 65 * MINUTE).toISOString();
    const event = { id: "plan", etag: "v1", status: "confirmed", summary: "山田 全身", start: { dateTime: start }, end: { dateTime: end } };
    await env.DB.batch([
      env.DB.prepare("UPDATE stores SET google_calendar_id = 'calendar' WHERE id = 'kyoto'"),
      env.DB.prepare(`
        INSERT INTO external_blocks (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status, google_event_id, google_event_etag)
        VALUES ('plan-block', 'kyoto', 'resource_kyoto_calendar', 'google_calendar', '山田 全身', ?, ?, 'active', 'plan', 'v1')
      `).bind(start, end),
      env.DB.prepare(`
        INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, external_block_id, google_etag, source_type, status, google_safe_snapshot_json)
        VALUES ('ledger', 'kyoto', 'calendar', 'plan', 'plan-block', 'v1', 'external_block', 'active', '{}')
      `),
      ...Array.from({ length: 144 }, (_, index) => env.DB.prepare(`
        INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status) VALUES (?, 'kyoto', 'resource_kyoto_calendar', ?, 'external_block', 'plan-block', 'confirmed')
      `).bind(`plan-${index}`, new Date(Date.parse(start) + index * 5 * MINUTE).toISOString()))
    ]);
    vi.stubGlobal("fetch", async (url: string) => Response.json(String(url).includes("oauth2") ? { access_token: "token", expires_in: 3600 } : event));
    const { privateKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", privateKey) as ArrayBuffer).toString("base64")}\n-----END PRIVATE KEY-----`;
    Object.assign(env, { GOOGLE_SERVICE_ACCOUNT_EMAIL: "calendar-sync@example.iam.gserviceaccount.com", GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: pem });

    const press = { key: crypto.randomUUID(), customerId: "hana", menuIds: ["menu-60"], seen: { start, end, label: "山田 全身" } };
    const made = await call(bookPlan, "plan-block", press), { id } = made.json.booking as { id: string };
    expect(made).toMatchObject({ status: 200, json: { tell: "none", booking: { start, release } } });
    expect((await call(bookPlan, "plan-block", press)).json).toEqual(made.json);
    expect((await call(readSent, `adopt/${press.key}`)).json).toEqual({ ...made.json, done: true });
    expect(await call(bookPlan, "plan-block", { ...press, key: crypto.randomUUID() })).toMatchObject({ status: 409, json: { error: "done", booking: { id } } });
    expect((await call(readDesk)).json).toMatchObject({ blocks: [{ id: "plan-block", start: release, end }], memos: [{ start, end, label: "山田 全身", bookingId: id }] });
    expect((await env.DB.prepare("SELECT owner_type, COUNT(*) AS n FROM slot_locks WHERE owner_id IN (?, 'plan-block') GROUP BY owner_type ORDER BY owner_type").bind(id).all()).results)
      .toEqual([{ owner_type: "external_block", n: 131 }, { owner_type: "reservation", n: 13 }]);
  });

  it("answers requests, and nothing once the device is stopped", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}"));
    await ask("yes", first);
    await ask("no", later);
    expect(await call(approveBooking, "yes", { key: crypto.randomUUID(), version: 1 })).toMatchObject({ status: 200, json: { booking: { status: "confirmed" } } });
    await env.DB.prepare("UPDATE admin_users SET role = 'owner' WHERE id = 'operator'").run();
    await env.DB.prepare("UPDATE admin_users SET role = 'system_admin' WHERE id = 'operator'").run();
    expect(await call(rejectBooking, "no", { key: crypto.randomUUID(), version: 1 })).toMatchObject({ status: 401, json: { error: "stopped" } });
    expect(await env.DB.prepare("SELECT status FROM reservations WHERE id = 'no'").first()).toEqual({ status: "pending_approval" });
  });
});

describe("a device's proof in the Workers runtime", () => {
  it("accepts the signature of the key it names, and of no other", async () => {
    const encode = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes as ArrayBuffer))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const make = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
    const [own, other] = [await make(), await make()], url = "https://admin.example.invalid/api/admin/app/v1/desk";
    const claims = encode(new TextEncoder().encode(JSON.stringify({ iat: Math.floor(Date.now() / 1000), m: "GET", u: await hex(url), b: await hex("") })));
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, own.privateKey, new TextEncoder().encode(`${DEVICE_PROOF_HEADER}.${claims}`));
    const proof = await readDeviceProof({ proof: `${DEVICE_PROOF_HEADER}.${claims}.${encode(signature)}`, method: "GET", url, body: new ArrayBuffer(0), nowMs: Date.now() });
    if (!proof.ok) throw new Error(proof.error);
    const point = async (key: CryptoKey) => encode(await crypto.subtle.exportKey("raw", key) as ArrayBuffer);
    expect([await proof.signedBy(await point(own.publicKey)), await proof.signedBy(await point(other.publicKey)), await proof.signedBy("B".repeat(87))]).toEqual([true, false, false]);
  });
});
