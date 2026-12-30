import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { processDueLineNotificationJobs } from "../src/line/notifications";
import { freeReminderPayload } from "../src/line/service-message";
import { dispatchReservationReminders } from "../src/notifications/reminder-dispatcher";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// The sender decides in batches that read changes() and the rows written. The other tests of it run on node:sqlite,
// which counts those itself. These send one notice of each kind on D1.
const NOW = Date.parse("2027-03-10T03:00:00.000Z"), at = new Date(NOW).toISOString();
const PUSH = "https://api.line.me/v2/bot/message/push";
const TOKEN = "https://api.line.me/oauth2/v3/token";
const SERVICE = "https://api.line.me/message/v3/notifier/send?target=service";
const staging = {
  ENVIRONMENT: "staging", RESERVATION_REMINDER_DISPATCH_ENABLED: "false",
  LINE_CHANNEL_ID: "1000000001", LINE_LIFF_ID: "1000000001-LiffTest",
  LINE_MINI_APP_JSON: JSON.stringify({ mini: { channelId: "2000000001", liffId: "2000000001-MiniTest" } }),
  LINE_MINI_APP_SECRETS_JSON: JSON.stringify({ mini: "mini-secret-value" })
};

let asked: { url: string; retryKey: string | null; body: string }[], clock: number;
let answer: () => Response;
const fetcher: typeof fetch = async (input, init) => {
  asked.push({ url: String(input), retryKey: new Headers(init?.headers).get("X-Line-Retry-Key"), body: String(init?.body) });
  if (String(input) === TOKEN) return Response.json({ access_token: "channel-token", expires_in: 900 });
  if (String(input) === SERVICE) return Response.json({ notificationToken: "key-2", remainingCount: 4 });
  return answer();
};
const send = (id: string, overrides: Record<string, string> = {}) => processDueLineNotificationJobs({
  db: env.DB, env: { ...env, ENVIRONMENT: "production", LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "push-token", ...overrides } as never,
  fetcher, now: () => clock, maxJobs: 1, jobIdsFilter: [id], _sleep: async () => {}
});
const book = (id: string, status = "confirmed") => env.DB.prepare(`
  INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, line_identity_id, source, status, start_at, end_at, duration_minutes, idempotency_key)
  VALUES (?1, 'kyoto', 'menu-60', 'hana', 'resource_kyoto_calendar', 'hana-line', 'phone_admin', ?2, '2027-03-12T05:00:00.000Z', '2027-03-12T06:00:00.000Z', 60, ?1)
`).bind(id, status).run();
const queue = (id: string, template: string) => env.DB.prepare(`
  INSERT INTO notification_jobs (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, available_at, created_at)
  VALUES (?1, ?1 || ':revision:1', ?2, 'customer', 'hana', ?1, 'queued', ?3, ?3)
`).bind(id, template, at).run();
const job = (id: string) => env.DB.prepare("SELECT status, attempts, last_error FROM notification_jobs WHERE id = ?").bind(id).first();
const logs = async (id: string) => (await env.DB.prepare("SELECT status, sent_count FROM notification_logs WHERE notification_job_id = ?").bind(id).all()).results;

