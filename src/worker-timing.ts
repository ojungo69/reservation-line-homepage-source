import { AsyncLocalStorage } from "node:async_hooks";

type Call = { startMs: number; durationMs: number; status: number };
type Timing = {
  kind: "http" | "scheduled";
  start: number;
  calls: number;
  outbound: Call[];
  pending: number;
  status: number;
  responseMs: number;
};
const timings = new AsyncLocalStorage<Timing>();

// Never pass the request, target URL or thrown value to the logger.
function finish(timing: Timing) {
  timing.pending -= 1;
  if (timing.pending !== 0) return;
  const { kind, status, responseMs, start, calls, outbound } = timing;
  try {
    console.info({ event: "worker_timing", kind, status, responseMs, durationMs: performance.now() - start, calls, outbound });
  } catch {
    // Reporting must never change the result observed by waitUntil or the caller.
  }
}

export function timeInvocation<T extends Response | void>(
  kind: Timing["kind"],
  run: () => Promise<T>
): Promise<T> {
  const timing: Timing = { kind, start: performance.now(), calls: 0, outbound: [], pending: 1, status: 0, responseMs: 0 };
  const pending = timings.run(timing, run);
  const done = (status: number) => {
    timing.responseMs = performance.now() - timing.start;
    timing.status = status;
    finish(timing);
  };
  void pending.then(response => done(response?.status ?? 200), () => done(0));
  return pending;
}

// Observe waitUntil work without delaying the response or replacing the registered promise.
export function trackBackground<T>(promise: Promise<T>): Promise<T> {
  const timing = timings.getStore();
  if (timing) {
    timing.pending += 1;
    const done = () => finish(timing);
    void promise.then(done, done);
  }
  return promise;
}

export function timeOutbound(run: () => Promise<Response>): Promise<Response> {
  const timing = timings.getStore();
  if (!timing) return run();
  timing.calls += 1;
  if (timing.calls > 16) return run();
  const start = performance.now();
  const call = { startMs: start - timing.start, durationMs: 0, status: 0 };
  timing.outbound.push(call);
  const finish = (status: number) => {
    call.durationMs = performance.now() - start;
    call.status = status;
  };
  const pending = run();
  void pending.then(response => finish(response.status), () => finish(0));
  return pending;
}
