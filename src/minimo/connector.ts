import { boundedBytes, isDurationMismatchError, MinimoClient, MinimoClientError } from "./client";
import type { ConnectorBinding, MinimoAccount } from "./config";
import type { MinimoSchedule } from "./schedule";
import { MINIMO_RESTRICTION_CODES } from "./state";
import { CalendarLabels, type CalendarTarget, type MinimoLabel } from "./calendar-label";

type Options = ConstructorParameters<typeof MinimoClient>[0];
export type MinimoProvider = Pick<MinimoClient, "getStaffIds" | "getBookableMenuDurations" | "getReservationPage"
  | "getReservation" | "getSchedule" | "postSchedule" | "sessionCookie"> & {
    calendarLabel?(target: CalendarTarget): Promise<MinimoLabel | null>;
  };
type Command = { op: "staff" } | { op: "menus"; staff: string } | { op: "page"; page: number }
  | { op: "calendarLabel"; target: CalendarTarget }
  | { op: "reservation"; id: string } | { op: "day"; date: string } | { op: "availability"; day: MinimoSchedule };
type Call = { salon: string; at: number; until: number; command: Command };
type Failure = { code: string; status: number; retryAfterMs: number | null };
type Answer<T> = { value: T } | { error: Failure };
const encoder = new TextEncoder();
const responseLimit = 4 * 1024 * 1024;
const invalid = (): never => { throw new MinimoClientError("invalid_response", 0); };
const lifetime = 30_000;

async function cryptKey(secret: string) {
  return crypto.subtle.importKey("raw", Uint8Array.from(atob(secret), c => c.codePointAt(0)!),
    "AES-GCM", false, ["encrypt", "decrypt"]);
}

function parameters(context: string, iv: Uint8Array<ArrayBuffer>) {
  return { name: "AES-GCM", iv, additionalData: encoder.encode("minimo:1:" + context) };
}

async function seal(secret: string, context: string, message: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const output = await crypto.subtle.encrypt(parameters(context, iv), await cryptKey(secret), encoder.encode(JSON.stringify(message)));
  const packet = new Uint8Array(iv.length + output.byteLength);
  packet.set(iv);
  packet.set(new Uint8Array(output), iv.length);
  return packet;
}

async function open<T>(secret: string, context: string, packet: Uint8Array<ArrayBuffer>): Promise<T> {
  if (packet.length <= 28 || packet.length > responseLimit) return invalid();
  try {
    const plain = await crypto.subtle.decrypt(parameters(context, packet.slice(0, 12)), await cryptKey(secret), packet.subarray(12));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
  } catch { return invalid(); }
}

// A reply from another request, including one for the same day, must fail authentication.
function replyContext(store: string, request: Uint8Array) {
  return "reply:" + store + ":" + request.subarray(0, 12).join(".");
}

async function exchange(binding: ConnectorBinding, request: Request, signal: AbortSignal) {
  let abort = () => {};
  const ended = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    const response = await Promise.race([binding.fetch(request), ended]);
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      if (response.status >= 500) throw new MinimoClientError("network_error", 0);
      return invalid();
    }
    return await boundedBytes(response, responseLimit, signal);
  } finally { signal.removeEventListener("abort", abort); }
}

const providerErrors = new Set(["forbidden", "auth_failed", "challenge", "invalid_response", "redirect", "invalid_session",
  "body_too_large", "account_mismatch", "account_unavailable", "rate_limited", "network_error", "server_error", "timeout", "aborted"]);

function decodeAnswer<T>(answer: Answer<T>): T {
  if ("value" in answer) return answer.value;
  const { code, status, retryAfterMs } = answer.error;
  if (code === "duration_mismatch") throw new Error("minimo_duration_mismatch");
  if (!providerErrors.has(code) || !Number.isInteger(status)
    || (retryAfterMs !== null && (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0))) return invalid();
  throw new MinimoClientError(code, status, retryAfterMs);
}

