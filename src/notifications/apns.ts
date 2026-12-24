import type { Context } from "hono";
import { isUsable, PERSON_ALLOWED, type DeviceState } from "../app-api/auth";
import { answerBy, type BookingRow } from "../app-api/desk";
import type { WorkerBindings } from "../bindings";
import { mapConcurrent } from "../concurrency";
import { base64UrlEncodeBytes, base64UrlEncodeJson, pemToArrayBuffer } from "../google/service-account";
import { errorText } from "../logging";
import { boundedBytes } from "../minimo/client";
import { cancelUnreadBody, defaultOutboundFetcher } from "../outbound-timeout";
import { APP_PUSH_HOSTS } from "../pii-normalize";
import type { AppEnvironment } from "../routes/types";
import { isAppApiEnabled } from "../runtime-config";
import { safeCaptureException } from "../sentry-helpers";
import { trackBackground } from "../worker-timing";

// Unlike the browser's (admin-push.ts), a request is marked only after a device took its notice, so that the cron can try again.
// A notice lies on a lock screen: the store and the time, and nothing about the customer.

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

// waitUntil ends 30 seconds after the answer, and the mark has to be written by then.
const TIMEOUT_MS = 10 * SECOND;
// The cron gives a round 90 seconds. While Apple hangs, a request takes ten for every four devices: none is started after the first minute.
const MAX_PER_ROUND = 8, ROUND_MS = MINUTE;

type SigningKey = { topic: string; authorization: string };
// The value, never a promise: a Worker must not wait for work that another request started.
let cached: { json: string; iat: number; key: SigningKey | null } | undefined;

const isAppleId = (value: unknown): value is string => typeof value === "string" && /^[A-Z0-9]{10}$/.test(value);
const isTopic = (value: unknown): value is string => typeof value === "string" && /^[\w.-]+$/.test(value);

const createKey = async (json: string, iat: number): Promise<SigningKey | null> => {
  try {
    const { teamId, keyId, privateKey, topic }: Record<string, unknown> = JSON.parse(json);
    const pkcs8 = typeof privateKey === "string" ? pemToArrayBuffer(privateKey) : undefined;
    if (pkcs8 && isAppleId(teamId) && isAppleId(keyId) && isTopic(topic)) {
      const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
      const token = `${base64UrlEncodeJson({ alg: "ES256", kid: keyId })}.${base64UrlEncodeJson({ iss: teamId, iat })}`;
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(token));
      return { topic, authorization: `bearer ${token}.${base64UrlEncodeBytes(new Uint8Array(signature))}` };
    }
  } catch {
    // The message is left out: a parser quotes what it could not read.
  }
  console.error("app_push_key_invalid");
  return null;
};

/** Null where nothing may be sent: the group is off here, or there is no key that works. */
const readKey = async (env: Partial<WorkerBindings>, nowMs: number): Promise<SigningKey | null> => {
  const json = isAppApiEnabled(env, "push") ? env.APNS_KEY_JSON?.trim() : undefined;
  if (!json) return null;
  // Apple refuses tokens renewed within 20 minutes or older than an hour, so every isolate signs the same 40-minute step.
  // shortcut: they share the time, not the text, as no two signatures are alike; store one token for all if Apple refuses that (step 3 of specs/033-app-notices/plan.md).
  const iat = Math.floor(nowMs / (40 * MINUTE)) * 40 * 60;
  // One that does not work is not tried again until it is changed.
  if (cached?.json === json && (cached.iat === iat || !cached.key)) return cached.key;
  const key = await createKey(json, iat);
  cached = { json, iat, key };
  return key;
};

type Address = DeviceState & { id: string; push_token: string; push_environment: keyof typeof APP_PUSH_HOSTS; app_expires_at: string | null };

const readAddresses = async (db: D1Database, nowMs: number): Promise<Address[]> => {
  const { results } = await db.prepare(`
    SELECT d.id, d.public_key, d.paired_at, d.last_seen_at, d.stopped_at, ${PERSON_ALLOWED} AS person_allowed,
      d.push_token, d.push_environment, d.app_expires_at
    FROM app_devices d JOIN admin_users au ON au.id = d.admin_user_id
    WHERE d.push_token IS NOT NULL
  `).all<Address>();
  return results.filter((device) => isUsable(device, nowMs));
};

type RequestRow = Pick<BookingRow, "id" | "store_id" | "start_at" | "pending_expires_at" | "created_at"> & {
  updated_at: string; store_name: string; timezone: string; app_request_pushed_at: string | null; app_expiring_pushed_at: string | null;
};

