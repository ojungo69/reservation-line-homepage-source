import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app";
import type { WorkerBindings } from "../src/bindings";
import worker from "../src/index";
import { createDevice } from "../src/minimo/connector";
import { runMinimoSync } from "../src/minimo/sync";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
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

/** Books 16:00 JST this many minutes after the 09:00 sweep; its close ends uncertain and is redelivered as the consumer asks. */
async function uncertainClose(write: string, minutes: number) {
  const f = createMinimoFixture("apply");
  onTestFinished(() => f.db.sqlite.close());
  const day = "salon-kyoto:2026-09-29";
  const account = f.accounts[0];
  const connectorKey = btoa("t".repeat(32));
  let tick = f.now();
  const now = () => ++tick;
  const posts = () => f.requests.filter(r => r.method === "POST" && r.path.endsWith("/schedule")).length;
  let misread = false;
  const device = createDevice({
    account, connectorKey, now, write: true, pace: f.pace, checkpoint() {}, onFailure() {}, isHeld: () => false,
    fetchImpl: async (input, init) => {
      const response = await f.fetchImpl(input, init);
      if (!misread || !posts() || !String(input).includes("/schedule?")) return response;
      // The first read-back shows a start that nobody planned.
      misread = false;
      const body = await response.json() as { entries: { schedule: string[] }[] };
      body.entries[0].schedule.push("2026-09-29 11:00:00");
      return Response.json(body);
    }
  });
  const env = {
    ...f.env, DB: f.db, ENVIRONMENT: "production", MINIMO_CONNECTOR: { fetch: device },
    MINIMO_ACCOUNTS_JSON: JSON.stringify([{ ...account, password: undefined, connectorKey }])
  } as unknown as WorkerBindings;
  const sweep = () => runMinimoSync({ db: env.DB, env, now, pace: f.pace, fetchImpl: vi.fn() });
  const status = () => f.db.sqlite.prepare("SELECT status FROM minimo_schedule_state WHERE date='2026-09-29'").get()?.status;
  await sweep();
  expect(f.remote.get(day)).toEqual(["2026-09-29 16:00:00"]);
  const reservationId = crypto.randomUUID();
  seedLockOwnerReservation(f.db.sqlite, { id: reservationId, customerId: "customer", resourceId: account.staff[0].resourceId,
    startAt: "2026-09-29T07:00:00.000Z", endAt: "2026-09-29T07:30:00.000Z" });
  f.requests.length = 0;
  misread = true;
  if (write === "never landed") f.answerPosts("200-not-applied");

  tick += minutes * 60_000;
  vi.useFakeTimers({ toFake: ["Date"], now: tick });
  vi.spyOn(Date, "now").mockImplementation(now);
  const timestamp = new Date();
  const delays: number[] = [];
  const states: unknown[] = [];
  // Redeliver exactly when the consumer asks for it, until it acknowledges the message.
  for (let attempts = 1; attempts === delays.length + 1; attempts += 1) {
    const message = { body: { type: "minimo_close_v1", reservationId }, attempts, id: "test", timestamp, ack: vi.fn(), retry: vi.fn() };
    await worker.queue({
      queue: "reservation-line-homepage-production-google-sync", messages: [message], ackAll: vi.fn(), retryAll: vi.fn(),
      metadata: {} as MessageBatchMetadata
    }, env, {} as ExecutionContext);
    f.answerPosts("204");
    states.push(status());
    for (const [{ delaySeconds }] of message.retry.mock.calls) {
      delays.push(delaySeconds);
      tick += delaySeconds * 1000;
    }
  }
  expect(delays).toEqual([15, 30, 60, 120]);
  const sweepAt = async (time: string) => {
    tick = Date.parse(`2026-09-29T${time}+09:00`);
    await sweep();
    return status();
  };
  return { states, posts, sweepAt, open: () => f.remote.get(day) };
}

it.each(["landed", "never landed"])("settles a close that %s on the last of the queue's own retries, with no sweep between", async write => {
  const { states, posts, open } = await uncertainClose(write, 1);
  expect(states).toEqual(["pending", "pending", "pending", "pending", "verified"]);
  expect(open()).toEqual([]);
  expect(posts()).toBe(write === "landed" ? 1 : 2);
});

it("leaves an uncertain close to the store's next sweep when the last retry comes just before a cron tick", async () => {
  // Booked at 09:03, so the last delivery comes at 09:06:45.
  const { states, open, sweepAt } = await uncertainClose("never landed", 3);
  expect(states).toEqual(["pending", "pending", "pending", "pending", "pending"]);
  // The store's sweep is due half an hour after the one at 09:00.
  expect([await sweepAt("09:07:05"), await sweepAt("09:17:05")]).toEqual(["pending", "pending"]);
  expect(open()).toEqual(["2026-09-29 16:00:00"]);
  expect(await sweepAt("09:27:05")).toBe("verified");
  expect(open()).toEqual([]);
});
