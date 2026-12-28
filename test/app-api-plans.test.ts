import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppFixture, watchDatabase } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import { processDueGoogleCalendarImportJobs } from "../src/google/import-sync";

const off = vi.hoisted(() => new Set<string>());
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (...[env, group]: Parameters<typeof real.isAppApiEnabled>) => !off.has(group) && real.isAppApiEnabled(env, group) };
});
const token = vi.hoisted(() => ({ value: "token" as string | undefined | Promise<string> }));
vi.mock("../src/google/service-account", async (original) => ({
  ...await original<typeof import("../src/google/service-account")>(), defaultGoogleCalendarAccessTokenProvider: async () => token.value
}));

// specs/038-app-adopt. 2027-01-07 is a Thursday; noon in Japan. The import that takes the plans in is the real one.
const NOW = Date.parse("2027-01-07T03:00:00.000Z"), DAY = "2027-01-08", CALENDAR = "kyoto@example.invalid", STEP = 5 * 60_000;
const at = (clock: string, day = DAY) => jst(day, clock);

type Event = Record<string, unknown> & { id: string };
type Block = { id: string; storeId: string; start: string; end: string; source: string; label: string; url?: string; bookingId?: string };
type Desk = { adopts: boolean; blocks: Block[]; memos: Block[]; bookings: { id: string; start: string }[]; hours: { free: { start: string; end: string }[] }[] };