export function providerFor(options: Options, binding: ConnectorBinding | undefined, mode: "preview" | "apply"): MinimoProvider {
  const { account, signal, now = Date.now } = options;
  const key = account.connectorKey;
  if (key === undefined) return new MinimoClient(options);
  if (!binding) return invalid();
  const store = account.storeId;
  async function invoke<T>(command: Command, deadline?: number): Promise<T> {
    const at = now();
    // The scheduler splits remaining milliseconds between the stores still due.
    const until = Math.floor(Math.min(at + lifetime, deadline ?? Infinity));
    if (signal?.aborted || until <= at) throw new MinimoClientError("aborted", 0);
    const request = await seal(key!, "call:" + store, { salon: account.salonId, command, at, until });
    const timeout = AbortSignal.timeout(until - at);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const suffix = command.op === "calendarLabel" ? "/label" : "";
      const packet = await exchange(binding!, new Request("http://127.0.0.1:37843/minimo/v1" + suffix, {
        method: "POST", redirect: "manual", headers: { "x-minimo-store": store, "content-type": "application/octet-stream" },
        body: request, signal: requestSignal
      }), requestSignal);
      return decodeAnswer(await open<Answer<T>>(key!, replyContext(store, request), packet));
    } catch (error) {
      if (error instanceof MinimoClientError || isDurationMismatchError(error)) throw error;
      if (!requestSignal.aborted) throw new MinimoClientError("network_error", 0);
      const shareExpired = (deadline ?? Infinity) <= at + lifetime;
      throw new MinimoClientError(signal?.aborted || shareExpired ? "aborted" : "timeout", 0);
    }
  }
  return {
    sessionCookie: null,
    calendarLabel: mode === "apply" ? target => invoke({ op: "calendarLabel", target }, now() + 3000) : undefined,
    getStaffIds: end => invoke({ op: "staff" }, end),
    getBookableMenuDurations: (staff, end) => invoke({ op: "menus", staff }, end),
    getReservationPage: (page, end) => invoke({ op: "page", page }, end),
    getReservation: (id, end) => invoke({ op: "reservation", id }, end),
    getSchedule: (date, end) => invoke({ op: "day", date }, end),
    postSchedule: async (day, end) => {
      if (mode !== "apply") return invalid();
      await invoke({ op: "availability", day }, end);
    }
  };
}

type Device = Pick<Options, "account" | "now" | "pace" | "fetchImpl"> & {
  calendarTitles?: boolean;
  connectorKey: string; write: boolean;
  checkpoint(store: string, at: number): void;
  isHeld(): boolean;
  onFailure(store: string, error: Failure): void;
};

function checkWrite(account: MinimoAccount, proposed: MinimoSchedule, prior: MinimoSchedule) {
  if (proposed.date !== prior.date || proposed.entries.length !== prior.entries.length) return invalid();
  for (const entry of proposed.entries) {
    const original = prior.entries.find(e => e.staffId === entry.staffId);
    if (!original) return invalid();
    if (!account.staff.some(s => s.rimaUserId === entry.staffId)
      && JSON.stringify(entry.openSlots) !== JSON.stringify(original.openSlots)) return invalid();
  }
}

type Session = { client: MinimoClient; expires: number; lastCall: number; fresh?: MinimoSchedule };

async function execute(device: Device, session: Session, { command, until }: Call, labels?: CalendarLabels) {
  const { client, fresh } = session;
  session.fresh = undefined;
  switch (command.op) {
    case "staff": return client.getStaffIds(until);
    case "menus":
      if (!device.account.staff.some(s => s.rimaUserId === command.staff)) return invalid();
      return client.getBookableMenuDurations(command.staff, until);
    case "page": return client.getReservationPage(command.page, until);
    case "reservation": return client.getReservation(command.id, until);
    case "day":
      session.fresh = await client.getSchedule(command.date, until, labels);
      return session.fresh;
    case "availability":
      if (!device.write || !fresh) return invalid();
      checkWrite(device.account, command.day, fresh);
      await client.postSchedule(command.day, until);
      return null;
    default: return invalid();
  }
}

