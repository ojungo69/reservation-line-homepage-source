import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { retryAdminSyncJob } from "../src/admin/sync-recovery";
import { processDueLineNotificationJobs } from "../src/line/notifications";
import { freeReminderPayload } from "../src/line/service-message";
import { dispatchReservationReminders } from "../src/notifications/reminder-dispatcher";
import { insertAdminUser } from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const sentry = vi.hoisted(() => vi.fn());
vi.mock("../src/sentry-helpers", async (original) => ({
  ...await original<typeof import("../src/sentry-helpers")>(), safeCaptureException: sentry
}));

// Staging never pushes and production has no rows yet: staging's own rows are tried here in an environment that pushes.
vi.mock("../src/line/service-message-templates", async (original) => {
  const { SERVICE_MESSAGE_TEMPLATES } = await original<typeof import("../src/line/service-message-templates")>();
  return { SERVICE_MESSAGE_TEMPLATES: { ...SERVICE_MESSAGE_TEMPLATES, enabled: SERVICE_MESSAGE_TEMPLATES.staging } };
});

const NOW_MS = Date.parse("2027-03-10T03:00:00.000Z");
const START = "2027-03-12T05:00:00.000Z";
const env = {
  ENVIRONMENT: "enabled", LINE_MESSAGING_CHANNEL_ACCESS_TOKEN: "push-token",
  LINE_CHANNEL_ID: "1000000001", LINE_LIFF_ID: "1000000001-LiffTest",
  LINE_MINI_APP_JSON: JSON.stringify({ mini: { channelId: "2000000001", liffId: "2000000001-MiniTest" } }),
  LINE_MINI_APP_SECRETS_JSON: JSON.stringify({ mini: "mini-secret-value" })
};

const STEPS = {
  "https://api.line.me/oauth2/v3/token": "channel_token",
  "https://api.line.me/message/v3/notifier/send?target=service": "send",
  "https://api.line.me/v2/bot/message/push": "push"
} as const;
type Step = (typeof STEPS)[keyof typeof STEPS];
type Answer = () => Response | Promise<Response>;

const seed = (db: SqliteD1Database) => {
  db.sqlite.exec(`
    INSERT INTO customers (id, display_name, phone_hash) VALUES ('c1', '架空 花子', 'ph1');
    INSERT INTO line_identities (id, customer_id, provider, channel_id, line_user_id)
      VALUES ('i1', 'c1', 'line', '1000000001', 'U00000000000000000000000000000001');
  `);
};
const seedBooking = (db: SqliteD1Database, booking: { id?: string; status?: string; startAt?: string; key?: string | null; reason?: string | null } = {}) => {
  const { id = "r1", status = "confirmed", startAt = START, key = "mini:key-1", reason = null } = booking;
  db.sqlite.prepare(`
    INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, line_identity_id, source, status,
      start_at, end_at, duration_minutes, idempotency_key, created_at, line_service_token, rejection_reason)
    VALUES (?, 'kyoto', 'service_kyoto_default_60', 'c1', 'resource_kyoto_calendar', 'i1', 'web_line', ?, ?, ?, 60, ?, '2027-03-01 00:00:00', ?, ?)
  `).run(id, status, startAt, new Date(Date.parse(startAt) + 3_600_000).toISOString(), id, key, reason);
};
const seedJob = (db: SqliteD1Database, id: string, template = "reservation_confirmed", reservationId = "r1") => {
  const at = new Date(NOW_MS).toISOString();
  db.sqlite.prepare(`INSERT INTO notification_jobs
    (id, dedupe_key, template_key, recipient_type, recipient_id, reservation_id, status, available_at, created_at)
    VALUES (?, ?, ?, 'customer', 'c1', ?, 'queued', ?, ?)`).run(id, `${id}:revision:1`, template, reservationId, at, at);
};
const useUpTheMonth = (db: SqliteD1Database, used = 200) =>
  db.sqlite.prepare("INSERT INTO line_quota_snapshots (year_month, total_usage, quota_value, fetched_at) VALUES ('2027-03', ?, 200, ?)")
    .run(used, new Date(NOW_MS).toISOString());

const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const LINE_MONTHLY_429 = () => Response.json({ message: "You have reached your monthly limit." }, { status: 429 });
const noAnswer = () => Promise.reject(new Error("no answer"));
const status = (code: number) => () => new Response(null, { status: code });
// Longer than the claim and the partition lease of a job.
const LOCK_MS = 5 * 60 * 1000 + 1000;