const open = (hook?: Parameters<typeof watchDatabase>[1]) => {
  const db = createMigratedSqliteD1(), shop = createShop(db);
  db.sqlite.prepare("UPDATE stores SET google_calendar_id = CASE id WHEN 'kyoto' THEN ? END").run(CALENDAR);
  db.sqlite.exec(`
    INSERT INTO calendar_auth_connections (id, store_id, provider, calendar_id, service_account_email, status)
    VALUES ('auth', 'kyoto', 'google', '${CALENDAR}', 'calendar-sync@example.iam.gserviceaccount.com', 'active');
    INSERT INTO google_calendar_channels (id, store_id, calendar_auth_connection_id, calendar_id, channel_id, resource_id, channel_token_hash, sync_token, sync_query_version, status)
    VALUES ('channel', 'kyoto', 'auth', '${CALENDAR}', 'channel-test', 'resource-test', 'unused', 'sync-0', 1, 'active')`);
  shop.line("line-hana", "hana");
  const phone = createAppFixture(db, { LINE_CHANNEL_ID: "channel", ...(hook && { DB: watchDatabase(db, hook) }) });

  // What Google has now, and everything it was asked for one event at a time.
  const google = new Map<string, Event | number | Error>(), asked: string[] = [], access = globalThis.fetch;
  // Happens once, while Google is being asked for one event.
  const meanwhile: { act?: () => Promise<unknown> } = {};
  let version = 0, jobs = 0;
  const answerFor = (url: string, init?: RequestInit) => {
    const [, calendar, event] = /\/calendars\/([^/]+)\/events\/([^/?]+)$/.exec(url) ?? [];
    expect([init?.method ?? "GET", decodeURIComponent(calendar ?? "")]).toEqual(["GET", CALENDAR]);
    asked.push(event);
    const answer = google.get(event) ?? 404;
    if (answer instanceof Error) throw answer;
    return typeof answer === "number" ? new Response(null, { status: answer }) : Response.json(answer);
  };
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).startsWith("https://www.googleapis.com/calendar/")) return access(url, init);
    const { act } = meanwhile;
    delete meanwhile.act;
    await act?.();
    return answerFor(String(url), init);
  });

  /** A person writes or changes a plan in Google. */
  const write = (id: string, start: string, end: string, more: Record<string, unknown> = {}) => google.set(id, {
    id, etag: `"v${++version}"`, updated: new Date(NOW + version * 1000).toISOString(), status: "confirmed", summary: "山田 全身", start: { dateTime: start }, end: { dateTime: end }, ...more
  });
  /** One run of the import. The nightly walk reads every plan; the ordinary one only what changed. */
  const takeIn = async (events: Event[], reason: "full_reconcile" | "cron_incremental" = "cron_incremental") => {
    db.sqlite.prepare(`
      INSERT INTO google_calendar_import_jobs (id, store_id, calendar_id, reason, status, next_run_at, dedupe_key) VALUES (?, 'kyoto', ?, ?, 'queued', '2027-01-01T00:00:00.000Z', ?)
    `).run(`job-${++jobs}`, CALENDAR, reason, `dedupe-${jobs}`);
    const done = await processDueGoogleCalendarImportJobs({
      db: db as unknown as D1Database, accessTokenProvider: async () => "token", now: () => NOW,
      env: { GOOGLE_SERVICE_ACCOUNT_EMAIL: "a", GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: "b", LINE_OPERATIONS_USER_IDS: "", GOOGLE_DRIFT_ALERT_LIVE: "false" },
      fetcher: (async (url: string, init?: RequestInit) => (/\/events\/[^/?]+$/.test(url) ? answerFor(url, init) : Response.json({ items: events, nextSyncToken: `sync-${jobs}` }))) as unknown as typeof fetch
    });
    expect(done.failed).toBe(0);
  };
  const change = async (id: string, start: string, end: string, more: Record<string, unknown> = {}) => { write(id, start, end, more); await takeIn([google.get(id) as Event]); };
  const erase = async (id: string) => { google.delete(id); await takeIn([{ id, status: "cancelled" }]); };

  const desk = async () => (await phone.send("GET", "/desk")).json as unknown as Desk;
  const book = async (block: Pick<Block, "id" | "start" | "end" | "label">, body: Record<string, unknown> = {}) => {
    const { id, start, end, label } = block;
    const { status, json } = await phone.send("POST", `/blocks/${id}/book`, { key: randomUUID(), customerId: "mao", menuIds: ["menu-60"], seen: { start, end, label }, ...body });
    return { status, json: json as { ok: boolean; error?: string; tell?: string; booking?: { id: string; start: string; end: string; status: string } } };
  };
  const count = (sql: string) => Number(Object.values(db.sqlite.prepare(`SELECT COUNT(*) FROM ${sql}`).get() ?? {})[0]);
  /** Who has each five minutes of the day, as runs of time. */
  const held = () => {
    const rows = db.sqlite.prepare("SELECT slot_at, owner_type FROM slot_locks ORDER BY slot_at").all() as { slot_at: string; owner_type: string }[], runs: [string, string, string][] = [];
    const clock = (ms: number) => new Date(ms + 9 * 60 * 60_000).toISOString().slice(11, 16);
    for (const { slot_at, owner_type } of rows) {
      const from = Date.parse(slot_at), last = runs.at(-1);
      if (last?.[0] === owner_type && last[2] === clock(from)) last[2] = clock(from + STEP);
      else runs.push([owner_type, clock(from), clock(from + STEP)]);
    }
    return runs.map(([owner, from, to]) => `${owner === "reservation" ? "booking" : "plan"} ${from}–${to}`);
  };
  /** Everything that a press may write to, but for the import it may ask for. */
  const records = () => JSON.stringify([
    "reservations", "reservation_services", "customer_time_locks", "external_blocks", "slot_locks", "slot_lock_history", "idempotency_keys", "audit_logs",
    "calendar_sync_jobs", "notification_jobs", "google_calendar_events", "google_calendar_conflicts"
  ].map((table) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  return { db, shop, phone, google, asked, meanwhile, write, takeIn, change, erase, desk, book, count, held, records };
};

type World = ReturnType<typeof open>;
let world: World;
const opened: World[] = [];
const start = (hook?: Parameters<typeof watchDatabase>[1]) => { const made = open(hook); opened.push(made); return made; };
/** A plan as the import has taken it in and the app shows it. */
const planned = async (from = "15:00", to = "17:00", more: Record<string, unknown> = {}, { desk, change } = world) => {
  await change("plan", at(from), at(to), more);
  const [block] = (await desk()).blocks.filter(({ source }) => source === "google");
  return block;
};

beforeEach(() => {
  off.clear();
  token.value = "token";
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  world = start();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const { db } of opened.splice(0)) db.sqlite.close();
});

