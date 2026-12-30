import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessToken, createAppFixture, createDeviceKey, watchDatabase } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import { createAdminExternalBlock } from "../src/admin/external-blocks";
import { sha256Hex } from "../src/crypto-utils";
import * as sentry from "../src/sentry-helpers";
import type { AdminUser } from "../src/admin/access";

const off = vi.hoisted(() => new Set<string>());
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (...[env, group]: Parameters<typeof real.isAppApiEnabled>) => !off.has(group) && real.isAppApiEnabled(env, group) };
});

// 2027-01-07 is a Thursday; noon in Japan.
const NOW = Date.parse("2027-01-07T03:00:00.000Z"), DAY = 24 * 60 * 60_000;
const START = jst("2027-01-08", "15:00"), END = jst("2027-01-08", "15:45");

type Shop = { db: SqliteD1Database; phone: ReturnType<typeof createAppFixture>; shop: ReturnType<typeof createShop> };
let current: Shop;
const opened: SqliteD1Database[] = [];

const open = (hook?: Parameters<typeof watchDatabase>[1]): Shop => {
  const db = createMigratedSqliteD1(), shop = createShop(db);
  opened.push(db);
  return { db, shop, phone: createAppFixture(db, hook && { DB: watchDatabase(db, hook) }) };
};

type Block = { id: string; storeId: string; start: string; end: string; source: string; label: string };
const say = async ({ phone }: Shop, path: string, body: Record<string, unknown>) => {
  const { status, json } = await phone.send("POST", path, body);
  return { status, json: json as { ok: boolean; error?: string; block?: Block | null } };
};
const hold = (shop: Shop, body: Record<string, unknown> = {}) => say(shop, "/blocks", { key: randomUUID(), storeId: "kyoto", start: START, end: END, label: "山田 全身", ...body });
const unhold = (shop: Shop, id: string, key: string = randomUUID()) => say(shop, `/blocks/${id}/cancel`, { key });
const revise = (shop: Shop, { id, start, end, label }: Pick<Block, "id" | "start" | "end" | "label">, body: Record<string, unknown> = {}) =>
  say(shop, `/blocks/${id}/revise`, { key: randomUUID(), seen: { start, end, label }, start, end, label: "変更後", ...body });
const ask = async ({ phone }: Shop, operation: string, key: string) => (await phone.send("GET", `/sent/${operation}/${key}`)).json;
const count = ({ db }: Shop, sql: string) => Number(Object.values(db.sqlite.prepare(`SELECT COUNT(*) FROM ${sql}`).get() ?? {})[0]);
const desk = async ({ phone }: Shop) => (await phone.send("GET", "/desk")).json as { holds: boolean; edits: boolean; alerts: { kind: string }[]; blocks: Block[]; hours: { free: { start: string; end: string }[] }[] };
const frees = async (shop: Shop) => (await desk(shop)).hours.flatMap(({ free }) => free).some(({ start, end }) => start <= START && END <= end);

/** Everything a hold writes to. */
const records = ({ db }: Shop) => JSON.stringify([
  "external_blocks", "slot_locks", "slot_lock_history", "store_closures", "idempotency_keys", "audit_logs", "calendar_sync_jobs", "notification_jobs"
].map((table) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));

beforeEach(() => {
  off.clear();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  current = open();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) db.sqlite.close();
});

