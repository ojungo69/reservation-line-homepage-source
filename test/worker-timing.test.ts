import { afterEach, describe, expect, it, vi } from "vitest";
import { withOutboundTimeout } from "../src/outbound-timeout";
import { timeInvocation, trackBackground } from "../src/worker-timing";

afterEach(() => vi.restoreAllMocks());

describe("worker timing", () => {
  it("separates concurrent invocations and never reports request or error data", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const fail = new Error("private error");
    const bad = withOutboundTimeout(async () => { throw fail; });
    const good = withOutboundTimeout(async () => new Response("private body", { status: 201 }));
    const url = "https://example.org/private?token=private";
    const [first, second] = await Promise.allSettled([
      timeInvocation("http", () => good(url, { headers: { cookie: "private" } })),
      timeInvocation("scheduled", () => bad(url))
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second).toEqual({ status: "rejected", reason: fail });
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|example|token|cookie/);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "worker_timing", kind: "http", status: 201, durationMs: expect.any(Number),
      outbound: [expect.objectContaining({ status: 201, startMs: expect.any(Number), durationMs: expect.any(Number) })]
    }));
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      kind: "scheduled", status: 0, outbound: [expect.objectContaining({ status: 0 })]
    }));
  });

  it("limits detail, retains the total and leaves unrelated calls alone", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const get = withOutboundTimeout(async () => new Response());
    await get("https://example.org");
    expect(log).not.toHaveBeenCalled();
    await timeInvocation("scheduled", async () => {
      for (let i = 0; i < 20; ++i) await get("https://example.org");
    });
    expect(log.mock.calls[0][0].outbound).toHaveLength(16);
    expect(log.mock.calls[0][0]).toMatchObject({ status: 200, calls: 20 });
  });

  it("returns the response before background work, but includes its late outbound calls", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const get = withOutboundTimeout(async () => new Response(null, { status: 204 }));
    let background!: Promise<Response>;
    const response = await timeInvocation("http", async () => {
      background = trackBackground(gate.then(() => get("https://example.org/private")));
      return new Response(null, { status: 202 });
    });
    expect(response.status).toBe(202);
    expect(log).not.toHaveBeenCalled();
    release();
    await background;
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 202, calls: 1, responseMs: expect.any(Number), outbound: [expect.objectContaining({ status: 204 })]
    }));
  });

  it("finishes after a rejected background task without changing its rejection", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const task = Promise.reject(new Error("private"));
    await timeInvocation("http", async () => {
      expect(trackBackground(task)).toBe(task);
      return new Response();
    });
    await expect(task).rejects.toThrow("private");
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });

  it("preserves the exact promise even when logging fails", async () => {
    vi.spyOn(console, "info").mockImplementation(() => { throw new Error("unavailable"); });
    const pending = Promise.resolve();
    expect(timeInvocation("scheduled", () => pending)).toBe(pending);
    await expect(pending).resolves.toBeUndefined();
  });
});