describe("LINE's free service message", () => {
  let db: SqliteD1Database;
  let clock: number;
  let answers: Record<Step, Answer>;
  let asked: { step: Step; headers: Headers; body: string; redirect?: RequestRedirect }[];

  const fetcher: typeof fetch = async (input, init) => {
    const step = STEPS[String(input) as keyof typeof STEPS];
    asked.push({ step, headers: new Headers(init?.headers), body: String(init?.body), redirect: init?.redirect });
    return answers[step]();
  };
  const run = (jobId: string, overrides: Record<string, unknown> = {}) => processDueLineNotificationJobs({
    db: db as unknown as D1Database, env: { ...env, ...overrides }, fetcher, now: () => clock, maxJobs: 1, jobIdsFilter: [jobId], _sleep: async () => {}
  });
  const retryAsAdmin = () => {
    insertAdminUser(db, { id: "admin-1", email: "admin@example.com", accessSubject: "subject-1", role: "system_admin" });
    return retryAdminSyncJob({
      db: db as unknown as D1Database,
      admin: { id: "admin-1", email: "admin@example.com", role: "system_admin", staff_member_id: null, store_id: null },
      request: { idempotencyKey: "retry-1", source: "notification_jobs", jobId: "j1" },
      now: () => clock
    });
  };
  const steps = () => asked.map(({ step }) => step);
  const readJob = (id: string) => db.sqlite.prepare("SELECT status, attempts, last_error, email_inflight_at, updated_at FROM notification_jobs WHERE id = ?").get(id);
  const readKey = (id = "r1") => db.sqlite.prepare("SELECT line_service_token AS key FROM reservations WHERE id = ?").get(id)?.key;

  const readMark = () => readJob("j1")?.email_inflight_at;
  const count = (step: Step) => steps().filter((one) => one === step).length;
  const quotaSlots = () => db.sqlite.prepare("SELECT status FROM idempotency_keys WHERE scope = 'line_notification'").all();
  /** The first request of this step stays open until `release`. */
  const hold = (step: Step) => {
    const reached = gate();
    const released = gate();
    const answer = answers[step];
    answers[step] = async () => {
      answers[step] = answer;
      reached.resolve();
      await released.promise;
      return answer();
    };
    return { reached: reached.promise, release: released.resolve };
  };
  const meanwhile = (step: Step, change: () => void) => {
    const answer = answers[step];
    answers[step] = () => { change(); return answer(); };
  };

  beforeEach(() => {
    sentry.mockClear();
    db = createMigratedSqliteD1();
    seed(db);
    clock = NOW_MS;
    asked = [];
    answers = {
      channel_token: () => Response.json({ access_token: "channel-token", expires_in: 900 }),
      send: () => Response.json({ notificationToken: "key-2", remainingCount: 4 }),
      push: () => Response.json({ sentMessages: [{ id: "m1" }] })
    };
  });
  afterEach(() => { vi.restoreAllMocks(); db.sqlite.close(); });

  it("sends a confirmation for free, counts no push and keeps the next key", async () => {
    seedBooking(db);
    seedJob(db, "j1");
    expect(await run("j1")).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(steps()).toEqual(["channel_token", "send"]);
    expect(asked.map(({ redirect }) => redirect)).toEqual(["manual", "manual"]);
    expect(JSON.parse(asked[1].body)).toEqual({
      templateName: "book_request_d_b_ja", notificationToken: "key-1",
      params: { date: "2027/03/12 14:00", shop_name: expect.any(String), btn1_url: "https://miniapp.line.me/2000000001-MiniTest/customer/reservations" }
    });
    expect(readJob("j1")).toMatchObject({ status: "succeeded", last_error: null });
    expect(readKey()).toBe("mini:key-2");
    expect(db.sqlite.prepare("SELECT status, sent_count FROM notification_logs").all()).toEqual([{ status: "succeeded", sent_count: 0 }]);
  });

  it("waits and tries again when neither route is open", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    useUpTheMonth(db, 199);
    seedBooking(db);
    seedJob(db, "j1");
    answers.channel_token = () => new Response(null, { status: 500 });
    answers.push = () => Response.json({ message: "You have reached your monthly limit." }, { status: 429 });
    await run("j1");
    expect(readJob("j1")).toMatchObject({ status: "retryable", last_error: "line-service-not-ready", email_inflight_at: null });
    expect(readKey()).toBe("mini:key-1");
    expect(quotaSlots()).toEqual([]);

    clock += LOCK_MS;
    asked = [];
    answers.channel_token = () => Response.json({ access_token: "channel-token" });
    await run("j1");
    expect(steps()).toEqual(["channel_token", "send"]);
    expect(readJob("j1")).toMatchObject({ status: "succeeded", last_error: null });
  });

  it.each([
    ["reservation_confirmed", "confirmed", "book_request_d_b_ja"],
    ["reservation_rejected", "rejected", "book_failed_d_b_ja"],
    ["reservation_time_changed", "confirmed", "changereservation_d_ja"],
    ["reservation_cancelled_by_admin", "cancelled_by_admin", "auto_cancel_d_ja"]
  ])("names the template of each notice: %s", async (template, reservationStatus, templateName) => {
    seedBooking(db, { status: reservationStatus });
    seedJob(db, "j1", template);
    await run("j1");
    expect(steps()).toEqual(["channel_token", "send"]);
    expect(JSON.parse(asked[1].body).templateName).toBe(templateName);
  });

  it.each([
    ["no send left, with a next key", () => Response.json({ notificationToken: "key-2", remainingCount: 0 })],
    ["no send left, without a key", () => Response.json({ remainingCount: 0 })],
    ["an answer that is no JSON", () => new Response("not json")]
  ])("never goes back to NULL when no key is left: %s", async (_name, answer) => {
    seedBooking(db);
    seedJob(db, "j1");
    answers.send = answer;
    await run("j1");
    expect(readKey()).toBe("");
    expect(readJob("j1")).toMatchObject({ status: "succeeded" });
    expect(count("push")).toBe(0);
  });

  it("cuts a long shop name at 36 characters, leaves the link whole and names no customer", async () => {
    db.sqlite.prepare("UPDATE stores SET name = ? WHERE id = 'kyoto'").run("店".repeat(50));
    seedBooking(db);
    seedJob(db, "j1");
    await run("j1");
    const { params } = JSON.parse(asked[1].body);
    expect(params.shop_name).toBe(`${"店".repeat(35)}…`);
    expect(params.btn1_url).toBe("https://miniapp.line.me/2000000001-MiniTest/customer/reservations");
    expect(asked[1].body).not.toContain("花子");
  });

  it.each([
    ["a refusal with a reason", "reservation_rejected", { status: "rejected", reason: "満席のため" }],
    ["a booking without the column", "reservation_confirmed", { key: null }]
  ])("pushes what has no template: %s", async (_name, template, booking) => {
    seedBooking(db, booking);
    seedJob(db, "j1", template);
    await run("j1");
    expect(steps()).toEqual(["push"]);
    expect(readKey()).toBe("key" in booking ? null : "mini:key-1");
    expect(readMark() === null).toBe("key" in booking);
  });

  describe("the free reminder", () => {
    const hour = 3_600_000;
    const at = (hours: number) => new Date(clock + hours * hour).toISOString();
    const push = { RESERVATION_REMINDER_DISPATCH_ENABLED: "true" };
    const enqueue = async (id: string) => {
      const result = await dispatchReservationReminders(db as unknown as D1Database, clock, { freePayload: freeReminderPayload(env) });
      if (result.enqueued) {
        db.sqlite.prepare("UPDATE notification_jobs SET id = ?, available_at = ?, created_at = ? WHERE rowid = last_insert_rowid()")
          .run(id, at(0), at(0));
      }
      return result.enqueued;
    };
    const reminder = async () => {
      seedBooking(db, { startAt: at(23) });
      expect(await enqueue("j1")).toBe(1);
    };
    const move = () => db.sqlite.prepare("UPDATE reservations SET start_at = ?, end_at = ?, version = version + 1").run(at(71), at(72));

    it("follows a move during preparation and sends once for the new time, even at the push limit", async () => {
      useUpTheMonth(db);
      await reminder();
      const held = hold("channel_token");
      const first = run("j1");
      await held.reached;
      move();
      held.release();
      await first;
      expect(readKey()).toBe("mini:key-1");
      expect(readJob("j1")?.last_error).toBe("superseded_by_reservation_state");
      clock += 48 * hour;
      expect(await enqueue("j2")).toBe(1);
      await run("j2", { ENVIRONMENT: "staging" });
      expect(steps()).toEqual(["channel_token", "channel_token", "send"]);
      expect(JSON.parse(asked[2].body)).toMatchObject({
        templateName: "remind_d_b_ja", notificationToken: "key-1", params: { daytime: "1日", date: "2027/03/13 11:00" }
      });
      expect(db.sqlite.prepare("SELECT sent_count FROM notification_logs").all()).toEqual([{ sent_count: 0 }]);
    });

    it("keeps the attempt with the booking through another key rotation and a later move", async () => {
      await reminder();
      await run("j1");
      move();
      seedJob(db, "change", "reservation_time_changed");
      db.sqlite.exec("UPDATE notification_jobs SET dedupe_key = 'change:revision:2' WHERE id = 'change'");
      await run("change");
      expect(JSON.parse(asked[3].body)).toMatchObject({ templateName: "changereservation_d_ja", notificationToken: "key-2" });
      clock += 48 * hour;
      expect(await enqueue("j2")).toBe(0);
      expect(steps()).toEqual(["channel_token", "send", "channel_token", "send"]);
    });

    it.each([
      ["cancelled", "UPDATE reservations SET status = 'cancelled_by_customer'"],
      ["unlinked", "UPDATE reservations SET line_identity_id = NULL"],
      ["booked too late", "UPDATE reservations SET created_at = start_at"],
      ["already tried", "UPDATE reservations SET line_service_token = 'reminded:mini:key-2'"],
      ["moved within the window", "UPDATE reservations SET start_at = '2027-03-11T01:30:00.000Z', version = version + 1"]
    ])("rechecks the booking during preparation: %s", async (_name, sql) => {
      await reminder();
      meanwhile("channel_token", () => db.sqlite.exec(sql));
      await run("j1");
      expect(steps()).toEqual(["channel_token"]);
      expect(readJob("j1")).toMatchObject({ status: "succeeded", last_error: "superseded_by_reservation_state", email_inflight_at: null });
    });

    it.each(["before", "during"])("ends without a send when the key is gone %s preparation", async (when) => {
      await reminder();
      const removeKey = () => db.sqlite.exec("UPDATE reservations SET line_service_token = ''");
      if (when === "before") removeKey();
      else meanwhile("channel_token", removeKey);
      await run("j1");
      await run("j1");
      expect(steps()).toEqual(when === "before" ? [] : ["channel_token"]);
      expect(readJob("j1")).toMatchObject({ status: "succeeded", attempts: 1, last_error: "line-service-undelivered", email_inflight_at: null });
    });

    it.each([
      ["succeeded", null, "customer", 0],
      ["succeeded", null, "owner", 1],
      ["succeeded", "superseded_by_reservation_state", "customer", 1],
      ["succeeded", "line-service-unknown", "customer", 0],
      ["dead", "line-http-400", "customer", 1],
      ["dead", "line-service-undelivered", "customer", 1],
      ["queued", null, "customer", 0],
      ["processing", null, "customer", 0],
      ["retryable", "line-http-429", "customer", 0]
    ])("checks a notice added during preparation: %s %s for %s", async (state, error, recipient, sends) => {
      await reminder();
      meanwhile("channel_token", () => {
        seedJob(db, "other");
        db.sqlite.prepare("UPDATE notification_jobs SET status = ?, last_error = ?, recipient_type = ?, updated_at = ? WHERE id = 'other'")
          .run(state, error, recipient, new Date(clock + 5).toISOString());
      });
      await run("j1");
      expect(count("send")).toBe(sends);
      expect(count("push")).toBe(0);
      expect(readJob("j1")?.last_error).toBe(sends ? null : "superseded_by_reservation_state");
      if (!sends) expect(readKey()).toBe("mini:key-1");
    });

    it("sends both reminders for the same customer in one sweep", async () => {
      await reminder();
      db.sqlite.exec("UPDATE store_settings SET max_active_reservations_per_customer = 2 WHERE store_id = 'kyoto'");
      seedBooking(db, { id: "r2", startAt: at(22), key: "mini:other-key" });
      expect(await enqueue("j2")).toBe(1);
      await processDueLineNotificationJobs({ db: db as unknown as D1Database, env, fetcher, now: () => clock });
      expect(asked.filter(({ step }) => step === "send").map(({ body }) => JSON.parse(body).notificationToken).sort())
        .toEqual(["key-1", "other-key"]);
      expect(count("push")).toBe(0);
      expect([readJob("j1")?.last_error, readJob("j2")?.last_error]).toEqual([null, null]);
    });

    it("keeps a staging reply's unknown result without suppressing a different booking", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      seedBooking(db, { id: "other", status: "cancelled_by_admin" });
      seedJob(db, "cancel", "reservation_cancelled_by_admin", "other");
      answers.send = noAnswer;
      await run("cancel", { ENVIRONMENT: "staging" });
      expect(readJob("cancel")?.last_error).toBe("line-service-unknown");
      await reminder();
      answers.send = () => Response.json({ remainingCount: 0 });
      await run("j1");
      expect(count("send")).toBe(2);
      expect(readJob("j1")?.last_error).toBeNull();
    });

    it.each([hour + 1, 24 * hour])("supersedes a late job without spending the key after %i ms", async (delay) => {
      await reminder();
      meanwhile("channel_token", () => { clock += delay; });
      await run("j1");
      expect(steps()).toEqual(["channel_token"]);
      expect(readJob("j1")).toMatchObject({ last_error: "superseded_by_reservation_state", updated_at: at(0) });
      expect(readKey()).toBe("mini:key-1");
    });

    it.each([
      [null, "line-service-undelivered"],
      ["free:2027-03-10T02:50:00.000Z", "line-service-unknown"]
    ])("sweeps an unfinished reminder without offering a retry: %s", async (mark, error) => {
      await reminder();
      db.sqlite.prepare("UPDATE notification_jobs SET status = 'processing', attempts = 5, locked_until = ?, email_inflight_at = ?")
        .run(at(-1), mark);
      await run("j1");
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: error });
      expect(steps()).toEqual([]);
      expect((await retryAsAdmin()).ok).toBe(false);
    });

    it.each([
      ["preparation", "channel_token", status(500), "line-service-undelivered"],
      ["refusal", "send", status(403), "line-service-undelivered"],
      ["unknown", "send", noAnswer, "line-service-unknown"]
    ] as const)("ends after one attempt without a push or manual retry: %s", async (_name, step, answer, reason) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await reminder();
      answers[step] = answer;
      await run("j1");
      clock += LOCK_MS;
      await run("j1");
      expect(steps()).toEqual(step === "send" ? ["channel_token", "send"] : ["channel_token"]);
      expect(readJob("j1")).toMatchObject({ status: "succeeded", attempts: 1, last_error: reason });
      expect((await retryAsAdmin()).ok).toBe(false);
      if (step === "channel_token") expect(readKey()).toBe("mini:key-1");
      else {
        move();
        clock += 48 * hour;
        expect(await enqueue("j2")).toBe(0);
      }
    });

    it("settles a started send as unknown before checking a move or switch on reclaim", async () => {
      await reminder();
      const held = hold("send");
      const first = run("j1");
      await held.reached;
      clock += LOCK_MS;
      expect(await retryAsAdmin()).toEqual({ ok: false, reason: "invalid_transition" });
      move();
      await run("j1", push);
      held.release();
      await first;
      expect(steps()).toEqual(["channel_token", "send"]);
      expect(readJob("j1")).toMatchObject({ status: "succeeded", last_error: "line-service-unknown" });
    });

    it.each([push, { ENVIRONMENT: "production" }, null])("never repurposes a job after a route or template change: %o", async (settings) => {
      await reminder();
      if (!settings) db.sqlite.exec("UPDATE notification_jobs SET payload_json = json_set(payload_json, '$.template', 'old')");
      await run("j1", settings ?? {});
      await run("j1");
      expect(await enqueue("j2")).toBe(0);
      expect(steps()).toEqual([]);
      expect(readJob("j1")?.last_error).toBe("superseded_by_reservation_state");
      expect(readKey()).toBe("mini:key-1");
    });

    it.each([undefined, "false", "0"])("ends a push job with push set to %s", async (setting) => {
      seedBooking(db, { startAt: at(23) });
      seedJob(db, "j1", "reservation_reminder");
      await run("j1", { ENVIRONMENT: "production", RESERVATION_REMINDER_DISPATCH_ENABLED: setting });
      await run("j1", push);
      expect(steps()).toEqual([]);
      expect(readJob("j1")?.status).toBe("succeeded");
    });

    it.each([null, "", "mini:key-1"])("keeps the usual push and retry at the store's time with key %s", async (key) => {
      seedBooking(db, { key, startAt: at(0.5) });
      seedJob(db, "j1", "reservation_reminder");
      answers.push = noAnswer;
      await run("j1", push);
      clock += LOCK_MS;
      answers.push = () => Response.json({ sentMessages: [{ id: "m1" }] });
      await run("j1", push);
      expect(steps()).toEqual(["push", "push"]);
      expect(readKey()).toBe(key);
      expect(readJob("j1")).toMatchObject({ status: "succeeded", last_error: null });
    });
  });

  it("stays with the push when its template comes back between two tries", async () => {
    seedBooking(db);
    seedJob(db, "j1");
    answers.push = noAnswer;
    await run("j1", { ENVIRONMENT: "unnamed" });
    expect(readJob("j1")).toMatchObject({ status: "retryable" });

    clock += LOCK_MS;
    answers.push = () => Response.json({ sentMessages: [{ id: "m1" }] });
    await run("j1");
    expect(steps()).toEqual(["push", "push"]);
    expect(readJob("j1")).toMatchObject({ status: "succeeded" });
    expect(readKey()).toBe("mini:key-1");
  });

  it("keeps the quota reason after a failed push when the template table is empty", async () => {
    seedBooking(db, { key: "" });
    seedJob(db, "j1");
    answers.push = status(500);
    await run("j1", { ENVIRONMENT: "production" });
    expect(readJob("j1")).toMatchObject({ status: "retryable" });
    expect(readMark()).toBe(new Date(clock).toISOString());

    clock += LOCK_MS;
    useUpTheMonth(db);
    await run("j1", { ENVIRONMENT: "production" });
    expect(steps()).toEqual(["push"]);
    expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-monthly-quota-exhausted" });
  });

  it("says unknown, not the month's limit, when a free notice may have gone out and the table was emptied since", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seedBooking(db);
    seedJob(db, "j1");
    answers.send = noAnswer;
    answers.push = status(500);
    await run("j1");
    expect(readJob("j1")).toMatchObject({ status: "retryable" });

    clock += LOCK_MS;
    useUpTheMonth(db);
    await run("j1", { ENVIRONMENT: "production" });
    expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-service-unknown" });
  });

  it("names five templates for staging and none for production", async () => {
    const { SERVICE_MESSAGE_TEMPLATES } = await vi.importActual<typeof import("../src/line/service-message-templates")>(
      "../src/line/service-message-templates");
    expect(SERVICE_MESSAGE_TEMPLATES.production).toEqual({});
    expect(Object.values(SERVICE_MESSAGE_TEMPLATES.staging ?? {})).toEqual(
      ["book_request_d_b_ja", "book_failed_d_b_ja", "changereservation_d_ja", "auto_cancel_d_ja", "remind_d_b_ja"]);
  });

  it.each([
    ["400", status(400)], ["401", status(401)], ["403", status(403)], ["429", status(429)],
    ["500", status(500)], ["no answer", noAnswer]
  ])("pushes once LINE refuses, or when it is not known whether LINE sent it: %s", async (_name, answer) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seedBooking(db);
    seedJob(db, "j1");
    answers.send = answer;
    meanwhile("send", () => { clock += 15_000; });
    await run("j1");
    expect(steps()).toEqual(["channel_token", "send", "push"]);
    expect(readKey()).toBe("");
    expect(readMark()).toBe(`free:${new Date(NOW_MS).toISOString()}`);
    expect(readJob("j1")).toMatchObject({ status: "succeeded" });
  });

  it.each([
    ["the channel token is refused", { token: status(400), said: 400 }],
    ["the channel token is redirected", { token: status(307), said: 307 }],
    ["the channel token is missing", { token: () => Response.json({}), said: "no-token" }],
    ["the channel token's answer is no JSON", { token: () => new Response("not json"), said: "unreadable" }],
    ["the secret is missing", { env: { LINE_MINI_APP_SECRETS_JSON: "" } }],
    ["the secret is malformed", { env: { LINE_MINI_APP_SECRETS_JSON: "{" } }],
    ["the secret is a number", { env: { LINE_MINI_APP_SECRETS_JSON: '{"mini":1}' } }],
    ["the entrance is gone", { env: { LINE_MINI_APP_JSON: "" } }]
  ])("pushes and keeps the key when the send could not be prepared: %s", async (_name, broken: { token?: Answer; said?: number | string; env?: Record<string, string> }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    seedBooking(db);
    seedJob(db, "j1");
    if (broken.token) answers.channel_token = broken.token;
    await run("j1", broken.env);
    if (broken.token) expect(warn.mock.calls).toEqual([["line_service_message_failed", { step: "channel_token", status: broken.said }]]);
    expect(steps()).toEqual(broken.token ? ["channel_token", "push"] : ["push"]);
    expect(readKey()).toBe("mini:key-1");
    expect(readMark()).not.toBeNull();
    expect(error.mock.calls.filter(([line]) => String(line).includes("line_mini_app_secret_invalid")))
      .toHaveLength(broken.token ? 0 : 1);
  });

  it("does not mark a job that no send follows", async () => {
    seedBooking(db, { key: "" });
    seedJob(db, "j1");
    await run("j1", { ENVIRONMENT: "staging" });
    expect(steps()).toEqual([]);
    expect(readJob("j1")).toMatchObject({ last_error: "suppressed_non_production_line_channel", email_inflight_at: null });
  });

  it("pushes when the booking has no usable key", async () => {
    seedBooking(db, { key: "" });
    seedJob(db, "j1");
    await run("j1");
    expect(steps()).toEqual(["push"]);
    expect(readMark()).not.toBeNull();
  });

  it.each(["the next claim", "an admin's retry"])("never returns to the free route after the push: %s", async (again) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    seedBooking(db);
    seedJob(db, "j1");
    answers.channel_token = status(400);
    answers.push = status(500);
    await run("j1");
    expect(readJob("j1")).toMatchObject({ status: "retryable" });
    expect(readMark()).not.toBeNull();

    clock += LOCK_MS;
    if (again === "an admin's retry") {
      db.sqlite.exec("UPDATE notification_jobs SET status = 'dead', attempts = 5");
      expect(await retryAsAdmin()).toMatchObject({ ok: true });
    }
    asked = [];
    answers.channel_token = () => Response.json({ access_token: "channel-token" });
    answers.push = () => Response.json({ sentMessages: [{ id: "m1" }] });
    await run("j1");
    expect(steps()).toEqual(["push"]);
    expect(readKey()).toBe("mini:key-1");
  });

  it("does not spend the key of a notice that is no longer wanted", async () => {
    seedBooking(db);
    seedJob(db, "j1");
    meanwhile("channel_token", () => db.sqlite.exec("UPDATE reservations SET status = 'cancelled_by_customer'"));
    await run("j1");
    expect(steps()).toEqual(["channel_token"]);
    expect(readJob("j1")).toMatchObject({ status: "succeeded", last_error: "superseded_by_reservation_state" });
    expect(readKey()).toBe("mini:key-1");
    expect(readMark()).toBeNull();
  });

  it("sends nothing to a customer who was unlinked on the way", async () => {
    seedBooking(db);
    seedJob(db, "j1");
    meanwhile("channel_token", () => db.sqlite.exec("UPDATE reservations SET line_identity_id = NULL"));
    await run("j1");
    expect(steps()).toEqual(["channel_token"]);
    expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-recipient-missing" });
  });

  it.each([
    ["writes the result once more when the first write fails", 1],
    ["pushes later when the result cannot be written at all", 2]
  ])("%s", async (_name, failures) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    seedBooking(db);
    seedJob(db, "j1");
    meanwhile("send", () => {
      const batch = vi.spyOn(db, "batch");
      for (let i = 0; i < failures; i += 1) batch.mockRejectedValueOnce(new Error("d1 is away"));
    });
    await run("j1");
    expect(count("push")).toBe(0);
    if (failures === 1) {
      expect(readJob("j1")).toMatchObject({ status: "succeeded" });
      expect(readKey()).toBe("mini:key-2");
      return;
    }
    expect(readJob("j1")).toMatchObject({ status: "processing" });
    clock += LOCK_MS;
    asked = [];
    await run("j1");
    expect(steps()).toEqual(["push"]);
  });

  it.each([
    ["sends for free and never pushes", 200, "succeeded", null],
    ["sends for free and never pushes", 403, "succeeded", "suppressed_non_production_line_channel"]
  ])("in staging %s (%i)", async (_name, code, jobStatus, lastError) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    seedBooking(db);
    seedJob(db, "j1");
    if (code !== 200) answers.send = status(code);
    meanwhile("send", () => { clock += 15_000; });
    await run("j1", { ENVIRONMENT: "staging" });
    expect(steps()).toEqual(["channel_token", "send"]);
    expect(readJob("j1")).toMatchObject({ status: jobStatus, last_error: lastError, updated_at: new Date(clock).toISOString() });
  });

  describe("with the month's pushes used up", () => {
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      seedBooking(db);
      seedJob(db, "j1");
    });

    it("still sends for free, without a rate token", async () => {
      useUpTheMonth(db);
      const acquire = vi.fn(async () => ({ ok: false, retryAfterMs: 1 }));
      await run("j1", { LINE_RATE_LIMITER: { idFromName: () => "quota", get: () => ({ acquire }) } });
      expect(steps()).toEqual(["channel_token", "send"]);
      expect(readJob("j1")).toMatchObject({ status: "succeeded" });
      expect(acquire).not.toHaveBeenCalled();
    });

    it.each([env.ENVIRONMENT, "staging"])("waits and tries again when the send could not be prepared (%s)", async (environment) => {
      useUpTheMonth(db);
      answers.channel_token = status(500);
      await run("j1", { ENVIRONMENT: environment });
      expect(readJob("j1")).toMatchObject({ status: "retryable", last_error: "line-service-not-ready", email_inflight_at: null });
      expect(readKey()).toBe("mini:key-1");
      clock += LOCK_MS;
      answers.channel_token = () => Response.json({ access_token: "channel-token" });
      await run("j1", { ENVIRONMENT: environment });
      expect(steps()).toEqual(["channel_token", "channel_token", "send"]);
      expect(readJob("j1")).toMatchObject({ status: "succeeded", attempts: 2, last_error: null });
    });

    it("gives up after five tries with the key untouched", async () => {
      useUpTheMonth(db);
      answers.channel_token = status(500);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await run("j1");
        clock += LOCK_MS;
      }
      expect(readJob("j1")).toMatchObject({ status: "dead", attempts: 5, last_error: "line-service-not-ready" });
      expect(count("push")).toBe(0);
      expect(readKey()).toBe("mini:key-1");
    });

    it.each([
      ["400", "mini:key-1", status(400), "line-service-undelivered"],
      ["401", "mini:key-1", status(401), "line-service-undelivered"],
      ["403", "mini:key-1", status(403), "line-service-undelivered"],
      ["429", "mini:key-1", status(429), "line-service-undelivered"],
      ["no key", "", status(403), "line-service-undelivered"],
      ["500", "mini:key-1", status(500), "line-service-unknown"],
      ["no answer", "mini:key-1", noAnswer, "line-service-unknown"]
    ])("ends without a push: %s", async (_name, key, answer, reason) => {
      useUpTheMonth(db);
      db.sqlite.prepare("UPDATE reservations SET line_service_token = ?").run(key);
      answers.send = answer;
      meanwhile("send", () => { clock += 15_000; });
      await run("j1");
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: reason, updated_at: new Date(clock).toISOString() });
      expect(count("push")).toBe(0);
      expect(sentry).not.toHaveBeenCalled();
    });

    it("ends the same when LINE is the first to say so", async () => {
      useUpTheMonth(db, 199);
      answers.send = status(403);
      answers.push = LINE_MONTHLY_429;
      await run("j1");
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-service-undelivered" });
      expect(quotaSlots()).toEqual([]);
    });

    it.each([
      ["after a refused free send", ""],
      ["of a notice without a template", `UPDATE reservations SET status = 'rejected', rejection_reason = '満席のため';
        UPDATE notification_jobs SET template_key = 'reservation_rejected'`]
    ])("ends as unknown when an earlier push had no answer: %s", async (_name, change) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      db.sqlite.exec(change);
      useUpTheMonth(db, 199);
      answers.send = status(403);
      answers.push = noAnswer;
      await run("j1");
      expect(readJob("j1")).toMatchObject({ status: "retryable" });
      db.sqlite.exec("UPDATE line_quota_snapshots SET total_usage = 200");
      clock += LOCK_MS;
      asked = [];
      await run("j1");
      expect(steps()).toEqual([]);
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-service-unknown" });
    });
  });

  describe("when a sender stops on the way, or there are two", () => {
    it("starts over when the sender stopped before it took the key", async () => {
      seedBooking(db);
      seedJob(db, "j1");
      const held = hold("channel_token");
      const first = run("j1");
      await held.reached;
      clock += LOCK_MS;
      await run("j1");
      expect(readJob("j1")).toMatchObject({ status: "succeeded" });
      held.release();
      await first;
      expect(count("send")).toBe(1);
      expect(count("push")).toBe(0);
      expect(readKey()).toBe("mini:key-2");
    });

    it("pushes when the sender stopped while LINE had the notice, and ignores the late answer", async () => {
      seedBooking(db);
      seedJob(db, "j1");
      const held = hold("send");
      const first = run("j1");
      await held.reached;
      clock += LOCK_MS;
      await run("j1");
      expect(count("push")).toBe(1);
      const stored = () => [readKey(), readJob("j1"), db.sqlite.prepare("SELECT * FROM notification_logs").all()];
      const before = stored();
      held.release();
      await first;
      expect(stored()).toEqual(before);
      expect(before[0]).toBe("");
      expect(count("push")).toBe(1);
    });

    it("lets an admin retry the fifth push with the same retry key when the template table is empty", async () => {
      const production = { ENVIRONMENT: "production" };
      seedBooking(db, { key: "" });
      seedJob(db, "j1");
      db.sqlite.exec("UPDATE notification_jobs SET attempts = 4");
      const held = hold("push");
      const first = run("j1", production);
      await held.reached;
      clock += LOCK_MS;
      await run("j1", production);
      held.release();
      await first;
      expect(readJob("j1")).toMatchObject({ status: "dead", attempts: 5, last_error: "exhausted_after_repeated_crash" });
      expect(await retryAsAdmin()).toMatchObject({ ok: true });
      answers.push = status(409);
      expect(await run("j1", production)).toMatchObject({ succeeded: 1 });
      expect(steps()).toEqual(["push", "push"]);
      expect(asked.map(({ headers }) => headers.get("X-Line-Retry-Key"))).toEqual(["j1", "j1"]);
    });

    it("blocks retry of an interrupted fifth free send even after its template is removed", async () => {
      seedBooking(db);
      seedJob(db, "j1");
      db.sqlite.exec("UPDATE notification_jobs SET attempts = 4");
      const held = hold("send");
      const first = run("j1");
      await held.reached;
      clock += LOCK_MS;
      await run("j1", { ENVIRONMENT: "unnamed" });
      held.release();
      await first;
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-service-unknown" });
      expect(await retryAsAdmin()).toEqual({ ok: false, reason: "invalid_transition" });
      expect(steps()).toEqual(["channel_token", "send"]);
    });

    const at = new Date(NOW_MS).toISOString();
    it.each([
      ["a free send ends as unknown", "reservation_confirmed", `free:${at}`, "line-service-unknown"],
      ["one without the mark can be retried", "reservation_confirmed", null, "exhausted_after_repeated_crash"],
      ["a push with a matching template can be retried", "reservation_confirmed", at, "exhausted_after_repeated_crash"],
      ["a push reminder can be retried", "reservation_reminder", at, "exhausted_after_repeated_crash"],
      ["a refusal with a reason can be retried", "reservation_rejected", at, "exhausted_after_repeated_crash"]
    ])("after the fifth sender stopped, %s", async (_name, template, mark, lastError) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      seedBooking(db, { key: "", reason: template === "reservation_rejected" ? "満席のため" : null });
      seedJob(db, "j1", template);
      db.sqlite.prepare("UPDATE notification_jobs SET status = 'processing', attempts = 5, locked_until = ?, email_inflight_at = ?")
        .run(new Date(NOW_MS - 1).toISOString(), mark);
      await run("j1");
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: lastError });
      expect(steps()).toEqual([]);
    });

    it("ends that notice as unknown when the month is used up", async () => {
      useUpTheMonth(db);
      seedBooking(db);
      seedJob(db, "j1");
      const held = hold("send");
      const first = run("j1");
      await held.reached;
      clock += LOCK_MS;
      await run("j1");
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-service-unknown" });
      held.release();
      await first;
      expect(readJob("j1")).toMatchObject({ status: "dead", last_error: "line-service-unknown" });
      expect(count("push")).toBe(0);
    });

    it("lets only one sender use a key", async () => {
      seedBooking(db);
      seedJob(db, "j1");
      meanwhile("channel_token", () => db.sqlite.exec("UPDATE reservations SET line_service_token = ''"));
      await run("j1");
      expect(steps()).toEqual(["channel_token"]);
      expect(readJob("j1")).toMatchObject({ status: "queued", attempts: 0 });
      asked = [];
      await run("j1");
      expect(steps()).toEqual(["push"]);
    });
  });
});