const WAITING_REQUESTS = `
  SELECT r.id, r.store_id, r.start_at, r.pending_expires_at, strftime('%Y-%m-%dT%H:%M:%fZ', r.created_at) AS created_at,
    strftime('%Y-%m-%dT%H:%M:%fZ', r.updated_at) AS updated_at, r.app_request_pushed_at, r.app_expiring_pushed_at, s.name AS store_name, s.timezone
  FROM reservations r JOIN stores s ON s.id = r.store_id
  WHERE r.status = 'pending_approval'
  ORDER BY julianday(r.created_at)
`;

const TITLES = { request: "新しい申込み", expiring: "返事の期限が近づいています" };
type Notice = keyof typeof TITLES;

const whenText = (row: RequestRow) => new Intl.DateTimeFormat("ja-JP", {
  timeZone: row.timezone, month: "long", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
}).format(new Date(row.start_at));

/** Apple's one word for a refusal, or nothing where the body holds anything else. */
const readReason = async (response: Response, signal: AbortSignal): Promise<string> => {
  try {
    const { reason }: Record<string, unknown> = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024, signal)));
    return typeof reason === "string" && /^[A-Za-z]{1,64}$/.test(reason) ? reason : "";
  } catch {
    return "";
  }
};

/** Whether Apple took the notice. Never throws: the trouble of one device is not that of the others. */
const deliver = async (db: D1Database, device: Address, message: { headers: Record<string, string>; body: string }, nowMs: number): Promise<boolean> => {
  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const response = await defaultOutboundFetcher(`https://${APP_PUSH_HOSTS[device.push_environment]}/3/device/${device.push_token}`, {
      ...message, method: "POST", signal,
      // Following one would hand the token to another host, and "error" throws in Workers (admin-push.ts).
      redirect: "manual"
    });
    if (response.status === 200) {
      void cancelUnreadBody(response);
      return true;
    }
    const reason = await readReason(response, signal);
    console.warn("app_push_refused", { status: response.status, reason: errorText(reason) });
    // Not on DeviceTokenNotForTopic: a wrong topic in our own key gets it from every device, and correcting the key would not bring the addresses back.
    if (response.status === 410 || (response.status === 400 && reason === "BadDeviceToken")) {
      // The answer is about the address that was used; the app may have stored another one since.
      await db.prepare(`
        UPDATE app_devices SET push_token = NULL, push_environment = NULL, updated_at = ?
        WHERE id = ? AND push_token = ? AND push_environment = ?
      `).bind(new Date(nowMs).toISOString(), device.id, device.push_token, device.push_environment).run();
    }
  } catch (error) {
    // The address is part of the URL, which a message may quote.
    console.warn("app_push_failed", { kind: error instanceof Error ? error.name : "unknown" });
  }
  return false;
};

/** What waits for an answer, and a way to tell of it, or null without a key or a device. The key comes first: without one the database is left alone. */
const openRound = async (env: Partial<WorkerBindings>, db: D1Database, nowMs: number) => {
  const startedMs = Date.now();
  const key = await readKey(env, nowMs);
  if (!key) return null;
  const [{ results: waiting }, devices] = await Promise.all([db.prepare(WAITING_REQUESTS).all<RequestRow>(), readAddresses(db, nowMs)]);
  if (devices.length === 0) return null;

  const send = async (row: RequestRow, notice: Notice): Promise<void> => {
    const message = {
      headers: {
        authorization: key.authorization,
        "apns-topic": key.topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "apns-expiration": String(Math.floor(Math.min(nowMs + HOUR, Date.parse(answerBy(row))) / SECOND)),
        // One place on the screen per request, whichever notice it is and however often it is sent.
        "apns-collapse-id": `request:${row.id}`
      },
      body: JSON.stringify({
        aps: {
          alert: { title: TITLES[notice], body: `${row.store_name} ${whenText(row)}` }, sound: "default", badge: waiting.length,
          "thread-id": row.store_id, "interruption-level": "time-sensitive"
        },
        booking: row.id
      })
    };
    const taken = await mapConcurrent(devices, (device) => deliver(db, device, message, nowMs));
    if (!taken.includes(true)) return;
    // The end of the round, not its start: a monitor that mailed meanwhile must find a later time (GET /app-push-health).
    const takenAt = new Date(nowMs + Date.now() - startedMs).toISOString();
    // The one about the deadline tells of the request as well: a first notice that never got through must not follow it.
    // Nothing else of the row may change: the app and the admin pages send back the version they saw.
    await db.prepare(`
      UPDATE reservations SET app_request_pushed_at = COALESCE(app_request_pushed_at, ?1)${notice === "expiring" ? ", app_expiring_pushed_at = ?1" : ""} WHERE id = ?2
    `).bind(takenAt, row.id).run();
  };
  return { waiting, send };
};