describe("a plan written in Google becomes a booking", () => {
  it("gives the booking the plan's time, and leaves the plan where it is, as a memo that knows its booking", async () => {
    const block = await planned("15:00", "16:05", { summary: "山田 全身 090-0000-1234" });
    expect(block).toMatchObject({ start: at("15:00"), end: at("16:05"), label: "山田 全身 [電話番号]" });
    const { status, json } = await world.book(block);
    expect({ status, json }).toMatchObject({ status: 200, json: { ok: true, tell: "none", booking: { start: at("15:00"), end: at("16:00"), status: "confirmed" } } });
    expect(world.held()).toEqual(["booking 15:00–16:05"]);

    const { blocks, memos, bookings } = await world.desk(), id = json.booking!.id;
    expect([blocks, bookings.map((booking) => booking.id)]).toEqual([[], [id]]);
    expect(memos).toEqual([{ id: expect.any(String), storeId: "kyoto", start: at("15:00"), end: at("16:05"), label: "山田 全身 [電話番号]", url: block.url, bookingId: id }]);
    expect(Buffer.from(new URL(block.url!).searchParams.get("eid")!, "base64url").toString()).toBe(`plan ${CALENDAR}`);
    // The booking goes to Google as any other. Nobody is told, and the plan was only read.
    expect([world.count("calendar_sync_jobs WHERE owner_type = 'reservation' AND google_action = 'upsert'"), world.count("calendar_sync_jobs"), world.count("notification_jobs"), world.asked]).toEqual([1, 1, 0, ["plan"]]);
    const { actor_id, target_id, metadata_json } = world.db.sqlite.prepare("SELECT * FROM audit_logs WHERE action = 'admin_plan_made_a_booking'").get() as Record<string, string>;
    expect([actor_id, target_id, JSON.parse(metadata_json)]).toEqual(["operator", block.id, { reservationId: id, storeId: "kyoto", deviceId: "device-1" }]);
  });

  it("keeps what the plan has beyond the booking, through everything that happens to the plan afterwards", async () => {
    const block = await planned(), made = (await world.book(block)).json.booking!.id;
    expect(world.held()).toEqual(["booking 15:00–16:05", "plan 16:05–17:00"]);
    expect((await world.desk()).blocks).toMatchObject([{ id: block.id, start: at("16:05"), end: at("17:00"), source: "google" }]);
    const memo = async () => (await world.desk()).memos.map(({ start: from, end: to, bookingId }) => [from, to, bookingId]);

    const plan = world.google.get("plan") as Event;
    for (const reason of ["cron_incremental", "full_reconcile"] as const) {
      await world.takeIn([plan], reason);
      expect([world.held(), await memo()]).toEqual([["booking 15:00–16:05", "plan 16:05–17:00"], [[at("15:00"), at("17:00"), made]]]);
    }
    expect((await world.desk()).blocks.map(({ bookingId }) => bookingId)).toEqual([made]);
    // A plan that only grew holds what it held (specs/035-calendar-moves). From here on somebody has touched it: it may be
    // about something new, so it is no longer called a leftover of the booking.
    await world.change("plan", at("15:00"), at("17:30"));
    expect([world.held(), await memo()]).toEqual([["booking 15:00–16:05", "plan 16:05–17:00"], [[at("15:00"), at("17:30"), undefined]]]);
    await world.change("plan", at("15:00"), at("16:30"));
    expect(world.held()).toEqual(["booking 15:00–16:05", "plan 16:05–16:30"]);
    await world.change("plan", at("15:00"), at("16:00"));
    expect([world.held(), await memo()]).toEqual([["booking 15:00–16:05"], [[at("15:00"), at("16:00"), undefined]]]);
    await world.change("plan", at("10:00"), at("11:00"));
    expect([world.held(), await memo()]).toEqual([["plan 10:00–11:00", "booking 15:00–16:05"], []]);
    // It holds its own time again: an old screen is told of the change, and not of the booking.
    expect(await world.book(block)).toEqual({ status: 409, json: { ok: false, error: "changed" } });
    await world.change("plan", at("15:00"), at("16:05"));
    expect([world.held(), await memo()]).toEqual([["booking 15:00–16:05"], [[at("15:00"), at("16:05"), undefined]]]);
    await world.erase("plan");
    expect([world.held(), await memo(), (await world.desk()).blocks]).toEqual([["booking 15:00–16:05"], [], []]);
  });

  it("holds the whole plan again once the booking has gone, and can be made another booking", async () => {
    const block = await planned(), made = (await world.book(block)).json.booking!;
    expect((await world.phone.send("POST", `/bookings/${made.id}/cancel`, { key: randomUUID(), version: 1 })).status).toBe(200);
    expect((await world.desk()).memos.map(({ bookingId }) => bookingId)).toEqual([undefined]);
    await world.takeIn([]);
    const [again] = (await world.desk()).blocks;
    expect([world.held(), again]).toEqual([["plan 15:00–17:00"], block]);

    const next = await world.book(again, { customerId: "hana", menuIds: ["menu-15"] });
    expect(next.status).toBe(200);
    expect(world.held()).toEqual(["booking 15:00–15:20", "plan 15:20–17:00"]);
    expect((await world.desk()).memos.map(({ bookingId }) => bookingId)).toEqual([next.json.booking!.id]);
  });

  it("holds its time again, too, when the booking had taken all of it", async () => {
    const block = await planned("15:00", "16:05"), made = (await world.book(block)).json.booking!;
    expect(world.count("external_blocks WHERE status = 'active'")).toBe(0);
    await world.phone.send("POST", `/bookings/${made.id}/cancel`, { key: randomUUID(), version: 1 });
    await world.takeIn([]);
    expect([world.held(), (await world.desk()).blocks.map(({ start: from, end: to }) => [from, to])]).toEqual([["plan 15:00–16:05"], [[at("15:00"), at("16:05")]]]);
  });

  it("follows the booking when that is moved, but leaves open what a small move gives back", async () => {
    const block = await planned(), made = (await world.book(block)).json.booking!;
    const move = async (to: string, version: number) => {
      expect((await world.phone.send("POST", `/bookings/${made.id}/move`, { key: randomUUID(), version, start: at(to) })).status).toBe(200);
      await world.takeIn([]);
      return world.held();
    };
    // The plan still overlaps the booking, so it is a memo, and a memo takes no time back (plan.md).
    expect(await move("14:30", 1)).toEqual(["booking 14:30–15:35", "plan 16:05–17:00"]);
    expect((await world.desk()).memos.map(({ bookingId }) => bookingId)).toEqual([made.id]);
    // Now the plan is in the way of others. It is still left over from that booking, and does not make a second one.
    expect(await move("10:00", 2)).toEqual(["booking 10:00–11:05", "plan 15:00–17:00"]);
    const { blocks: [left], memos } = await world.desk();
    expect([memos, left.start, left.bookingId]).toEqual([[], at("15:00"), made.id]);
    expect(await world.book(left)).toMatchObject({ status: 409, json: { error: "done", booking: { id: made.id } } });
    // Also once that day is over, whether the customer came or not.
    for (const status of ["completed", "no_show"]) {
      world.db.sqlite.prepare("UPDATE reservations SET status = ? WHERE id = ?").run(status, made.id);
      expect((await world.desk()).blocks.map(({ bookingId }) => bookingId)).toEqual([made.id]);
      expect(await world.book(left)).toMatchObject({ status: 409, json: { error: "done" } });
    }
  });

  it("makes no second booking when, while Google is asked, the other operator has booked the plan and moved the booking", async () => {
    const block = await planned(), plan = world.google.get("plan") as Event;
    let made: string | undefined;
    world.meanwhile.act = async () => {
      made = (await world.book(block, { customerId: "hana" })).json.booking!.id;
      expect((await world.phone.send("POST", `/bookings/${made}/move`, { key: randomUUID(), version: 1, start: at("10:00") })).status).toBe(200);
      await world.takeIn([plan]);
      expect(world.held()).toEqual(["booking 10:00–11:05", "plan 15:00–17:00"]);
    };
    expect(await world.book(block)).toMatchObject({ status: 409, json: { error: "done", booking: { id: made } } });
    expect([world.count("reservations"), world.held()]).toEqual([1, ["booking 10:00–11:05", "plan 15:00–17:00"]]);
  });

  it("is about something new once somebody has moved the plan, over another booking or not", async () => {
    const made = (await world.book(await planned("15:00", "16:05"))).json.booking!;
    world.shop.book({ start: at("12:00"), minutes: 55, id: "other" });
    await world.change("plan", at("11:00"), at("12:30"));
    expect((await world.desk()).memos.map(({ start: from, bookingId }) => [from, bookingId])).toEqual([[at("11:00"), undefined]]);
    await world.change("plan", at("17:00"), at("18:05"));
    const [block] = (await world.desk()).blocks;
    expect([block.start, block.bookingId]).toEqual([at("17:00"), undefined]);
    expect((await world.book(block, { customerId: "hana" })).status).toBe(200);
    expect(world.count(`reservations WHERE status = 'confirmed' AND id != '${made.id}'`)).toBe(2);
  });

  it("can be made of a copy that a person has taken of one of our own events", async () => {
    // Google has the original already, but its answer has not come back.
    world.shop.block("admin_block", at("10:00"), at("10:30"), "掃除");
    const original = (await world.desk()).blocks[0].id;
    const block = await planned("15:00", "17:00", { extendedProperties: { private: { app: "reservation-line-homepage", owner_type: "external_block", external_block_id: original, store_id: "kyoto" } } });
    const made = (await world.book(block)).json.booking!;
    expect((await world.desk()).memos.map(({ bookingId }) => bookingId)).toEqual([made.id]);
    await world.takeIn([world.google.get("plan") as Event], "full_reconcile");
    expect((await world.desk()).memos.map(({ bookingId }) => bookingId)).toEqual([made.id]);
  });

  it("opens a plan in the calendar it was taken from, or not at all", async () => {
    const block = await planned(), made = (await world.book(block)).json.booking!;
    const links = async () => (await world.desk()).blocks.map(({ url, bookingId }) => [url, bookingId]);
    expect(await links()).toEqual([[block.url, made.id]]);
    // The shop has another calendar now, in which another shop had the same event: an invitation has one id in every calendar.
    world.db.sqlite.exec(`
      UPDATE stores SET google_calendar_id = 'new@example.invalid' WHERE id = 'kyoto';
      INSERT INTO google_calendar_events (id, store_id, calendar_id, google_event_id, source_type, status) VALUES ('elsewhere', 'osaka', 'new@example.invalid', 'plan', 'unknown', 'conflict')`);
    expect(await links()).toEqual([[undefined, undefined]]);
    expect(await world.book(block)).toEqual({ status: 409, json: { ok: false, error: "changed" } });
  });

  it("takes more time than the plan has, when that is free", async () => {
    const block = await planned("15:00", "15:30");
    world.shop.book({ start: at("16:00"), minutes: 25, id: "next" });
    const before = world.records();
    expect(await world.book(block)).toEqual({ status: 409, json: { ok: false, error: "taken" } });
    expect(world.records()).toBe(before);
    expect(await world.book(block, { menuIds: ["menu-15"] })).toMatchObject({ status: 200 });
    expect(world.held()).toEqual(["booking 15:00–15:20", "plan 15:20–15:30", "booking 16:00–16:30"]);
  });

  it.each([[undefined, "none", 0], [false, "none", 0], [true, "line", 1]])("tells the customer only when asked to (%s)", async (tell, answer, jobs) => {
    const block = await planned(), key = randomUUID();
    const { status, json } = await world.book(block, { key, customerId: "hana", tell });
    expect([status, json.tell, world.count("notification_jobs WHERE template_key = 'reservation_confirmed'"), world.count("notification_jobs")]).toEqual([200, answer, jobs, jobs]);
    expect((await world.book(block, { key, customerId: "hana", tell: !tell })).json).toEqual(json);
    expect((await world.phone.send("GET", `/sent/adopt/${key}`)).json).toEqual({ ...json, done: true });
    expect([world.count("notification_jobs"), world.count("reservations")]).toEqual([jobs, 1]);
  });
});

