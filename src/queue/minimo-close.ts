import type { WorkerBindings } from "../bindings";
import { runMinimoPriority } from "../minimo/sync";
import { isTransientD1Error } from "../outbound-timeout";
import { isD1DrFreezeMaintenanceMode } from "../runtime-config";

const TYPE = "minimo_close_v1";
const RESERVATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const RETRY_DELAYS = [15, 30, 60, 120];
const TTL_MS = 10 * 60_000;

function enabled(env: Partial<WorkerBindings>) {
  return (env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "production")
    && env.MINIMO_SYNC_MODE === "apply" && !isD1DrFreezeMaintenanceMode(env);
}

export async function enqueueMinimoClose(env: Partial<WorkerBindings>, reservationId: string): Promise<void> {
  if (!enabled(env) || !RESERVATION_ID.test(reservationId)) return;
  try {
    await env.GOOGLE_SYNC_QUEUE?.send({ type: TYPE, reservationId });
  } catch {
    // The scheduled sweep covers missed signals. Never log the body or a provider response.
    console.warn("minimo_priority_enqueue_failed");
  }
}

type CloseMessage = Message<{ type: typeof TYPE; reservationId?: unknown }>;
type ReadyMessage = Message<{ type: typeof TYPE; reservationId: string }>;

// Route by type alone so a malformed close request cannot count as Google work.
export function isMinimoClose(message: Message): message is CloseMessage {
  const { body } = message;
  return typeof body === "object" && body !== null && "type" in body && body.type === TYPE;
}

function fresh(message: Message, now: number) {
  const age = now - message.timestamp.getTime();
  return age >= 0 && age < TTL_MS;
}

function eligible(message: CloseMessage, now: number): message is ReadyMessage {
  const { body, attempts } = message;
  return Object.keys(body).length === 2 && typeof body.reservationId === "string" && RESERVATION_ID.test(body.reservationId)
    && Number.isInteger(attempts) && attempts >= 1 && attempts <= RETRY_DELAYS.length + 1 && fresh(message, now);
}

function retryOrAck(ready: readonly ReadyMessage[], retryIds: readonly string[]) {
  const retry = new Set(retryIds);
  const now = Date.now();
  // Keep the largest remaining retry budget when a fresh signal and its older retries arrive together.
  const ordered = ready.toSorted((a, b) => a.attempts - b.attempts || b.timestamp.getTime() - a.timestamp.getTime());
  for (const message of ordered) {
    const delaySeconds = RETRY_DELAYS[message.attempts - 1];
    if (delaySeconds && fresh(message, now + delaySeconds * 1000) && retry.delete(message.body.reservationId)) {
      message.retry({ delaySeconds });
    } else {
      message.ack();
    }
  }
  return { retried: retryIds.length - retry.size, deferred: retry.size };
}

export async function consumeMinimoCloses(env: WorkerBindings, messages: readonly CloseMessage[]) {
  if (!messages.length) return;
  const start = Date.now();
  const active = enabled(env);
  const ready = messages.flatMap(message => {
    if (active && eligible(message, start)) return [message];
    message.ack();
    return [];
  });
  if (!ready.length) return;

  const reservationIds = [...new Set(ready.map(message => message.body.reservationId))];
  let result;
  try {
    result = await runMinimoPriority({ db: env.DB, env, reservationIds });
  } catch (error) {
    if (isTransientD1Error(error)) {
      console.warn("minimo_priority_d1_export_locked", retryOrAck(ready, reservationIds));
    } else {
      for (const message of ready) message.ack();
      console.warn("minimo_priority_failed", { requests: reservationIds.length });
    }
    return;
  }

  const { retried, deferred } = retryOrAck(ready, result.retry);
  console.info("minimo_priority_complete", {
    requests: reservationIds.length, days: result.days, closed: result.closed, durationMs: Date.now() - start,
    retried, deferred: result.deferred + deferred
  });
}
