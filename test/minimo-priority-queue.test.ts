import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerBindings } from "../src/bindings";
import worker from "../src/index";
import { D1_DR_FREEZE_RETRY_DELAY_SECONDS } from "../src/runtime-config";
import { enqueueMinimoClose } from "../src/queue/minimo-close";

const mock = vi.hoisted(() => ({
  run: vi.fn(), expire: vi.fn(), pull: vi.fn(), push: vi.fn(), line: vi.fn(), capture: vi.fn()
}));

vi.mock("@sentry/cloudflare", () => ({
  withSentry: (_options: unknown, handler: unknown) => handler,
  instrumentWorkflowWithSentry: (_options: unknown, workflow: unknown) => workflow,
  captureException: mock.capture
}));
vi.mock("../src/app", () => ({ createApp: () => ({}) }));
vi.mock("../src/minimo/sync", () => ({ runMinimoPriority: mock.run }));
vi.mock("../src/google/import-sync", () => ({ processDueGoogleCalendarImportJobs: mock.pull }));
vi.mock("../src/google/calendar-sync", () => ({ processDueCalendarSyncJobs: mock.push }));
vi.mock("../src/line/notifications", () => ({ processDueLineNotificationJobs: mock.line }));
vi.mock("../src/reservations/expiration", () => ({ expirePendingReservations: mock.expire }));

const first = crypto.randomUUID();
const second = crypto.randomUUID();
const priority = (reservationId: string = first) => ({ type: "minimo_close_v1", reservationId });
const google = { type: "google_sync_job_available" };
const env = { DB: {}, ENVIRONMENT: "staging", MINIMO_SYNC_MODE: "apply" } as WorkerBindings;
const done = { closed: 2, days: 1, retry: [], deferred: 0 };
const message = (body: unknown, attempts = 1, age = 0) => ({
  body, attempts, id: crypto.randomUUID(), timestamp: new Date(Date.now() - age), ack: vi.fn(), retry: vi.fn()
});

function batch(messages: Message[], queue = "reservation-line-homepage-staging-google-sync") {
  return { queue, messages, ackAll: vi.fn(), retryAll: vi.fn(), metadata: {} as MessageBatchMetadata };
}

async function deliver(input: MessageBatch, changes: Partial<WorkerBindings> = {}) {
  await worker.queue(input, { ...env, ...changes }, {} as ExecutionContext);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  mock.run.mockResolvedValue(done);
  mock.expire.mockResolvedValue({ ok: true, expired: 0 });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  const logs = JSON.stringify([console.info, console.warn, console.error, mock.capture].map(fn => vi.mocked(fn).mock.calls));
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const value of [first, second, "sensitive response", "unwanted"]) expect(logs).not.toContain(value);
});

