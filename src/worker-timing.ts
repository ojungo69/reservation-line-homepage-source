import { AsyncLocalStorage } from "node:async_hooks";

type Call = { startMs: number; durationMs: number; status: number };
type Timing = { start: number; calls: number; outbound: Call[] };
const timings = new AsyncLocalStorage<Timing>();

// Never pass the request, target URL or thrown value to the logger.
export function timeInvocation<T extends Response | void>(
  kind: "http" | "scheduled",
  run: () => Promise<T>
): Promise<T> {
  const timing: Timing = { start: performance.now(), calls: 0, outbound: [] };
  const pending = timings.run(timing, run);
  const finish = (status: number) => {
    try {
      console.info({
        event: "worker_timing", kind, status, durationMs: performance.now() - timing.start,
        calls: timing.calls, outbound: timing.outbound
      });
    } catch {
      // Reporting must never change the result observed by waitUntil or the caller.
    }
  };
  void pending.then(response => finish(response?.status ?? 200), () => finish(0));
  return pending;
}

export function timeOutbound(run: () => Promise<Response>): Promise<Response> {
  const timing = timings.getStore();
  if (!timing || ++timing.calls > 16) return run();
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