describe("a plan that is not what the person saw", () => {
  it.each([
    ["another start", { start: at("15:05") }], ["another end", { end: at("17:05") }], ["another title", { label: "山田 顔" }]
  ])("is refused with %s, before Google is asked", async (_name, seen) => {
    const block = await planned(), before = world.records();
    expect(await world.book(block, { seen: { start: block.start, end: block.end, label: block.label, ...seen } })).toEqual({ status: 409, json: { ok: false, error: "changed" } });
    expect([world.records(), world.asked]).toEqual([before, []]);
  });

  it.each<[string, (id: string) => unknown]>([
    ["has gone", (id) => world.google.delete(id)],
    ["was cancelled", (id) => world.write(id, at("15:00"), at("17:00"), { status: "cancelled" })],
    ["was moved", (id) => world.write(id, at("16:00"), at("18:00"))],
    ["has another end", (id) => world.write(id, at("15:00"), at("16:30"))],
    ["has another title", (id) => world.write(id, at("15:00"), at("17:00"), { summary: "掃除" })],
    ["has another note only", (id) => world.write(id, at("15:00"), at("17:00"), { description: "変更あり" })],
    ["lasts all day now", (id) => world.write(id, "", "", { start: { date: DAY }, end: { date: "2027-01-09" } })],
    ["is a series now", (id) => world.write(id, at("15:00"), at("17:00"), { recurrence: ["RRULE:FREQ=WEEKLY"] })],
    ["leaves its time free now", (id) => world.write(id, at("15:00"), at("17:00"), { transparency: "transparent" })]
  ])("is refused when it %s in Google and the import does not know yet", async (_name, change) => {
    const block = await planned(), before = world.records(), jobs = world.count("google_calendar_import_jobs");
    change("plan");
    expect(await world.book(block)).toEqual({ status: 409, json: { ok: false, error: "changed" } });
    expect([world.records(), world.count("google_calendar_import_jobs")]).toEqual([before, jobs]);
  });

  it("can be booked after the import has seen a change that the person did not have to see", async () => {
    const block = await planned();
    await world.change("plan", at("15:00"), at("17:00"), { description: "変更あり" });
    expect((await world.book(block)).status).toBe(200);
  });

  it.each<[string, () => unknown]>([
    ["is down", () => world.google.set("plan", 503)], ["does not answer", () => world.google.set("plan", new Error("timeout"))], ["gives no token", () => { token.value = undefined; }]
  ])("is left alone when Google %s", async (_name, fail) => {
    const block = await planned(), before = world.records();
    fail();
    expect(await world.book(block)).toEqual({ status: 503, json: { ok: false, error: "google_unsure" } });
    expect(world.records()).toBe(before);
  });

  it("waits five seconds for Google, its token included", async () => {
    const block = await planned(), before = world.records(), logged = vi.spyOn(console, "error").mockImplementation(() => {});
    token.value = new Promise(() => {});
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    let answer: Awaited<ReturnType<World["book"]>> | undefined;
    const pressed = world.book(block).then((result) => { answer = result; });
    while (vi.getTimerCount() === 0) await new Promise(setImmediate);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pressed;
    expect(answer).toEqual({ status: 503, json: { ok: false, error: "google_unsure" } });
    expect([world.records(), world.asked]).toEqual([before, []]);
    expect(logged).toHaveBeenCalledWith(new Error("reservation_handled_failure"));
  });

  it("tells a send that Google kept waiting what the second send of its number made", async () => {
    const block = await planned(), key = randomUUID();
    token.value = new Promise(() => {});
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    const first = world.book(block, { key });
    while (vi.getTimerCount() === 0) await new Promise(setImmediate);
    token.value = "token";
    const second = await world.book(block, { key });
    await vi.advanceTimersByTimeAsync(5_000);
    expect([second.status, await first]).toEqual([200, second]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["no number", { key: "1" }], ["no customer", { customerId: undefined }], ["no menu", { menuIds: undefined }], ["a menu it cannot read", { menuIds: ["menu-60", 3] }],
    ["nothing seen", { seen: undefined }], ["a time without its zone", { seen: { start: "2027-01-08T15:00:00", end: at("17:00"), label: "山田 全身" } }], ["no label", { seen: { start: at("15:00"), end: at("17:00") } }],
    ["a word where a yes belongs", { tell: "yes" }], ["a menu of another shop", { menuIds: ["nowhere"] }]
  ])("is refused with %s", async (_name, body) => {
    const block = await planned(), before = world.records();
    expect(await world.book(block, body)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    expect(world.records()).toBe(before);
  });

  it("is not a copy of a Minimo booking, and not in a shop with two chairs", async () => {
    const copy = await planned("15:00", "17:00", { summary: "ミニモ 山田" });
    expect(await world.book(copy)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    const block = await planned();
    world.db.sqlite.exec("INSERT INTO store_resources (id, store_id, name) VALUES ('second', 'kyoto', 'Second')");
    expect(await world.book(block)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    expect(world.count("reservations")).toBe(0);
  });

  it.each([["has started", at("11:30", "2027-01-07"), at("13:00", "2027-01-07")], ["is outside the opening hours", at("08:00"), at("09:30")]])("%s", async (_name, from, to) => {
    await world.change("plan", from, to);
    const [block] = (await world.desk()).blocks, before = world.records();
    expect(await world.book(block)).toEqual({ status: 400, json: { ok: false, error: "closed" } });
    expect(world.records()).toBe(before);
  });

  it("does not go to a customer who may not book, or who is elsewhere at that time", async () => {
    const block = await planned();
    world.db.sqlite.exec("UPDATE customers SET block_status = 'blocked' WHERE id = 'mao'");
    expect(await world.book(block)).toEqual({ status: 409, json: { ok: false, error: "blocked" } });
    world.shop.book({ start: at("15:30"), minutes: 25, customer: "hana", locks: false, id: "elsewhere" });
    world.db.sqlite.prepare("INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status) VALUES ('t', 'hana', ?, 'reservation', 'elsewhere', 'confirmed')").run(at("15:30"));
    expect(await world.book(block, { customerId: "hana" })).toEqual({ status: 409, json: { ok: false, error: "double" } });
    expect(world.held()).toEqual(["plan 15:00–17:00"]);
  });
});

describe("two presses, and things that happen in the middle of one", () => {
  it("makes one booking of one number, together or one after the other", async () => {
    const block = await planned(), key = randomUUID();
    const answers = await Promise.all([world.book(block, { key }), world.book(block, { key })]);
    const last = await world.book(block, { key, menuIds: ["menu-15"] });
    expect([world.count("reservations"), last.status]).toEqual([1, 200]);
    for (const { status, json } of answers) if (status === 200) expect(json).toEqual(last.json); else expect([status, json.error]).toEqual([503, "running"]);
    expect(await world.book(block, { key, customerId: "hana" })).toMatchObject({ status: 409, json: { error: "done" } });
    expect((await world.phone.send("GET", `/sent/adopt/${randomUUID()}`)).json).toEqual({ ok: true, done: false });
  });

  it("tells the first send of a number what the second one made, even if the plan is deleted right then", async () => {
    const block = await planned(), key = randomUUID();
    let second: Awaited<ReturnType<World["book"]>> | undefined;
    world.meanwhile.act = async () => { second = await world.book(block, { key }); world.google.delete("plan"); };
    const first = await world.book(block, { key });
    expect([second?.status, first]).toEqual([200, second]);
    expect(world.count("reservations")).toBe(1);
  });

  it("tells the slower of two operators that it is done, with the booking", async () => {
    const block = await planned();
    const answers = await Promise.all([world.book(block), world.book(block, { customerId: "hana" })]), made = answers.find(({ status }) => status === 200)!;
    expect(answers.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)!.json).toMatchObject({ error: "done", booking: { id: made.json.booking!.id } });
    // Neither the old screen nor the rest of the plan's time makes another one.
    const [rest] = (await world.desk()).blocks, [memo] = (await world.desk()).memos;
    expect([rest.start, rest.url]).toEqual([at("16:05"), memo.url]);
    for (const seen of [block, rest]) expect(await world.book(seen)).toMatchObject({ status: 409, json: { error: "done" } });
    expect([world.count("reservations"), world.held()]).toEqual([1, ["booking 15:00–16:05", "plan 16:05–17:00"]]);
  });

  it.each<[string, (other: World) => unknown]>([
    ["the plan is moved to a free time", (other) => other.change("plan", at("10:00"), at("11:00"))],
    ["the plan is made longer", (other) => other.change("plan", at("15:00"), at("18:00"))],
    ["the plan is deleted", (other) => other.erase("plan")],
    ["the calendar goes to another shop", (other) => other.db.sqlite.prepare("UPDATE stores SET google_calendar_id = CASE id WHEN 'osaka' THEN ? END").run(CALENDAR)],
    ["the chair is replaced", (other) => other.db.sqlite.exec("UPDATE store_resources SET active = 0 WHERE store_id = 'kyoto'; INSERT INTO store_resources (id, store_id, name) VALUES ('new', 'kyoto', 'New')")],
    ["the device is stopped", (other) => other.db.sqlite.exec("UPDATE app_devices SET stopped_at = '2027-01-07T03:00:00.000Z' WHERE stopped_at IS NULL")]
  ])("leaves no mixture when, in the middle of it, %s", async (_name, act) => {
    let calls = 0, presses = 0;
    const counted = start(() => { calls += presses; }), first = await planned("15:00", "17:00", {}, counted);
    presses = 1;
    expect((await counted.book(first)).status).toBe(200);
    expect(calls).toBeGreaterThan(8);
    for (let moment = 0; moment < calls / 2; moment++) {
      let armed = -1, made = -1, left = "";
      const other: World = start(async (_call, when) => {
        if (when !== "before" || armed < 0 || armed++ !== moment) return;
        made = other.count("reservations");
        await act(other);
        left = other.records();
      });
      const block = await planned("15:00", "17:00", {}, other);
      armed = 0;
      const { status } = await other.book(block);
      armed = -1;
      const booked = other.count("reservations"), locks = other.db.sqlite.prepare("SELECT slot_at, COUNT(*) AS n FROM slot_locks GROUP BY resource_id, slot_at HAVING n > 1").all();
      // Either the booking came first and stands, or nothing of it was written.
      expect([moment, locks, booked]).toEqual([moment, [], status === 200 || made === 1 ? 1 : 0]);
      if (booked === 0) expect([moment, other.records() === left]).toEqual([moment, true]);
      else expect(other.held().filter((run) => run.startsWith("booking"))).toEqual(["booking 15:00–16:05"]);
    }
  }, 60_000);
});

describe("a press that is cut off", () => {
  const callsOfOne = async () => {
    let calls = 0, isPressed = false;
    const counted = start(() => { if (isPressed) calls++; }), block = await planned("15:00", "17:00", {}, counted);
    isPressed = true;
    await counted.book(block);
    return calls;
  };

  it("settles with the same number wherever the first request died", async () => {
    const calls = await callsOfOne();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let cut = 0; cut < calls; cut++) {
      let armed = -1;
      const other = start(() => { if (armed >= 0 && armed++ === cut) throw new Error("D1_ERROR: cut off"); });
      const block = await planned("15:00", "17:00", {}, other), key = randomUUID();
      armed = 0;
      await other.book(block, { key }).catch(() => undefined);
      armed = -1;
      const made = other.count("reservations");
      expect([cut, (await other.phone.send("GET", `/sent/adopt/${key}`)).json.done]).toEqual([cut, made === 1]);
      const again = await other.book(block, { key });
      expect([cut, again.status, again.json.tell, other.count("reservations"), other.held()]).toEqual([cut, 200, "none", 1, ["booking 15:00–16:05", "plan 16:05–17:00"]]);
      expect([other.count("audit_logs WHERE action = 'admin_plan_made_a_booking'"), other.count("notification_jobs")]).toEqual([1, 0]);
    }
  }, 60_000);

  it("is told the same as the second send of its number, whenever that one comes", async () => {
    const calls = await callsOfOne();
    for (let moment = 0; moment < calls; moment++) {
      let armed = -1, second: Awaited<ReturnType<World["book"]>> | undefined;
      const key = randomUUID(), other: World = start(async () => { if (armed >= 0 && armed++ === moment) { armed = -1; second = await other.book(block, { key }); } });
      const block = await planned("15:00", "17:00", {}, other);
      armed = 0;
      const first = await other.book(block, { key });
      expect([moment, first.status, second?.status, first.json]).toEqual([moment, 200, 200, second?.json]);
      expect([other.count("reservations"), other.held()]).toEqual([1, ["booking 15:00–16:05", "plan 16:05–17:00"]]);
    }
  }, 60_000);
});

describe("around it", () => {
  it("names the new booking even where the plan had overlapped another one before", async () => {
    world.shop.book({ start: at("16:00"), minutes: 25, id: "old" });
    await world.change("plan", at("15:00"), at("17:00"));
    expect((await world.desk()).memos.map(({ bookingId }) => bookingId)).toEqual([undefined]);
    world.db.sqlite.exec("UPDATE google_calendar_conflicts SET reservation_id = 'old', created_at = '2026-08-01 00:00:00'; DELETE FROM slot_locks; UPDATE reservations SET status = 'cancelled_by_admin'");
    await world.takeIn([]);
    const [block] = (await world.desk()).blocks, made = (await world.book(block)).json.booking!.id;
    expect((await world.desk()).memos.map(({ bookingId }) => bookingId)).toEqual([made]);
    // Used again, but not about to be swept as an old one.
    expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n, MIN(created_at) > '2026-08-02' AS isNew FROM google_calendar_conflicts").get()).toEqual({ n: 1, isNew: 1 });
  });

  it("is not there while its group is off", async () => {
    const block = await planned(), before = world.records();
    expect((await world.desk()).adopts).toBe(true);
    off.add("adopt");
    expect((await world.desk()).adopts).toBe(false);
    expect((await world.book(block)).status).toBe(404);
    expect(world.records()).toBe(before);
  });
});