describe("holding time under a name", () => {
  it("takes the time, shows it in the plan, and tells no customer", async () => {
    expect(await frees(current)).toBe(true);
    const { status, json } = await hold(current, { label: "  山田 全身 " });
    expect({ status, json }).toEqual({ status: 200, json: { ok: true, block: { id: expect.any(String), storeId: "kyoto", start: START, end: END, source: "desk", label: "山田 全身" } } });
    expect((await desk(current)).blocks).toEqual([json.block]);
    expect(await frees(current)).toBe(false);
    expect([count(current, "slot_locks"), count(current, "notification_jobs"), count(current, "calendar_sync_jobs WHERE owner_type = 'external_block' AND google_action = 'upsert'")]).toEqual([9, 0, 1]);
    // Who and which device, but not the words: they are in the row.
    const { actor_id, metadata_json } = current.db.sqlite.prepare("SELECT actor_id, metadata_json FROM audit_logs WHERE action = 'admin_external_block_created'").get() as { actor_id: string; metadata_json: string };
    expect([actor_id, JSON.parse(metadata_json).deviceId, metadata_json.includes("山田")]).toEqual(["operator", "device-1", false]);
  });

  it.each([
    ["before opening", jst("2027-01-08", "08:00"), jst("2027-01-08", "09:00")],
    ["on a day that is always closed", jst("2027-01-13", "10:00"), jst("2027-01-13", "11:00")],
    ["for something that is going on", jst("2027-01-07", "11:30"), jst("2027-01-07", "12:30")],
    ["for something that was not written down at the time", jst("2026-12-24", "00:00"), jst("2026-12-24", "00:30")],
    ["on the last day of the plan", jst("2027-03-24", "23:55"), jst("2027-03-25", "00:55")]
  ])("holds time %s", async (_name, start, end) => {
    expect(await hold(current, { start, end })).toMatchObject({ status: 200, json: { block: { start, end } } });
  });

  it.each([
    ["no label", { label: undefined }], ["an empty label", { label: "  " }], ["a long label", { label: "あ".repeat(121) }], ["a label nobody can see", { label: "\u200B\u2060 \uFEFF\uFE0F\u3164\u2800" }], ["a label of two lines", { label: "山田\n全身" }],
    ["no number", { key: "1" }], ["no shop", { storeId: undefined }], ["a shop that is not there", { storeId: "nowhere" }],
    ["a time without its zone", { start: "2027-01-08T15:00:00" }], ["a start between two steps", { start: jst("2027-01-08", "15:02") }], ["an end between two steps", { end: jst("2027-01-08", "15:47") }],
    ["an end before the start", { end: START }], ["three days", { end: new Date(Date.parse(START) + 3 * DAY).toISOString() }],
    ["a day the plan no longer shows", { start: jst("2026-12-23", "23:55"), end: jst("2026-12-24", "00:30") }],
    ["a day the plan does not show yet", { start: jst("2027-03-25", "00:00"), end: jst("2027-03-25", "00:30") }]
  ])("refuses %s", async (_name, body) => {
    const before = records(current);
    expect(await hold(current, body)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    expect(records(current)).toBe(before);
  });

  it("does not guess the chair in a shop with two", async () => {
    current.db.sqlite.exec("INSERT INTO store_resources (id, store_id, name) VALUES ('second', 'kyoto', 'Second')");
    expect(await hold(current)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
  });

  it("does not hold time on a chair that was replaced in the middle of it", async () => {
    let calls = 0, shop = open((call) => { calls = call + 1; }), swapped = 0;
    await hold(shop);
    for (let at = 1; at < calls; at++) {
      shop = open((call, when) => {
        if (call !== at || when !== "before" || count(shop, "external_blocks") > 0) return;
        shop.db.sqlite.exec("UPDATE store_resources SET active = 0 WHERE store_id = 'kyoto'; INSERT INTO store_resources (id, store_id, name) VALUES ('new', 'kyoto', 'New')");
        swapped++;
      });
      const key = randomUUID();
      if ((await hold(shop, { key })).status !== 200) expect(await hold(shop, { key })).toMatchObject({ status: 200 });
      if (count(shop, "store_resources WHERE id = 'new'") > 0) expect([at, count(shop, "external_blocks WHERE resource_id != 'new'"), count(shop, "slot_locks WHERE resource_id != 'new'")]).toEqual([at, 0, 0]);
    }
    expect(swapped).toBeGreaterThan(3);
  });

  it.each([
    ["a booking", (shop: Shop) => shop.shop.book({ start: jst("2027-01-08", "15:40"), minutes: 60 })],
    ["another hold", (shop: Shop) => hold(shop, { start: jst("2027-01-08", "14:30"), end: jst("2027-01-08", "15:05") })],
    // It came in over something else, so it has no locks of its own.
    ["a Minimo booking that still waits for its time", (shop: Shop) => shop.shop.block("minimo", jst("2027-01-08", "15:30"), jst("2027-01-08", "16:00"))]
  ])("does not go over %s", async (name, occupy) => {
    await occupy(current);
    const before = records(current);
    expect(await hold(current)).toEqual({ status: 409, json: { ok: false, error: "taken" } });
    expect(records(current)).toBe(before);
    expect(await hold(current, { start: END, end: jst("2027-01-08", "15:50") })).toMatchObject({ status: name === "another hold" ? 200 : 409 });
  });

  it("does not go over a visit that is over, though it has given its locks back", async () => {
    const at = (clock: string) => jst("2027-01-05", clock);
    current.shop.book({ status: "completed", start: at("15:00"), minutes: 55, locks: false });
    // Nobody came: that time was free after all.
    current.shop.book({ status: "no_show", start: at("17:00"), minutes: 55, locks: false });
    const before = records(current);
    for (const [start, end] of [["14:30", "15:05"], ["15:15", "15:30"], ["15:55", "16:30"]]) {
      expect(await hold(current, { start: at(start), end: at(end) })).toEqual({ status: 409, json: { ok: false, error: "taken" } });
    }
    expect(records(current)).toBe(before);
    for (const [start, end] of [["14:30", "15:00"], ["16:00", "16:30"], ["17:00", "17:30"]]) expect(await hold(current, { start: at(start), end: at(end) })).toMatchObject({ status: 200 });
    // Today's visit ended early. What is left of it is shown as free, and can be taken.
    current.shop.book({ status: "completed", start: jst("2027-01-07", "11:30"), minutes: 55, locks: false });
    expect(await hold(current, { start: jst("2027-01-07", "12:00"), end: jst("2027-01-07", "12:30") })).toMatchObject({ status: 200 });
  });

  it("answers a resend after midnight, when the plan no longer shows the day", async () => {
    const key = randomUUID(), body = { key, start: jst("2026-12-24", "10:00"), end: jst("2026-12-24", "10:30") }, first = await hold(current, body);
    expect(first.status).toBe(200);
    vi.setSystemTime(NOW + DAY);
    expect(await hold(current, body)).toEqual(first);
    expect(await hold(current, { ...body, key: randomUUID() })).toMatchObject({ status: 400 });
  });

  it("answers a corrected resend with what the number has already made", async () => {
    const key = randomUUID(), first = await hold(current, { key });
    expect(await hold(current, { key, label: "山本 全身", start: jst("2027-01-08", "17:00"), end: jst("2027-01-08", "18:00") })).toEqual(first);
    expect(count(current, "external_blocks")).toBe(1);
    await unhold(current, first.json.block!.id);
    // Gone since. The number still does not make a second one.
    expect(await hold(current, { key })).toEqual({ status: 200, json: { ok: true, block: null } });
    expect(await ask(current, "hold", key)).toEqual({ ok: true, done: true, block: null });
    expect(count(current, "external_blocks WHERE status = 'active'")).toBe(0);
  });
});

describe("revising a hold", () => {
  const original = async (label = "変更前") => (await hold(current, { label })).json.block!;
  const move = { start: jst("2027-01-08", "15:40"), end: jst("2027-01-08", "16:00") };
  const beforeBatch = (interrupt: () => void | Promise<void>) => {
    const batch = current.db.batch.bind(current.db);
    vi.spyOn(current.db, "batch").mockImplementationOnce(async (statements) => {
      await interrupt();
      return batch(statements);
    });
  };

  it("replaces even partly overlapping locks in one edit, with one clock and no customer message", async () => {
    const block = await original(), { sqlite } = current.db, key = randomUUID(), now = new Date(NOW).toISOString();
    beforeBatch(() => { vi.setSystemTime(NOW + 60_000); });
    const first = await revise(current, block, { key, ...move });
    expect(first).toEqual({ status: 200, json: { ok: true, block: { ...block, ...move, label: "変更後" } } });
    expect(await ask(current, "rehold", key)).toEqual({ ...first.json, done: true });
    expect(sqlite.prepare("SELECT slot_at, owner_id, created_at FROM slot_locks ORDER BY slot_at").all())
      .toEqual(["15:40", "15:45", "15:50", "15:55"].map((time) => ({ slot_at: jst("2027-01-08", time), owner_id: block.id, created_at: now })));
    expect(sqlite.prepare("SELECT action, COUNT(*) AS n, created_at FROM slot_lock_history WHERE reason='admin_external_block_edited' GROUP BY action, created_at ORDER BY action").all())
      .toEqual([{ action: "created", n: 4, created_at: now }, { action: "released", n: 9, created_at: now }]);
    const audit = sqlite.prepare("SELECT * FROM audit_logs WHERE action='admin_external_block_edited'").get()!;
    expect(audit).toMatchObject({ target_id: block.id, actor_id: "operator", created_at: now });
    expect(JSON.parse(String(audit.metadata_json))).toMatchObject({ deviceId: "device-1", oldStartAt: START, oldEndAt: END, startAt: move.start, endAt: move.end });
    expect(JSON.stringify(audit)).not.toMatch(/変更前|変更後/);
    expect(sqlite.prepare("SELECT created_at, updated_at, expires_at FROM idempotency_keys WHERE idempotency_key = ?").get(`app:rehold:${key}`))
      .toEqual({ created_at: now, updated_at: now, expires_at: new Date(NOW + DAY).toISOString() });
    expect(sqlite.prepare("SELECT owner_id, available_at, created_at, updated_at FROM calendar_sync_jobs WHERE google_action='upsert' ORDER BY rowid").all())
      .toEqual([expect.anything(), { owner_id: block.id, available_at: now, created_at: "2027-01-07 03:00:00", updated_at: now }]);
    expect(count(current, "notification_jobs")).toBe(0);
    expect(await hold(current, { end: move.start })).toMatchObject({ status: 200 });
    expect(await hold(current, { start: move.end, end: jst("2027-01-08", "16:05") })).toMatchObject({ status: 200 });
  });

  it.each(["連絡先", "゛", "㍿".repeat(55)])("keeps the private title on a move and the locks on a rename (%#)", async (prefix) => {
    const title = `${prefix} private@example.invalid`, block = await original(title);
    expect(block.label).not.toBe(title);
    const next = (await revise(current, block, { ...move, label: block.label })).json.block!;
    expect(next).toEqual({ ...block, ...move });
    const { sqlite } = current.db;
    expect(sqlite.prepare("SELECT title_snapshot FROM external_blocks").get()).toEqual({ title_snapshot: title });
    current.shop.block("minimo", move.start, move.end);
    const locks = () => ["slot_locks", "slot_lock_history"].map((table) => sqlite.prepare(`SELECT * FROM ${table}`).all());
    const before = locks();
    expect(await revise(current, next)).toMatchObject({ status: 200, json: { block: { ...next, label: "変更後" } } });
    expect(locks()).toEqual(before);
    expect(count(current, "calendar_sync_jobs WHERE google_action = 'upsert'")).toBe(3);
  });

  it("refuses the same private title retyped in full without recording an edit", async () => {
    const label = "連絡先 private@example.invalid", block = await original(label), before = records(current);
    expect(block.label).not.toBe(label);
    expect(await revise(current, block, { label })).toMatchObject({ status: 400, json: { error: "invalid" } });
    expect(records(current)).toBe(before);
  });

  it("accepts a past move outside hours for exactly two days and refuses malformed or unchanged edits", async () => {
    const block = await original(), before = records(current), start = jst("2026-12-24", "00:00"), end = jst("2026-12-26", "00:00");
    for (const bad of [
      { key: "x" }, { label: block.label }, { ...move, label: undefined }, { ...move, label: "\u200B" },
      { ...move, label: "a\nb" }, { ...move, label: "あ".repeat(121) },
      { start: "2027-01-08T15:00:00" }, { end: START }, { end: jst("2027-01-08", "15:46") }, { start, end: jst("2026-12-26", "00:05") },
      { start: jst("2026-12-23", "23:55"), end: start }, { start: jst("2027-03-25", "00:00"), end: jst("2027-03-25", "00:05") },
      { seen: undefined }, { seen: { start, end } }, { seen: { start, end, label: "x", other: true } }, { storeId: "other" },
      { seen: { start: "bad", end, label: "x" } }, { seen: { start, end: "bad", label: "x" } }
    ]) expect(await revise(current, block, bad)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    expect(records(current)).toBe(before);
    expect(await revise(current, block, { start, end, label: "あ".repeat(120) })).toMatchObject({ status: 200 });
    expect(count(current, "slot_locks")).toBe(576);
  });

  it("checks the actual source and closure link, even when the plan says desk", async () => {
    for (const source of ["google_calendar", "minimo", "system_revert", "admin_block"]) current.shop.block(source, START, END, "仮");
    current.shop.close(START, END, null);
    current.db.sqlite.exec("UPDATE store_closures SET external_block_id = (SELECT id FROM external_blocks WHERE source='admin_block')");
    const before = records(current);
    for (const block of (await desk(current)).blocks) {
      const closure = count(current, `store_closures WHERE external_block_id='${block.id}'`);
      expect(await revise(current, block)).toMatchObject(closure ? { status: 409, json: { error: "closure" } } : { status: 400, json: { error: "invalid" } });
    }
    expect(records(current)).toBe(before);
  });

  it("returns the current block on any difference from the displayed values", async () => {
    const block = await original(), before = records(current);
    for (const old of [{ start: jst("2027-01-08", "14:50") }, { end: move.end }, { label: "古い題" }]) {
      expect(await revise(current, { ...block, ...old })).toEqual({ status: 409, json: { ok: false, error: "changed", block } });
    }
    expect(records(current)).toBe(before);
  });

  it("refuses edits on an already retired seat without asking for the same snapshot again", async () => {
    const block = await original(), before = records(current);
    current.db.sqlite.exec("UPDATE store_resources SET active=0");
    for (const change of [{}, move]) {
      expect(await revise(current, block, change)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    }
    expect(records(current)).toBe(before);
    expect((await unhold(current, block.id)).status).toBe(200);
  });

  it.each([
    ["start", "UPDATE external_blocks SET start_at='2027-01-08T05:55:00.000Z'"],
    ["end", "UPDATE external_blocks SET end_at='2027-01-08T06:50:00.000Z'"],
    ["label", "UPDATE external_blocks SET title_snapshot='他の題'"],
    ["source", "UPDATE external_blocks SET source='system_revert'"],
    ["cancel", "UPDATE external_blocks SET status='cancelled'"],
    ["seat", "INSERT INTO store_resources (id, store_id, name) SELECT 'other',store_id,'Other' FROM external_blocks; UPDATE external_blocks SET resource_id='other'"],
    ["retired seat", "UPDATE store_resources SET active=0"],
    ["closure", "UPDATE store_closures SET external_block_id=(SELECT id FROM external_blocks)"]
  ])("rechecks the %s at commit", async (_name, change) => {
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    const block = await original();
    current.shop.close(START, END, null);
    let before = "";
    beforeBatch(() => { current.db.sqlite.exec(change); before = records(current); });
    const result = await revise(current, block, move);
    expect(result).toEqual({ status: 409, json: { ok: false, error: "changed", block: (await desk(current)).blocks[0] ?? null } });
    expect(capture).not.toHaveBeenCalled();
    expect(records(current)).toBe(before);
  });

  it.each([
    ["booking", () => current.shop.book({ start: END, minutes: 15 })],
    ["minimo", () => current.shop.block("minimo", END, move.end)],
    ["google", () => current.shop.block("google_calendar", END, move.end)],
    ["visit", () => current.shop.book({ status: "completed", start: END, minutes: 15, locks: false })]
  ] as const)("restores the old time when a %s takes the destination just before commit", async (_name, occupy) => {
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    const block = await original();
    vi.setSystemTime(NOW + 2 * DAY);
    let before = "";
    beforeBatch(() => { occupy(); before = records(current); });
    expect(await revise(current, block, move)).toEqual({ status: 409, json: { ok: false, error: "taken" } });
    expect(capture).not.toHaveBeenCalled();
    expect(records(current)).toBe(before);
    expect(await hold(current)).toMatchObject({ status: 409, json: { error: "taken" } });
  });

  it("keeps the old time for the first device if a second one takes the destination", async () => {
    const block = await original(), device = createDeviceKey(), { phone } = current;
    phone.addDevice("device-2", { paired: true, publicKey: device.publicKey });
    const take = (start: string, end: string) => phone.send("POST", "/blocks",
      { key: randomUUID(), storeId: block.storeId, label: "別の予定", start, end },
      { access: accessToken("device-2.access"), proof: { key: device.privateKey } });
    beforeBatch(async () => {
      expect((await take(START, END)).json).toEqual({ ok: false, error: "taken" });
      expect((await take(END, move.end)).status).toBe(200);
    });
    expect(await revise(current, block, move)).toMatchObject({ status: 409, json: { error: "taken" } });
    expect((await desk(current)).blocks).toContainEqual(block);
    expect((await take(START, END)).status).toBe(409);
  });

  it.each([[0, 200], [1, 409], [1000, 409]])("takes only locks expired at request time (expiry offset %i)", async (offset, status) => {
    const block = await original();
    beforeBatch(() => {
      vi.setSystemTime(NOW + 60_000);
      const expires = new Date(NOW + offset).toISOString();
      const id = current.shop.book({ status: "pending_approval", start: END, minutes: 15, expires });
      current.db.sqlite.prepare("UPDATE slot_locks SET lock_status='pending', expires_at=? WHERE owner_id=?").run(expires, id);
    });
    expect((await revise(current, block, move)).status).toBe(status);
  });

  it.each([
    "INSERT ON slot_locks WHEN NEW.slot_at='2027-01-08T06:55:00.000Z'", "INSERT ON slot_lock_history WHEN NEW.action='released'",
    "INSERT ON slot_lock_history WHEN NEW.action='created'", "INSERT ON audit_logs", "INSERT ON calendar_sync_jobs", "UPDATE ON idempotency_keys"
  ])("rolls back every row on failed %s", async (operation) => {
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure").mockImplementation(() => {});
    const block = await original(), before = records(current);
    current.db.sqlite.exec(`CREATE TRIGGER interrupt BEFORE ${operation} BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    expect(await revise(current, block, move)).toMatchObject({ status: 500, json: { error: "failed" } });
    expect(records(current)).toBe(before);
    expect(capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("interrupted") }),
      expect.objectContaining({ component: "external-blocks", op: "batch_write_failed" }));
  });

  it.each(["UPDATE ON external_blocks", "UPDATE ON idempotency_keys", "INSERT ON slot_locks", "INSERT ON audit_logs", "INSERT ON calendar_sync_jobs"])("rolls back on a missed %s", async (operation) => {
    const block = await original(), before = records(current);
    current.db.sqlite.exec(`CREATE TRIGGER missed BEFORE ${operation} BEGIN SELECT RAISE(IGNORE); END`);
    expect((await revise(current, block, move)).status).toBe(409);
    expect(records(current)).toBe(before);
  });

  it.each([
    ["UPDATE app_devices SET stopped_at='2027-01-07T03:00:00.000Z'", 401, "stopped"],
    ["UPDATE admin_users SET active=0 WHERE id='operator'", 401, "stopped"],
    ["UPDATE admin_users SET role='owner' WHERE id='operator'", 401, "stopped"],
    ["UPDATE admin_users SET staff_member_id=(SELECT id FROM staff_members LIMIT 1) WHERE id='operator'", 403, "forbidden"]
  ] as const)("rechecks the writer at commit after %s", async (change, status, error) => {
    const block = await original(), before = records(current);
    beforeBatch(() => current.db.sqlite.exec(change));
    expect(await revise(current, block, move)).toMatchObject({ status, json: { error } });
    expect(records(current)).toBe(before);
  });

  it("answers the same number with today's block, even after a second edit or release, until expiry", async () => {
    const block = await original(), key = randomUUID();
    vi.setSystemTime(NOW + 750);
    const first = (await revise(current, block, { ...move, key })).json.block!;
    const second = await revise(current, first, { label: "最新" });
    const before = records(current);
    vi.setSystemTime(NOW + DAY + 749);
    expect(await revise(current, block, { key, label: "再送" })).toEqual(second);
    expect(await ask(current, "rehold", key)).toEqual({ ...second.json, done: true });
    expect(await revise(current, { ...block, id: "other" }, { key })).toMatchObject({ status: 409, json: { error: "done" } });
    expect(records(current)).toBe(before);
    vi.setSystemTime(NOW + DAY + 750);
    expect(await ask(current, "rehold", key)).toEqual({ ok: true, done: false });
    expect(await revise(current, second.json.block!, { key })).toMatchObject({ status: 200 });
    await unhold(current, block.id);
    expect(await revise(current, block, { key })).toEqual({ status: 200, json: { ok: true, block: null } });
    expect(await ask(current, "rehold", key)).toEqual({ ok: true, done: true, block: null });
  });

  it("keeps a concurrent edit number live through its last millisecond without reporting a failure", async () => {
    const block = await original(), key = randomUUID(), capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    beforeBatch(async () => {
      current.db.sqlite.prepare(`INSERT INTO idempotency_keys (id, scope, idempotency_key, status, request_hash, expires_at)
        VALUES ('live', 'admin_action', ?, 'started', ?, '2027-01-07T03:00:00.001Z')`).run(`app:rehold:${key}`, await sha256Hex("operator"));
    });
    expect(await revise(current, block, { key })).toMatchObject({ status: 503, json: { error: "running" } });
    expect((await desk(current)).blocks).toContainEqual(block);
    expect(capture).not.toHaveBeenCalled();
  });

  it("replays the edit before checking whether the day is still shown", async () => {
    const block = await original(), body = { key: randomUUID(), start: jst("2026-12-24", "08:00"), end: jst("2026-12-24", "09:00") };
    const first = await revise(current, block, body);
    expect(first.status).toBe(200);
    vi.setSystemTime(NOW + DAY - 1000);
    expect(await revise(current, block, body)).toEqual(first);
  });

  it("checks the operator and pending status of an edit number", async () => {
    const block = await original(), key = randomUUID();
    await revise(current, block, { key });
    current.db.sqlite.exec("UPDATE idempotency_keys SET status='started' WHERE idempotency_key LIKE 'app:rehold:%'");
    expect(await revise(current, block, { key })).toMatchObject({ status: 503, json: { error: "running" } });
    current.db.sqlite.exec("UPDATE idempotency_keys SET status='succeeded',request_hash='different' WHERE idempotency_key LIKE 'app:rehold:%'");
    expect(await revise(current, block, { key })).toMatchObject({ status: 409, json: { error: "done" } });
    expect(await ask(current, "rehold", key)).toEqual({ ok: true, done: false });
  });

  it("leaves old hold actions and sent available when editing is off", async () => {
    const block = await original(), key = randomUUID(), first = await revise(current, block, { key });
    off.add("edit");
    expect((await desk(current)).edits).toBe(false);
    expect(await revise(current, block)).toMatchObject({ status: 404, json: { error: "off" } });
    expect(await ask(current, "rehold", key)).toEqual({ ...first.json, done: true });
    expect((await unhold(current, block.id)).status).toBe(200);
    expect((await hold(current)).status).toBe(200);
  });
});

describe("letting go of a hold", () => {
  it("frees the time, whichever screen made it", async () => {
    const { json: { block } } = await hold(current), key = randomUUID();
    expect(await ask(current, "unhold", key)).toEqual({ ok: true, done: false });
    expect(await unhold(current, block!.id, key)).toEqual({ status: 200, json: { ok: true, block: null } });
    expect([await frees(current), (await desk(current)).blocks, count(current, "slot_locks"), count(current, "calendar_sync_jobs WHERE google_action = 'delete'")]).toEqual([true, [], 0, 1]);
    expect(JSON.parse((current.db.sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE action = 'admin_external_block_cancelled'").get() as { metadata_json: string }).metadata_json)).toMatchObject({ deviceId: "device-1" });
    // The same press again, and a second person who pressed a moment later.
    expect(await unhold(current, block!.id, key)).toEqual({ status: 200, json: { ok: true, block: null } });
    expect(await ask(current, "unhold", key)).toEqual({ ok: true, done: true, block: null });
    expect(await unhold(current, block!.id)).toEqual({ status: 409, json: { ok: false, error: "done" } });
    current.shop.block("admin_block", START, END);
    expect(await unhold(current, (await desk(current)).blocks[0].id)).toMatchObject({ status: 200 });
  });

  it.each(["google_calendar", "minimo"])("leaves what came from %s", async (source) => {
    current.shop.block(source, START, END, "来客");
    const [{ id }] = (await desk(current)).blocks, before = records(current);
    expect(await unhold(current, id)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    expect(records(current)).toBe(before);
  });

  it("does not open a day that is closed: the closure would go with its copy", async () => {
    current.shop.block("admin_block", jst("2027-01-08", "00:00"), jst("2027-01-09", "00:00"), "臨時休業");
    const [{ id }] = (await desk(current)).blocks;
    current.shop.close(jst("2027-01-08", "00:00"), jst("2027-01-09", "00:00"), "臨時休業");
    current.db.sqlite.prepare("UPDATE store_closures SET external_block_id = ?").run(id);
    const before = records(current);
    expect(await unhold(current, id)).toEqual({ status: 409, json: { ok: false, error: "closure" } });
    expect(records(current)).toBe(before);
  });

  it("refuses what it cannot read", async () => {
    expect(await unhold(current, "nothing")).toEqual({ status: 404, json: { ok: false, error: "gone" } });
    const { json: { block } } = await hold(current), key = randomUUID();
    expect(await unhold(current, block!.id, "1")).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    await unhold(current, block!.id, key);
    // One number is for one hold.
    const { json: { block: next } } = await hold(current);
    expect(await unhold(current, next!.id, key)).toEqual({ status: 400, json: { ok: false, error: "invalid" } });
    expect((await desk(current)).blocks).toEqual([next]);
  });
});

it("says whether it takes holds, without a line on the screen, and hides the routes when it does not", async () => {
  expect((await desk(current)).holds).toBe(true);
  off.add("hold");
  const { holds, alerts } = await desk(current);
  expect([holds, alerts.map(({ kind }) => kind)]).toEqual([false, ["push"]]);
  expect(await hold(current)).toEqual({ status: 404, json: { ok: false, error: "off" } });
  expect(await unhold(current, "x")).toEqual({ status: 404, json: { ok: false, error: "off" } });
});

it("still refuses the past to the web, and there too sees a Minimo booking that waits", async () => {
  const admin: AdminUser = { id: "operator", email: "operator@example.invalid", role: "system_admin", staff_member_id: null, store_id: null };
  const make = (startAt: string, endAt: string) => createAdminExternalBlock({
    db: current.db as unknown as D1Database, admin, request: { idempotencyKey: randomUUID(), storeId: "kyoto", resourceId: "resource_kyoto_calendar", startAt, endAt }
  });
  expect(await make(jst("2027-01-07", "11:55"), jst("2027-01-07", "12:30"))).toEqual({ ok: false, reason: "invalid_time" });
  current.shop.block("minimo", START, END);
  expect(await make(START, END)).toEqual({ ok: false, reason: "slot_unavailable" });
  expect(await make(jst("2027-01-08", "16:00"), jst("2027-01-08", "17:00"))).toMatchObject({ ok: true });
});

// As with bookings: whatever was reached before the first request died, sending the same thing again settles it, once.
const existingHold = ({ db }: Shop) => {
  db.sqlite.prepare("INSERT INTO external_blocks (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status) VALUES ('set', 'kyoto', 'resource_kyoto_calendar', 'admin_block', '仮', ?, ?, 'active')").run(START, END);
};
const presses: [string, (shop: Shop, key: string) => ReturnType<typeof say>, (shop: Shop) => void, number][] = [
  ["hold", (shop, key) => hold(shop, { key }), () => {}, 1],
  ["unhold", (shop, key) => unhold(shop, "set", key), existingHold, 0],
  ["rehold", (shop, key) => revise(shop, { id: "set", start: START, end: END, label: "仮" }, { key, end: jst("2027-01-08", "16:00") }), existingHold, 1]
];
describe.each(presses)("%s, cut off", (name, press, prepare, left) => {
  const fresh = (hook?: Parameters<typeof watchDatabase>[1]) => { const shop = open(hook); prepare(shop); return shop; };
  const active = (shop: Shop) => count(shop, "external_blocks WHERE status = 'active'" + (name === "rehold" ? " AND title_snapshot='変更後'" : ""));
  const steps = async () => {
    let calls = 0;
    await press(fresh((call) => { calls = call + 1; }), randomUUID());
    expect(calls).toBeGreaterThan(5);
    return calls;
  };

  it("settles with the same number wherever the first request died", async () => {
    const calls = await steps();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let cut = 0; cut < calls; cut++) {
      for (const moment of ["before", "after"] as const) {
        let isCut = false;
        const shop = fresh((call, when) => { if (!isCut && call === cut && when === moment) { isCut = true; throw new Error("D1_ERROR: cut off"); } }), key = randomUUID();
        await press(shop, key).catch(() => undefined);
        expect([cut, moment, (await ask(shop, name, key)).done]).toEqual([cut, moment, active(shop) === left]);
        expect([cut, moment, (await press(shop, key)).status, active(shop)]).toEqual([cut, moment, 200, left]);
        expect(count(shop, `audit_logs WHERE action LIKE 'admin_external_block_%'`)).toBe(1);
      }
    }
  }, 60_000);

  it("tells both of two sends of one number the same, whenever the second one comes", async () => {
    const calls = await steps();
    for (let at = 0; at < calls; at++) {
      const key = randomUUID();
      let isAlone = true, second: Awaited<ReturnType<typeof say>> | undefined;
      const shop: Shop = fresh(async (call, when) => {
        if (!isAlone || call !== at || when !== "after") return;
        isAlone = false;
        second = await press(shop, key);
      });
      const first = await press(shop, key);
      expect([at, first.status, second]).toEqual([at, 200, first]);
      expect([active(shop), count(shop, `audit_logs WHERE action LIKE 'admin_external_block_%'`)]).toEqual([left, 1]);
    }
  }, 60_000);

  it("does nothing more from the moment the device is stopped", async () => {
    const calls = await steps();
    for (let stop = 1; stop < calls; stop++) {
      let shop: Shop | undefined, before = "", done = false;
      shop = fresh((call, when) => {
        if (call !== stop || when !== "before" || !shop) return;
        [before, done] = [records(shop), active(shop) === left];
        shop.db.sqlite.exec("UPDATE app_devices SET stopped_at = '2027-01-07T03:00:00.000Z' WHERE stopped_at IS NULL");
      });
      const response = await press(shop, randomUUID());
      expect([stop, records(shop) === before]).toEqual([stop, true]);
      if (!done) expect(response).toMatchObject({ status: 401, json: { error: "stopped" } });
    }
  }, 60_000);
});