function makeDispatcher(device: Device, now: () => number) {
  let session: Session | undefined;
  const labels = device.write && device.calendarTitles
    ? new CalendarLabels(now, new Set(device.account.staff.map(s => s.rimaUserId))) : undefined;
  return async (call: Call) => {
    if (call.command.op === "calendarLabel") {
      const target = call.command.target;
      const mapped = device.account.staff.some(s => s.rimaUserId === target.staffId);
      return { value: mapped && labels ? labels.lookup(target) : null };
    }
    const time = now();
    // A new sweep must verify the account again even if the local login is still valid.
    if (!session || session.expires <= time || time - session.lastCall > lifetime) {
      const live = session && session.expires > time ? session : undefined;
      const client = new MinimoClient({ ...device, cookie: live?.client.sessionCookie ?? undefined });
      session = { client, expires: live?.expires ?? time + 6 * 60 * 60_000, lastCall: time };
    }
    session.lastCall = time;
    try { return { value: await execute(device, session, call, labels) }; }
    catch (error) {
      const cause = failure(error);
      if (MINIMO_RESTRICTION_CODES.has(cause.code)) {
        session = undefined;
        labels?.clear();
      } else if (!isDurationMismatchError(error)) session.lastCall = -Infinity;
      device.onFailure(device.account.storeId, cause);
      return { error: cause };
    }
  };
}

function failure(error: unknown): Failure {
  if (error instanceof MinimoClientError) {
    const { code, status, retryAfterMs } = error;
    return { code, status, retryAfterMs };
  }
  return { code: isDurationMismatchError(error) ? "duration_mismatch" : "invalid_response", status: 0, retryAfterMs: null };
}

function servicePath(request: Request, storeId: string) {
  const path = new URL(request.url).pathname;
  if (request.method !== "POST" || request.headers.get("x-minimo-store") !== storeId) return invalid();
  if (path !== "/minimo/v1" && path !== "/minimo/v1/label") return invalid();
  return path;
}

// The operator binds this handler to loopback. A caller cannot choose a URL, method, login identity or cookie.
export function createDevice(device: Device) {
  const { account, connectorKey, checkpoint, now = Date.now } = device;
  if (!account.password || atob(connectorKey).length !== 32) return invalid();
  const dispatch = makeDispatcher(device, now);
  let busy = false;
  return async (request: Request): Promise<Response> => {
    try {
      const labelOnly = servicePath(request, account.storeId) === "/minimo/v1/label";
      const packet = await boundedBytes(new Response(request.body, { headers: request.headers }), responseLimit,
        AbortSignal.any([request.signal, AbortSignal.timeout(lifetime)]));
      const call = await open<Call>(connectorKey, "call:" + account.storeId, packet);
      const time = now();
      if (labelOnly !== (call.command.op === "calendarLabel")) return invalid();
      if ((!labelOnly && busy) || call.salon !== account.salonId || !Number.isSafeInteger(call.at) || !Number.isSafeInteger(call.until)
        || call.at > time + 5000 || call.until <= time || call.until > call.at + lifetime) return invalid();
      // The previous reply may have been lost before the scheduler could record a provider hold.
      if (device.isHeld()) return new Response(null, { status: 503 });
      // Read-only title lookups must never consume an availability command's replay checkpoint or busy flag.
      checkpoint(labelOnly ? account.storeId + ":label" : account.storeId, call.at);
      if (!labelOnly) busy = true;
      try {
        const answer = await dispatch(call);
        return new Response(await seal(connectorKey, replyContext(account.storeId, packet), answer), {
          headers: { "content-type": "application/octet-stream", "cache-control": "no-store" }
        });
      } finally { if (!labelOnly) busy = false; }
    } catch { return new Response(null, { status: 403 }); }
  };
}
