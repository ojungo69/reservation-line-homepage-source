import { LIFF_ENTRANCE, readMiniAppChannel, type LineEntranceEnv, type MiniAppChannel } from "../auth/line-entrances";
import { cancelUnreadBody, defaultOutboundFetcher } from "../outbound-timeout";
import { LINE_SERVICE_UNDELIVERED, LINE_SERVICE_UNKNOWN } from "./quota";
import { isReservationReminderDispatchEnabled } from "../runtime-config";
import { SERVICE_MESSAGE_TEMPLATES } from "./service-message-templates";

const CHANNEL_TOKEN_ENDPOINT = "https://api.line.me/oauth2/v3/token";
const TAKE_KEY_ENDPOINT = "https://api.line.me/message/v3/notifier/token";
const SEND_ENDPOINT = "https://api.line.me/message/v3/notifier/send?target=service";
const TAKE_KEY_TIMEOUT_MS = 3_000;

/** The notices that go out for free in this environment. Empty: no key is taken. */
export const freeNotices = (environment: string | undefined): string[] =>
  Object.keys(SERVICE_MESSAGE_TEMPLATES[environment ?? ""] ?? {});

// Keep the template with the job so a change of route or template cannot repurpose a waiting reminder.
export const freeReminderPayload = (env: { ENVIRONMENT?: string; RESERVATION_REMINDER_DISPATCH_ENABLED?: string }): string | null => {
  const template = SERVICE_MESSAGE_TEMPLATES[env.ENVIRONMENT ?? ""]?.reservation_reminder;
  return template && !isReservationReminderDispatchEnabled(env) ? JSON.stringify({ route: "free", template }) : null;
};

/** The name of the template that sends this notice for free, or undefined when it is always pushed. */
export const serviceMessageTemplateFor = (
  environment: string | undefined,
  notice: { template_key: string; rejection_reason: string | null }
): string | undefined => {
  // LINE's template has no place for the reason, so a refusal that gives one is pushed (FR-009).
  if (notice.template_key === "reservation_rejected" && notice.rejection_reason?.trim()) return undefined;
  const templates: Partial<Record<string, string>> | undefined = SERVICE_MESSAGE_TEMPLATES[environment ?? ""];
  return templates?.[notice.template_key];
};

// The log line has the step and the status only: LINE's answers and the errors that quote them can hold a key.
const askLine = async (step: string, url: string, init: RequestInit, fetcher: typeof fetch) => {
  try {
    const response = await fetcher(url, { ...init, method: "POST", redirect: "manual" });
    if (response.ok) {
      const body = await response.json<Record<string, unknown> | null>().catch(() => null);
      if (!body) console.warn("line_service_message_failed", { step, status: "unreadable" });
      return { ok: true, status: response.status, body };
    }
    await cancelUnreadBody(response);
    console.warn("line_service_message_failed", { step, status: response.status });
    return { ok: false, status: response.status, body: null };
  } catch {
    console.warn("line_service_message_failed", { step, status: "no-answer" });
    return { ok: false, status: undefined, body: null };
  }
};

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** A stateless channel access token: it lives fifteen minutes and is fetched for each use. Empty when LINE gives none. */
export const fetchChannelAccessToken = async (channel: MiniAppChannel, fetcher: typeof fetch, signal?: AbortSignal): Promise<string> => {
  const { body } = await askLine("channel_token", CHANNEL_TOKEN_ENDPOINT, {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: channel.channelId, client_secret: channel.channelSecret }),
    signal
  }, fetcher);
  const token = text(body?.access_token);
  if (body && !token) console.warn("line_service_message_failed", { step: "channel_token", status: "no-token" });
  return token;
};

const notifierRequest = (accessToken: string, body: unknown): RequestInit => ({
  headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
  body: JSON.stringify(body)
});

const askForKey = async (channel: MiniAppChannel, liffAccessToken: string): Promise<string> => {
  const signal = AbortSignal.timeout(TAKE_KEY_TIMEOUT_MS);
  const accessToken = await fetchChannelAccessToken(channel, defaultOutboundFetcher, signal);
  if (!accessToken) return "";
  const { body } = await askLine("take_key", TAKE_KEY_ENDPOINT, { ...notifierRequest(accessToken, { liffAccessToken }), signal }, defaultOutboundFetcher);
  const key = text(body?.notificationToken);
  if (body && !key) console.warn("line_service_message_failed", { step: "take_key", status: "no-token" });
  return key;
};

/** What a new booking has in line_service_token: "" when it comes through the mini app, whether or not a key follows. */
export const initialServiceToken = (entrance: string | undefined): "" | null => (entrance && entrance !== LIFF_ENTRANCE ? "" : null);

/**
 * Takes the key for a new booking's free notices while the customer's page is open: LINE revokes the access token when it
 * closes. Asks LINE for three seconds at most, never throws, and changes nothing in the answer to the customer.
 */
export const takeServiceMessageKey = async (
  env: LineEntranceEnv & { ENVIRONMENT?: string },
  db: D1Database,
  booking: { reservationId: string; entrance: string | undefined; liffAccessToken: string }
): Promise<void> => {
  const { entrance } = booking;
  if (!entrance || entrance === LIFF_ENTRANCE || freeNotices(env.ENVIRONMENT).length === 0) return;
  const channel = readMiniAppChannel(env, entrance);
  const key = channel ? await askForKey(channel, booking.liffAccessToken) : "";
  if (!key) return;
  try {
    // Only while nobody has answered the booking: the first notice then finds the key at its first try or never.
    // version and updated_at stay.
    await db.prepare("UPDATE reservations SET line_service_token = ? WHERE id = ? AND status = 'pending_approval'")
      .bind(`${entrance}:${key}`, booking.reservationId).run();
  } catch {
    console.error("line_service_token_write_failed");
  }
};

/** Sends one free notice. `nextKey` is for the booking's next one, and empty when LINE gave none. */
export const sendServiceMessage = async (
  accessToken: string,
  message: { templateName: string; params: Record<string, string>; notificationToken: string },
  fetcher: typeof fetch
): Promise<{ ok: true; nextKey: string } | { ok: false; stopReason: string }> => {
  const { ok, status, body } = await askLine("send", SEND_ENDPOINT, notifierRequest(accessToken, message), fetcher);
  if (ok) return { ok, nextKey: body?.remainingCount === 0 ? "" : text(body?.notificationToken) };
  // Only these say that LINE did not take the message.
  return { ok, stopReason: status && [400, 401, 403, 429].includes(status) ? LINE_SERVICE_UNDELIVERED : LINE_SERVICE_UNKNOWN };
};