/** Tells the operators' devices of a request that was just stored. Neither waited for nor able to fail the caller. */
export const notifyAppDevices = (c: Context<AppEnvironment>, reservationId: string): void => {
  const db = c.env.DB;
  if (!db) return;
  const tell = async () => {
    const nowMs = Date.now(), round = await openRound(c.env, db, nowMs);
    const row = round?.waiting.find(({ id }) => id === reservationId);
    if (round && row && !row.app_request_pushed_at) await round.send(row, "request");
  };
  const work = tell().catch((error: unknown) => safeCaptureException(error, { tags: { feature: "app_push", event: "request" } }));
  try {
    c.executionCtx.waitUntil(trackBackground(work));
  } catch {
    // No execution context: it runs on by itself, and it cannot reject.
  }
};

/** What to say of a request now. The deadline is the one the app shows: the visit, where that comes before the stored one. */
const dueNotice = (row: RequestRow, nowMs: number): Notice | null => {
  const askedMs = Date.parse(row.created_at), deadlineMs = Date.parse(answerBy(row)), lastHourMs = deadlineMs - HOUR;
  // Its first minute belongs to notifyAppDevices.
  if (nowMs - askedMs < MINUTE || deadlineMs <= nowMs) return null;
  // A mark from before the last hour is of an earlier deadline: the visit has been moved since, here or in Google Calendar.
  const warned = Date.parse(row.app_expiring_pushed_at ?? "") >= lastHourMs;
  if (!warned && nowMs >= lastHourMs && askedMs < lastHourMs) return "expiring";
  return row.app_request_pushed_at ? null : "request";
};

/** For the maintenance cron: the notices no device has taken yet, and those about a deadline within the hour. */
export const sendDueAppNotices = async (env: Partial<WorkerBindings>, db: D1Database, nowMs: number): Promise<void> => {
  const startedMs = Date.now(), tried = new Set<string>();
  // Not all at once: an invocation has six connections, and while Apple hangs the tick's other calls would run out of time waiting for one.
  for (let atMs = nowMs; tried.size < MAX_PER_ROUND && atMs - nowMs < ROUND_MS; atMs = nowMs + Date.now() - startedMs) {
    // Read again for each one: while the last one was sent, a request may have been answered or a device stopped.
    const round = await openRound(env, db, atMs);
    const [next] = (round?.waiting ?? []).flatMap((row) => {
      const notice = tried.has(row.id) ? null : dueNotice(row, atMs);
      return notice ? [{ row, notice, deadlineMs: Date.parse(answerBy(row)) }] : [];
    }).sort((a, b) => a.deadlineMs - b.deadlineMs);
    if (!round || !next) return;
    tried.add(next.row.id);
    await round.send(next.row, next.notice).catch((error: unknown) => safeCaptureException(error, { tags: { feature: "app_push", event: next.notice } }));
  }
};

/** For operations-health.ts. Whoever asks decides what is an alarm. */
export const readAppPushHealth = async (env: WorkerBindings, nowMs = Date.now()) => {
  if (!isAppApiEnabled(env, "push")) return { status: "off" };
  // Thrown, so that it is answered like a database that cannot be read: nothing goes out, and "off" would pass for that being meant.
  if (!await readKey(env, nowMs)) throw new Error("app_push_key_missing_or_invalid");
  const [devices, { results: waiting }, delivered] = await Promise.all([
    readAddresses(env.DB, nowMs),
    env.DB.prepare(WAITING_REQUESTS).all<RequestRow>(),
    // shortcut: this reads every request there is, which is little for one question every few minutes; index the two columns when the table is large.
    env.DB.prepare(`
      SELECT MAX(MAX(COALESCE(app_request_pushed_at, ''), COALESCE(app_expiring_pushed_at, ''))) AS at FROM reservations
    `).first<{ at: string | null }>()
  ]);
  // An app that no longer opens has had its warning, and must not hide the next one. A device without a date gives NaN, which compares false.
  const expiries = devices.map((device) => Date.parse(device.app_expires_at ?? "")).filter((at) => at > nowMs);
  const lateMs = nowMs - 15 * MINUTE;
  return {
    status: "ok",
    devices: devices.length,
    // The cron runs every ten minutes: what has been due for longer shows that it does not run, or that nobody takes its notices.
    // A visit moved to within the hour has its last hour behind it at once, but its notice is due only since the move.
    overdue: waiting.filter((row) => {
      const notice = dueNotice(row, lateMs) && dueNotice(row, nowMs);
      return notice === "request" || (notice === "expiring" && Date.parse(row.updated_at) <= lateMs);
    }).length,
    deliveredAt: delivered?.at || null,
    expiresAt: expiries.length > 0 ? new Date(Math.min(...expiries)).toISOString() : null
  };
};
