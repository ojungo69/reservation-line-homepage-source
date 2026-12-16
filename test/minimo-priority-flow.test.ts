import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import type { WorkerBindings } from "../src/bindings";
import worker from "../src/index";
import { createDevice } from "../src/minimo/connector";
import { runMinimoSync } from "../src/minimo/sync";
import { createMinimoFixture } from "./helpers/minimo";

vi.mock("@sentry/cloudflare", () => ({
  withSentry: (_options: unknown, handler: unknown) => handler,
  instrumentWorkflowWithSentry: (_options: unknown, workflow: unknown) => workflow
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["staging", "production"])("protects an hour booking on the first %s delivery without another sweep", async environment => {
  const f = createMinimoFixture("apply");
  const db = f.db.sqlite;
  const date = "2026-09-30";
  const day = `salon-kyoto:${date}`;
  const starts = ["17:00", "19:00", "19:30", "20:00"].map(time => `${date} ${time}:00`);
  f.remote.set(day, starts);
  const queued: unknown[] = [];
  const waiting: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => waiting.push(work) } as unknown as ExecutionContext;
  const account = f.accounts[0];
  const connectorKey = btoa("t".repeat(32));
  let tick = f.now();
  const now = () => ++tick;
  const device = createDevice({
    account, connectorKey, now, write: true, pace: f.pace, fetchImpl: f.fetchImpl,
    checkpoint() {}, onFailure() {}, isHeld: () => false
  });
  const env = {
    ...f.env, DB: f.db, ENVIRONMENT: environment, LINE_CHANNEL_ID: "example",
    MINIMO_CONNECTOR: { fetch: device },
    MINIMO_ACCOUNTS_JSON: JSON.stringify([{ ...account, password: undefined, connectorKey }]),
    TURNSTILE_SECRET_KEY: "fixture", TURNSTILE_EXPECTED_HOSTNAME: "reservation.test",
    TURNSTILE_EXPECTED_ACTION: "reservation-submit",
    GOOGLE_SYNC_QUEUE: { send: async (body: unknown) => { queued.push(body); } }
  } as unknown as WorkerBindings;
  try {
    db.exec(`UPDATE store_business_hours SET opens_at='09:00', closes_at='22:00', active=1 WHERE store_id='kyoto';
      UPDATE services SET duration_minutes=55 WHERE id='service_kyoto_default_60'`);
    await runMinimoSync({ db: env.DB, env, now, pace: f.pace, fetchImpl: vi.fn() });
    expect(f.remote.get(day)).toEqual(starts);
    f.requests.length = 0;
    tick += 60_000;
    vi.useFakeTimers({ toFake: ["Date"], now: tick });
    vi.spyOn(Date, "now").mockImplementation(now);
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("siteverify")) return Response.json({ success: true, hostname: "reservation.test", action: "reservation-submit" });
      if (url.includes("/verify")) return Response.json({ sub: "user", aud: "example", exp: 4_102_444_800, iat: 1_700_000_000, nonce: "random" });
      if (url.includes("/v2/profile")) return Response.json({ userId: "user" });
      if (url.includes("/friendship/")) return Response.json({ friendFlag: true });
      throw new Error("Direct server requests to the salon must not occur");
    });
    const app = createApp();
    const endpoint = "https://reservation.test/api/public/reservations";
    const headers = { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.21" };
    const invalid = await app.fetch(new Request(endpoint, { method: "POST", headers, body: "{}" }), env, ctx);
    expect(invalid.status).toBe(400);
    await Promise.all(waiting);
    expect(queued).toHaveLength(0);
    const response = await app.fetch(new Request(endpoint, {
      method: "POST", headers,
      body: JSON.stringify({
        storeId: "kyoto", resourceId: f.accounts[0].staff[0].resourceId, serviceId: "service_kyoto_default_60",
        startAt: `${date}T10:00:00.000Z`, idToken: "fixture", nonce: "random", lineAccessToken: "fixture",
        turnstileToken: "fixture", idempotencyKey: "priority-flow-fixture",
        customer: { displayName: "予約 花子", displayNameKana: "ヨヤク ハナコ", phone: "075-123-4568" },
        consents: { noticeVersion: "notice-terms-2026-06", cancellationPolicyVersion: "cancel-2026-08-31", privacyPolicyVersion: "privacy-2026-06" }
      })
    }), env, ctx);
    expect(await response.json()).toMatchObject({ status: "pending_approval" });
    await Promise.all(waiting);
    expect(f.requests).toEqual([]);
    const body = queued.find(item => (item as { type: string }).type === "minimo_close_v1");
    expect(body).toBeDefined();
    const ack = vi.fn();
    const message = { body, attempts: 1, id: "test", timestamp: new Date(), ack, retry: vi.fn() };
    const batch = {
      queue: `reservation-line-homepage-${environment}-google-sync`, messages: [message], ackAll: vi.fn(), retryAll: vi.fn(),
      metadata: {} as MessageBatchMetadata
    };
    await worker.queue(batch, env, ctx);
    expect(ack).toHaveBeenCalledOnce();
    expect(f.remote.get(day)).toEqual([starts[0], starts[3]]);
    expect(f.requests.filter(r => r.path.endsWith("/schedule")).map(r => r.method)).toEqual(["GET", "GET", "POST", "GET"]);
  } finally {
    db.close();
  }
});