describe("Minimo priority queue", () => {
  it("delivers only the opaque reservation ID on the existing transport", async () => {
    const send = vi.fn();
    const sender = { ...env, GOOGLE_SYNC_QUEUE: { send } as unknown as Queue };
    await enqueueMinimoClose(sender, first);
    expect(send).toHaveBeenCalledExactlyOnceWith(priority());
    await enqueueMinimoClose(sender, "unwanted");
    await enqueueMinimoClose({ ...sender, MAINTENANCE_MODE: "d1-dr-freeze" }, first);
    expect(send).toHaveBeenCalledOnce();
  });

  it("keeps missing, throwing and rejecting transports out of the reservation result", async () => {
    const error = new Error("sensitive response " + first);
    const send = vi.fn().mockImplementationOnce(() => { throw error; }).mockRejectedValueOnce(error);
    const sender = { ...env, GOOGLE_SYNC_QUEUE: { send } as unknown as Queue };
    await enqueueMinimoClose(env, first);
    await enqueueMinimoClose(sender, first);
    await enqueueMinimoClose(sender, first);
    expect(send).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledTimes(2);
  });

  it("coalesces valid bookings, skipping Google, expiry and LINE work on a priority-only delivery", async () => {
    const input = batch([message(priority()), message(priority()), message(priority(second))]);
    await deliver(input);
    expect(mock.run).toHaveBeenCalledExactlyOnceWith({ db: env.DB, env, reservationIds: [first, second] });
    expect(mock.expire).not.toHaveBeenCalled();
    expect(mock.pull).not.toHaveBeenCalled();
    expect(mock.push).not.toHaveBeenCalled();
    expect(mock.line).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith("minimo_priority_complete", expect.objectContaining({ days: 1, closed: 2 }));
    for (const entry of input.messages) expect(entry.ack).toHaveBeenCalledOnce();
  });

  it("limits Google work in a mixed delivery to the ordinary signals", async () => {
    const input = batch([message(google), message(priority()), message({ kind: "kick" }), message(priority(""))]);
    await deliver(input);
    expect(mock.expire).toHaveBeenCalledOnce();
    expect(mock.pull).toHaveBeenCalledExactlyOnceWith({ db: env.DB, env, maxJobs: 2 });
    expect(mock.push).toHaveBeenCalledExactlyOnceWith({ db: env.DB, env, maxJobs: 2 });
    expect(mock.run).toHaveBeenCalledExactlyOnceWith({ db: env.DB, env, reservationIds: [first] });
    expect(input.ackAll).toHaveBeenCalledOnce();
  });

  it("runs Google exports while Minimo is awaiting an external response", async () => {
    let release!: (value: typeof done) => void;
    mock.run.mockReturnValueOnce(new Promise<typeof done>(resolve => { release = resolve; }));
    const delivery = deliver(batch([message(google), message(priority())]));
    try {
      await vi.waitFor(() => expect(mock.push).toHaveBeenCalledOnce());
    } finally {
      release(done);
      await delivery;
    }
  });

  it("keeps an individual delivery error from overriding Google's successful result", async () => {
    const close = message(priority());
    close.ack.mockImplementationOnce(() => { throw new Error("sensitive response " + second); });
    const input = batch([close, message(google)]);
    await deliver(input);
    expect(mock.push).toHaveBeenCalledOnce();
    expect(input.ackAll).toHaveBeenCalledOnce();
    expect(console.warn).toHaveBeenCalledWith("minimo_priority_delivery_failed");
    expect(mock.capture).not.toHaveBeenCalled();
  });

  it("does not touch Minimo in a normal Google batch", async () => {
    const input = batch([message(google), message(null)]);
    await deliver(input);
    expect(mock.run).not.toHaveBeenCalled();
    expect(mock.pull).toHaveBeenCalledExactlyOnceWith({ db: env.DB, env, maxJobs: 2 });
    expect(mock.push).toHaveBeenCalledExactlyOnceWith({ db: env.DB, env, maxJobs: 2 });
    expect(input.ackAll).toHaveBeenCalledOnce();
  });

  it("ignores malformed, expired and over-budget priority messages", async () => {
    const input = batch([
      message({ type: "minimo_close_v1" }), message({ ...priority(), name: "unwanted" }),
      message(priority("bad value")), message(priority(), 6), message(priority(), 0),
      message(priority(), 1, 600_000), message(priority(), 1, -1), message(priority(), 1, Number.NaN)
    ]);
    await deliver(input);
    expect(mock.run).not.toHaveBeenCalled();
    expect(mock.expire).not.toHaveBeenCalled();
    for (const entry of input.messages) expect(entry.ack).toHaveBeenCalledOnce();
  });

  it.each([[1, 15], [2, 30], [3, 60], [4, 120]])("delays just one copy of a busy booking on delivery %i", async (attempts, delaySeconds) => {
    const busy = message(priority(), attempts);
    const duplicate = message(priority(), attempts);
    const other = message(priority(second));
    mock.run.mockResolvedValueOnce({ ...done, retry: [first] });
    await deliver(batch([busy, duplicate, other, message(google)]));
    expect(busy.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds });
    expect(busy.ack).not.toHaveBeenCalled();
    expect(duplicate.ack).toHaveBeenCalledOnce();
    expect(duplicate.retry).not.toHaveBeenCalled();
    expect(other.ack).toHaveBeenCalledOnce();
  });

  it.each([false, true])("retries the freshest copy with the most attempts left, reversed=%s", async reversed => {
    const oldRetry = message(priority(), 4, 180_000);
    const initial = message(priority(), 1, 1_000);
    const olderTie = message(priority(second), 3, 40_000);
    const newerTie = message(priority(second), 3, 30_000);
    const fewerTriesLeft = message(priority(second), 4, 20_000);
    const input = [oldRetry, initial, olderTie, newerTie, fewerTriesLeft];
    mock.run.mockResolvedValueOnce({ ...done, retry: [first, second] });
    await deliver(batch(reversed ? input.toReversed() : input));
    expect(initial.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 15 });
    expect(newerTie.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 60 });
    for (const entry of [oldRetry, olderTie, fewerTriesLeft]) {
      expect(entry.retry).not.toHaveBeenCalled();
      expect(entry.ack).toHaveBeenCalledOnce();
    }
  });

  it("defers to the sweep at the delivery limit or when the wait would exceed the deadline", async () => {
    const final = message(priority(), 5);
    const old = message(priority(second), 1, 580_000);
    mock.run.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(10_000);
      return { ...done, retry: [first, second] };
    });
    await deliver(batch([final, old]));
    expect(mock.run).toHaveBeenCalledOnce();
    for (const entry of [final, old]) {
      expect(entry.retry).not.toHaveBeenCalled();
      expect(entry.ack).toHaveBeenCalledOnce();
    }
  });

  it("preserves Google's hard failure while explicitly acknowledging completed Minimo work", async () => {
    const close = message(priority());
    const error = new Error("google failed");
    mock.push.mockRejectedValueOnce(error);
    await expect(deliver(batch([close, message(google)]))).rejects.toBe(error);
    expect(close.ack).toHaveBeenCalledOnce();
    expect(mock.capture).toHaveBeenCalledOnce();
  });

  it("preserves Google's transient D1 retry without resending a handled priority job", async () => {
    const close = message(priority());
    const input = batch([close, message(google)]);
    mock.pull.mockRejectedValueOnce(new Error("Currently processing a long-running export"));
    await deliver(input);
    expect(input.retryAll).toHaveBeenCalledWith({ delaySeconds: D1_DR_FREEZE_RETRY_DELAY_SECONDS });
    expect(close.ack).toHaveBeenCalledOnce();
    expect(mock.capture).not.toHaveBeenCalled();
  });

  it.each([true, false])("retries an export lock for Minimo alone, with Google present=%s", async mixed => {
    const busy = message(priority(), 2);
    const final = message(priority(second), 5);
    const input = batch([busy, final, ...(mixed ? [message(google)] : [])]);
    mock.run.mockRejectedValueOnce(new Error("D1_ERROR: Currently processing a long-running export. " + first));
    await deliver(input);
    expect(busy.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 30 });
    expect(busy.ack).not.toHaveBeenCalled();
    expect(final.retry).not.toHaveBeenCalled();
    expect(final.ack).toHaveBeenCalledOnce();
    expect(input.retryAll).not.toHaveBeenCalled();
    expect(mock.push).toHaveBeenCalledTimes(mixed ? 1 : 0);
    expect(mock.capture).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith("minimo_priority_d1_export_locked", { retried: 1, deferred: 1 });
    expect(console.info).not.toHaveBeenCalled();
  });

  it("never schedules a Minimo export retry past the deadline when both systems are locked", async () => {
    const old = message(priority(), 1, 599_000);
    const input = batch([old, message(google)]);
    const error = { message: "Currently processing a long-running export" };
    mock.run.mockRejectedValueOnce(error);
    mock.push.mockRejectedValueOnce(error);
    await deliver(input);
    expect(old.retry).not.toHaveBeenCalled();
    expect(old.ack).toHaveBeenCalledBefore(input.retryAll);
    expect(input.retryAll).toHaveBeenCalledWith({ delaySeconds: D1_DR_FREEZE_RETRY_DELAY_SECONDS });
  });

  it("keeps priority failures out of Google retries, logs and Sentry", async () => {
    const close = message(priority());
    const input = batch([close, message(google)]);
    mock.run.mockRejectedValueOnce(new Error("sensitive response " + first));
    await deliver(input, { GOOGLE_IMPORT_ENABLED: "false" });
    expect(mock.pull).not.toHaveBeenCalled();
    expect(mock.push).toHaveBeenCalledOnce();
    expect(close.ack).toHaveBeenCalledOnce();
    expect(input.ackAll).toHaveBeenCalledOnce();
    expect(mock.capture).not.toHaveBeenCalled();
  });

  it("routes a production close separately from the ordinary Google kick", async () => {
    const send = vi.fn();
    const live = { ENVIRONMENT: "production", GOOGLE_SYNC_QUEUE: { send } as unknown as Queue };
    await enqueueMinimoClose({ ...env, ...live }, first);
    expect(send).toHaveBeenCalledExactlyOnceWith(priority());
    const close = message(priority());
    await deliver(batch([message(google), close], "reservation-line-homepage-production-google-sync"), live);
    expect(mock.run).toHaveBeenCalledExactlyOnceWith({ db: env.DB, env: { ...env, ...live }, reservationIds: [first] });
    expect(close.ack).toHaveBeenCalledOnce();
    expect(mock.push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ maxJobs: 1 }));
    expect(mock.line).not.toHaveBeenCalled();
  });

  it.each([
    { ENVIRONMENT: "local" }, { ENVIRONMENT: "" }, { ENVIRONMENT: "unexpected" },
    { MINIMO_SYNC_MODE: "off" }, { MINIMO_SYNC_MODE: "preview" },
    { ENVIRONMENT: "production", MINIMO_SYNC_MODE: "off" },
    { ENVIRONMENT: "production", MINIMO_SYNC_MODE: "preview" },
    { ENVIRONMENT: "production", EMERGENCY_D1_FREEZE: "true" }
  ])(
    "keeps sending and delivery inactive for %j", async changes => {
      const send = vi.fn();
      await enqueueMinimoClose({ ...env, ...changes, GOOGLE_SYNC_QUEUE: { send } as unknown as Queue }, first);
      expect(send).not.toHaveBeenCalled();
      const close = message(priority());
      await deliver(batch([close]), changes);
      expect(mock.run).not.toHaveBeenCalled();
      expect(mock.expire).not.toHaveBeenCalled();
      expect(close.ack).toHaveBeenCalledOnce();
    }
  );

  it("leaves priority-only freezes to the next sweep without a retry or a false Google warning", async () => {
    const input = batch([message(priority())]);
    await deliver(input, { EMERGENCY_D1_FREEZE: "true" });
    expect(input.messages[0].ack).toHaveBeenCalledOnce();
    expect(input.retryAll).not.toHaveBeenCalled();
    expect(mock.run).not.toHaveBeenCalled();
    expect(mock.expire).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("keeps only regular signals on the existing freeze retry schedule", async () => {
    const close = message(priority());
    const expired = message(priority(second), 5, 650_000);
    const normal = message(google);
    const input = batch([close, normal, expired]);
    await deliver(input, { MAINTENANCE_MODE: "d1-dr-freeze" });
    expect(close.ack).toHaveBeenCalledOnce();
    expect(expired.ack).toHaveBeenCalledOnce();
    expect(normal.ack).not.toHaveBeenCalled();
    expect(input.retryAll).toHaveBeenCalledWith({ delaySeconds: D1_DR_FREEZE_RETRY_DELAY_SECONDS });
    expect(close.ack).toHaveBeenCalledBefore(input.retryAll);
    expect(mock.run).not.toHaveBeenCalled();
    expect(mock.expire).not.toHaveBeenCalled();
    expect(JSON.parse(vi.mocked(console.warn).mock.calls[0][0])).toMatchObject({
      event_type: "d1_dr_freeze_queue_retry", message_count: 1
    });
  });

  it("does not consume priority work from LINE or the DLQ", async () => {
    const line = batch([message(google)], "reservation-line-notifications");
    await deliver(line, { EMERGENCY_D1_FREEZE: "true", ENVIRONMENT: undefined });
    expect(line.retryAll).toHaveBeenCalledWith({ delaySeconds: D1_DR_FREEZE_RETRY_DELAY_SECONDS });
    expect(JSON.parse(vi.mocked(console.warn).mock.calls[0][0])).toMatchObject({
      environment: "unknown", queue: "reservation-line-notifications", message_count: 1
    });
    await deliver(batch([message(priority())], "reservation-google-sync-dlq"));
    expect(mock.expire).not.toHaveBeenCalled();
    await deliver(batch([message(priority())], "reservation-line-notifications"));
    expect(mock.line).toHaveBeenCalledOnce();
    expect(mock.run).not.toHaveBeenCalled();
  });
});