beforeAll(async () => {
  for (const name of Object.keys(hotPathMigrations).sort()) {
    await env.DB.batch(migrationStatements(hotPathMigrations[name]).map((sql) => env.DB.prepare(sql)));
  }
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO stores (id, name, timezone) VALUES ('kyoto', 'Kyoto', 'Asia/Tokyo')"),
    env.DB.prepare("INSERT OR IGNORE INTO store_resources (id, store_id, name) VALUES ('resource_kyoto_calendar', 'kyoto', 'Kyoto')"),
    env.DB.prepare("INSERT INTO services (id, store_id, name, duration_minutes, active) VALUES ('menu-60', 'kyoto', 'Body', 60, 1)"),
    env.DB.prepare("INSERT INTO customers (id, display_name, phone_hash) VALUES ('hana', 'Hana', 'ph1')"),
    env.DB.prepare("INSERT INTO line_identities (id, customer_id, provider, channel_id, line_user_id) VALUES ('hana-line', 'hana', 'line', '1000000001', 'U00000000000000000000000000000001')")
  ]);
});
beforeEach(() => {
  clock = NOW; asked = [];
  answer = () => Response.json({ sentMessages: [{ id: "m1" }] });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("the LINE sender on D1", () => {
  it.each([
    ["reservation_confirmed", "confirmed"], ["reservation_time_changed", "confirmed"],
    ["reservation_rejected", "rejected"], ["reservation_cancelled_by_admin", "cancelled_by_admin"]
  ])("pushes one %s and marks it sent once", async (template, status) => {
    const id = `sent-${template}`;
    await book(id, status);
    await queue(id, template);
    expect(await send(id)).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(asked).toEqual([{ url: PUSH, retryKey: expect.any(String), body: expect.stringContaining("U00000000000000000000000000000001") }]);
    expect(await job(id)).toMatchObject({ status: "succeeded", last_error: null });
    expect(await logs(id)).toEqual([{ status: "succeeded", sent_count: 1 }]);

    await send(id);
    expect(asked).toHaveLength(1);
  });

  it("tries again with the same key after LINE failed", async () => {
    await book("again");
    await queue("again", "reservation_confirmed");
    answer = () => new Response(null, { status: 500 });
    await send("again");
    expect(await job("again")).toMatchObject({ status: "retryable" });
    clock += 3_600_000;
    answer = () => Response.json({ sentMessages: [{ id: "m1" }] });
    await send("again");
    expect(new Set(asked.map(({ retryKey }) => retryKey)).size).toBe(1);
    expect(await job("again")).toMatchObject({ status: "succeeded" });
  });

  it("stops at the monthly limit, and does not send for a booking that is gone", async () => {
    await book("limit");
    await queue("limit", "reservation_confirmed");
    answer = () => Response.json({ message: "You have reached your monthly limit." }, { status: 429 });
    await send("limit");
    expect(await job("limit")).toMatchObject({ status: "dead", last_error: "line-monthly-quota-exhausted" });

    await book("gone", "cancelled_by_admin");
    await queue("gone", "reservation_confirmed");
    asked = [];
    await send("gone");
    expect(asked).toEqual([]);
    expect(await job("gone")).toMatchObject({ status: "succeeded", last_error: "superseded_by_reservation_state" });
  });

  const bookMini = async (id: string) => {
    await book(id);
    await env.DB.prepare("UPDATE reservations SET source = 'web_line', line_service_token = 'mini:key-1', created_at = ? WHERE id = ?")
      .bind(at, id).run();
  };
  const key = (id: string) => env.DB.prepare("SELECT line_service_token FROM reservations WHERE id = ?").bind(id).first("line_service_token");
  const reminder = async (id: string) => {
    await bookMini(id);
    await env.DB.prepare(`
      UPDATE reservations SET start_at = '2027-03-14T05:00:00.000Z', end_at = '2027-03-14T06:00:00.000Z' WHERE id = ?
    `).bind(id).run();
    clock = Date.parse("2027-03-13T06:00:00.000Z");
    const result = await dispatchReservationReminders(env.DB, clock, { freePayload: freeReminderPayload(staging) });
    expect(result.enqueued).toBe(1);
    // D1 defaults these timestamps to its own clock.
    const { results } = await env.DB.prepare(`
      UPDATE notification_jobs SET available_at = ?1, created_at = ?1
      WHERE reservation_id = ?2 AND template_key = 'reservation_reminder' RETURNING id
    `).bind(new Date(clock).toISOString(), id).all<{ id: string }>();
    return results[0].id;
  };
  const expectFreeOnce = async (id: string, templateName: string) => {
    expect(await send(id, staging)).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(await send(id, staging)).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    expect(asked.map(({ url }) => url)).toEqual([TOKEN, SERVICE]);
    expect(JSON.parse(asked[1].body)).toMatchObject({ templateName, notificationToken: "key-1" });
    expect(await job(id)).toMatchObject({ status: "succeeded", last_error: null });
    expect(await logs(id)).toEqual([{ status: "succeeded", sent_count: 0 }]);
  };

  it("sends a free confirmation once and keeps the next key", async () => {
    await bookMini("free");
    await queue("free", "reservation_confirmed");
    await expectFreeOnce("free", "book_request_d_b_ja");
    expect(await key("free")).toBe("mini:key-2");
  });

  it("sends a dispatched free reminder once", async () => {
    const id = await reminder("remind");
    await expectFreeOnce(id, "remind_d_b_ja");
    expect((await dispatchReservationReminders(env.DB, clock, { freePayload: freeReminderPayload(staging) })).enqueued).toBe(0);
  });

  it("skips a free reminder when the booking was cancelled before sending", async () => {
    const id = await reminder("cancelled");
    await env.DB.prepare("UPDATE reservations SET status = 'cancelled_by_customer' WHERE id = 'cancelled'").run();
    await send(id, staging);
    expect(asked.filter(({ url }) => url !== TOKEN)).toEqual([]);
    expect(await job(id)).toMatchObject({ status: "succeeded", last_error: "superseded_by_reservation_state" });
    expect(await key("cancelled")).toBe("mini:key-1");
    expect(await logs(id)).toEqual([]);
  });
});
