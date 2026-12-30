import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessToken, anotherOperator, createAppFixture, createDeviceKey, watchDatabase } from "./helpers/app-device";
import { createShop, jst } from "./helpers/app-shop";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import { createAdminExternalBlock } from "../src/admin/external-blocks";
import { sha256Hex } from "../src/crypto-utils";
import * as sentry from "../src/sentry-helpers";

import { createAdminClosure, deleteAdminClosure, updateAdminClosure } from "../src/admin/settings-closures";
import * as settings from "../src/admin/settings-common";
import { createAdminReservation } from "../src/admin/reservation-create";
import { hashRateLimitKey } from "../src/auth/reservation-gate";
import { loadAvailabilityInputs, planOutboundDay } from "../src/minimo/outbound";
import { listPublicAvailability } from "../src/reservations/public-options";
import { createPublicReservation } from "../src/reservations/public-submit";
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

/** Time, its owners and the work a change leaves behind. */
const records = ({ db }: Shop) => JSON.stringify([
  "reservations", "customer_time_locks", "external_blocks", "slot_locks", "slot_lock_history", "store_closures", "idempotency_keys", "audit_logs", "calendar_sync_jobs", "notification_jobs"
].map((table) => db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));

const admin: AdminUser = { id: "operator", email: "operator@example.invalid", role: "system_admin", staff_member_id: null, store_id: null };
const beforeBatch = (interrupt: () => void | Promise<void>) => {
  const batch = current.db.batch.bind(current.db);
  vi.spyOn(current.db, "batch").mockImplementationOnce(async (statements) => {
    await interrupt();
    return batch(statements);
  });
};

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
const closeBody = { storeId: "kyoto", start: START, end: END };
const presses: [string, (shop: Shop, key: string) => ReturnType<typeof say>, (shop: Shop) => void, number][] = [
  ["close", (shop, key) => say(shop, "/closures", { ...closeBody, key }), () => {}, 1],
  ["reopen", (shop, key) => say(shop, "/closures/c0/cancel", { key }), ({ shop }) => shop.close(START, END, null), 0],
  ["hold", (shop, key) => hold(shop, { key }), () => {}, 1],
  ["unhold", (shop, key) => unhold(shop, "set", key), existingHold, 0],
  ["rehold", (shop, key) => revise(shop, { id: "set", start: START, end: END, label: "仮" }, { key, end: jst("2027-01-08", "16:00") }), existingHold, 1]
];
describe.each(presses)("%s, cut off", (name, press, prepare, left) => {
  const fresh = (hook?: Parameters<typeof watchDatabase>[1]) => { const shop = open(hook); prepare(shop); return shop; };
  const closure = name === "close" || name === "reopen";
  const audits = closure ? "audit_logs WHERE action LIKE 'settings.closures.%'" : "audit_logs WHERE action LIKE 'admin_external_block_%'";
  const active = (shop: Shop) => count(shop, closure ? "store_closures" : "external_blocks WHERE status = 'active'" + (name === "rehold" ? " AND title_snapshot='変更後'" : ""));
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
        expect(count(shop, audits)).toBe(1);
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
      expect([active(shop), count(shop, audits)]).toEqual([left, 1]);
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

describe("shop closures", () => {
  const close = (body: Record<string, unknown> = {}) => current.phone.send("POST", "/closures", { ...closeBody, key: randomUUID(), ...body });
  const reopen = (id: string, body: Record<string, unknown> = {}) => current.phone.send("POST", `/closures/${id}/cancel`, { key: randomUUID(), ...body });
  const list = async () => (await current.phone.send("GET", "/desk")).json.closureList;
  const web = () => ({ db: current.db as unknown as D1Database, admin, now: () => NOW });
  const period = { storeId: closeBody.storeId, startsAt: START, endsAt: END, reason: "研修" };

  it("closes and reopens the same public, desk and Minimo time without a calendar or notification job", async () => {
    const { db, now } = web(), date = "2027-01-08", { storeId } = closeBody;
    const resourceId = String(current.db.sqlite.prepare("SELECT id FROM store_resources WHERE store_id = ?").get(storeId)!.id);
    const serviceId = "menu-60", selection = { storeId, resourceId, serviceId };
    const publicFree = async () => {
      const result = await listPublicAvailability({ db, now, date, ...selection });
      return result.ok && result.slots.some(({ startAt }) => startAt === START);
    };
    const account = { storeId, salonId: "test", intervalMinutes: 30, password: "test", staff: [{ resourceId, rimaUserId: "s", maxDurationMinutes: 60 }] };
    const inputs = () => loadAvailabilityInputs(db, account, date, NOW);
    const schedule = { date, entries: [{ staffId: "s", openSlots: [START], reservations: [] }] };
    expect([await publicFree(), await frees(current)]).toEqual([true, true]);
    const { status, json } = await close({ label: "  研修 test@example.invalid " }), id = String(json.closureId);
    const closure = { ...closeBody, id, label: "研修 [メール]" };
    expect([status, json]).toEqual([200, { ok: true, closureId: id, closure, keptCount: 0 }]);
    expect(await list()).toEqual([closure]);
    expect(current.db.sqlite.prepare("SELECT source, external_block_id, reason FROM store_closures").get())
      .toEqual({ source: "admin", external_block_id: null, reason: "研修 test@example.invalid" });
    expect([await publicFree(), await frees(current)]).toEqual([false, false]);
    const plan = planOutboundDay(account, schedule, await inputs(), {}, NOW);
    expect(plan.closed).toBe(1);
    const customerId = String(current.db.sqlite.prepare("SELECT id FROM customers LIMIT 1").get()!.id);
    expect(await current.phone.send("POST", "/bookings", { key: randomUUID(), storeId, customerId, menuIds: [serviceId], start: START }))
      .toMatchObject({ status: 400, json: { error: "closed" } });
    expect(await createAdminReservation({ ...web(), request: {
      idempotencyKey: randomUUID(), storeId, resourceId, customerId, serviceIds: [serviceId], startAt: START, source: "phone_admin", origin: "walk_in"
    } })).toMatchObject({ ok: false, reason: "store_closed" });
    expect(await createPublicReservation({ db, now, line: { channelId: "test", lineUserId: "test" }, request: {
      ...selection, idempotencyKey: randomUUID(), startAt: START, customer: { displayName: "テスト", phone: "09000000000" },
      consents: { noticeVersion: "notice-terms-2026-06", cancellationPolicyVersion: "cancel-2026-08-31", privacyPolicyVersion: "privacy-2026-06" }
    } })).toMatchObject({ ok: false, reason: "store_closed" });
    expect(await reopen(id)).toMatchObject({ status: 200, json: { closureId: id, closure: null } });
    expect([await publicFree(), await frees(current), await list()]).toEqual([true, true, []]);
    expect(planOutboundDay(account, plan.schedule, await inputs(), plan.owned, NOW)).toMatchObject({ reopened: 1, schedule });
    expect(["calendar_sync_jobs", "notification_jobs", "external_blocks", "slot_locks", "reservations"].map((table) => count(current, table))).toEqual([0, 0, 0, 0, 0]);
  });

  it("shares ordinary closures with the web both ways and masks a later edit even on replay", async () => {
    const key = randomUUID();
    const { json } = await close({ key }), closureId = String(json.closureId);
    expect(await updateAdminClosure({ ...web(), closureId, request: { ...period, reason: "連絡 090-0000-0000" } })).toEqual({ ok: true, closureId });
    const edited = { ...json, closure: { ...closeBody, id: closureId, label: "連絡 [電話番号]" } };
    expect((await close({ key, end: jst("2027-01-08", "16:00"), label: "別" })).json).toEqual(edited);
    expect(await ask(current, "close", key)).toEqual({ ...edited, done: true });
    expect(await deleteAdminClosure({ ...web(), closureId })).toEqual({ ok: true, closureId });
    expect((await close({ key })).json).toEqual({ ...json, closure: null });
    expect(await ask(current, "close", key)).toEqual({ ...json, closure: null, done: true });
    expect(await close({ key, storeId: "other" })).toMatchObject({ status: 409, json: { error: "done" } });
    expect(await createAdminClosure({ ...web(), closureId: "web", request: { ...period, idempotencyKey: randomUUID() } })).toMatchObject({ ok: true });
    expect(await list()).toEqual([{ ...closeBody, id: "web", label: period.reason }]);
    expect((await reopen("web")).status).toBe(200);
    expect(await list()).toEqual([]);
    const audit = current.db.sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE target_id='web' ORDER BY rowid").all();
    expect(audit.map((row) => JSON.parse(String(row.metadata_json)).reason)).toEqual([period.reason, undefined]);
    expect(String(audit[1].metadata_json)).not.toContain(period.reason);
  });

  it.each(["{", null, "{}"])("allows web edits and deletion without logging reasons for a damaged creation audit (%s)", async (data) => {
    const key = randomUUID(), closureId = String((await close({ key, label: "private" })).json.closureId);
    current.db.sqlite.prepare("UPDATE audit_logs SET metadata_json = ? WHERE target_id = ?").run(data, closureId);
    off.add("closure");
    expect(await updateAdminClosure({ ...web(), closureId, request: period })).toEqual({ ok: true, closureId });
    expect(await deleteAdminClosure({ ...web(), closureId })).toEqual({ ok: true, closureId });
    const rows = current.db.sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE target_id = ? ORDER BY rowid").all(closureId);
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows.slice(1))).not.toContain("reason");
  });

  it("does not reuse a deleted closure's number when its creation audit cannot identify the shop", async () => {
    const key = randomUUID(), id = String((await close({ key })).json.closureId);
    expect((await reopen(id)).status).toBe(200);
    current.db.sqlite.exec("UPDATE audit_logs SET metadata_json = '{' WHERE action = 'settings.closures.create'");
    expect(await close({ key })).toMatchObject({ status: 409, json: { error: "done" } });
    expect(await list()).toEqual([]);
  });

  it("keeps app reasons out of web edits and deletions without changing web closure audits", async () => {
    const app = String((await close({ label: period.reason })).json.closureId);
    for (const closureId of [app, "web"]) {
      if (closureId === "web") {
        expect(await createAdminClosure({ ...web(), closureId, request: { ...period, idempotencyKey: randomUUID() } })).toMatchObject({ ok: true });
      }
      expect(await updateAdminClosure({ ...web(), closureId, request: { ...period, startsAt: jst("2027-01-08", "14:55") } })).toEqual({ ok: true, closureId });
      expect(await deleteAdminClosure({ ...web(), closureId })).toEqual({ ok: true, closureId });
      const rows = current.db.sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE target_id = ? ORDER BY rowid").all(closureId);
      const [created, edited, deleted] = rows.map((row) => JSON.parse(String(row.metadata_json)));
      expect([created.reason, edited.before.reason, edited.after.reason, deleted.before.reason])
        .toEqual(Array(4).fill(closureId === app ? undefined : period.reason));
    }
  });

  it("returns every blocking booking including just cleanup, on a race, without touching either lock or a message", async () => {
    const { shop, phone } = current, at = (time: string) => jst("2027-01-08", time);
    shop.book({ start: at("14:00"), minutes: 60, menus: ["menu-60", "menu-15"] });
    const other = shop.book({ start: START, minutes: 10, locks: false });
    current.db.sqlite.prepare(`INSERT INTO services (id, store_id, name, duration_minutes)
      SELECT 'other', store_id, 'Test', 10 FROM store_resources WHERE store_id != ? LIMIT 1`).run(closeBody.storeId);
    current.db.sqlite.prepare(`UPDATE reservations SET service_id = 'other', (store_id, resource_id) =
      (SELECT store_id, id FROM store_resources WHERE store_id = (SELECT store_id FROM services WHERE id = 'other') LIMIT 1)
      WHERE id = ?`).run(other);
    shop.book({ start: END, minutes: 15 });
    shop.book({ start: at("14:30"), minutes: 25, locks: false });
    for (const status of ["no_show", "completed", "cancelled_by_admin", "rejected", "expired"]) {
      shop.book({ start: START, minutes: 10, status, locks: false });
    }
    let before = "";
    beforeBatch(() => {
      shop.book({ start: at("15:05"), minutes: 15, status: "pending_approval", expires: START });
      before = records(current);
    });
    const { status, json } = await close();
    expect(records(current)).toBe(before);
    const all = (await phone.send("GET", "/desk")).json.bookings as { id: string; start: string }[];
    const bookings = all.filter(({ start }) => [at("14:00"), at("15:05")].includes(start));
    expect(bookings).toHaveLength(2);
    expect([status, json]).toEqual([409, { ok: false, error: "booked", bookings }]);
    for (const booking of bookings) expect((await phone.send("GET", `/bookings/${booking.id}`)).json.booking).toEqual(booking);
    expect((await close({ end: at("15:05") })).json).toEqual({ ok: false, error: "booked", bookings: [bookings[0]] });
    expect((await close({ start: at("15:05") })).json).toEqual({ ok: false, error: "booked", bookings: [bookings[1]] });
    expect((await close({ start: at("15:25") })).status).toBe(200);
  });

  it("returns Minimo bookings that arrive at commit, even without locks and alongside a local booking", async () => {
    const { shop, phone } = current, key = randomUUID();
    let before = "";
    beforeBatch(() => {
      shop.block("minimo", START, END, "非公開");
      before = records(current);
    });
    const result = await close({ key });
    const { blocks } = await desk(current);
    expect(blocks).toEqual([{ ...closeBody, id: expect.any(String), source: "minimo", label: "ミニモの予約" }]);
    expect([result.status, result.json]).toEqual([409, { ok: false, error: "booked", bookings: [], blocks }]);
    expect(records(current)).toBe(before);
    shop.book({ start: START, minutes: 10 });
    const { bookings } = (await phone.send("GET", "/desk")).json;
    expect((await close({ key })).json).toEqual({ ok: false, error: "booked", bookings, blocks });
  });

  it("refuses the slots held for a conflicting Minimo move while the block still has its old time", async () => {
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    current.shop.block("minimo", jst("2027-01-08", "12:00"), jst("2027-01-08", "13:00"));
    current.db.sqlite.prepare(`INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
      SELECT 'moved', store_id, resource_id, ?, 'external_block', id, 'confirmed' FROM external_blocks`).run(START);
    const { blocks } = await desk(current), before = records(current);
    const { status, json } = await close();
    expect([status, json]).toEqual([409, { ok: false, error: "booked", bookings: [], blocks }]);
    expect(records(current)).toBe(before);
    expect(capture).not.toHaveBeenCalled();
    expect((await close({ start: jst("2027-01-08", "14:55"), end: START })).status).toBe(200);
  });

  it("ignores cancelled, adjacent and other-shop Minimo bookings and non-booking blocks", async () => {
    const { shop, db } = current;
    shop.block("minimo", START, END);
    db.sqlite.exec("UPDATE external_blocks SET status = 'cancelled'");
    shop.block("minimo", START, END);
    db.sqlite.prepare(`UPDATE external_blocks SET (store_id, resource_id) =
      (SELECT store_id, id FROM store_resources WHERE store_id != ? LIMIT 1) WHERE status = 'active'`).run(closeBody.storeId);
    shop.block("minimo", jst("2027-01-08", "14:00"), START);
    shop.block("minimo", END, jst("2027-01-08", "16:00"));
    shop.block("google_calendar", START, END);
    shop.block("admin_block", START, END);
    expect((await close()).status).toBe(200);
  });

  it("applies the row limit only to the conflict lists it returns", async () => {
    for (let i = 0; i < 1001; i++) current.shop.book({ start: START, minutes: 10, locks: false });
    expect(await close()).toMatchObject({ status: 500, json: { error: "incomplete" } });
    current.db.sqlite.exec("UPDATE reservations SET status='cancelled_by_admin'");
    for (let i = 0; i < 1001; i++) current.shop.close(START, END, null);
    expect(await close()).toMatchObject({ status: 500, json: { error: "incomplete" } });
    const id = current.shop.book({ start: END, minutes: 10 });
    expect(await close({ end: jst("2027-01-08", "16:00") })).toMatchObject({ status: 409, json: { error: "booked", bookings: [{ id }] } });
    current.db.sqlite.exec("DELETE FROM store_closures");
    for (let i = 0; i < 1001; i++) current.shop.block("minimo", START, END);
    expect(await close()).toMatchObject({ status: 500, json: { error: "incomplete" } });
  });

  it("only retries the refused shop and recovers a lost reply for another", async () => {
    const stores = current.db.sqlite.prepare("SELECT id FROM stores ORDER BY id = ? DESC").all(closeBody.storeId);
    const requests = stores.map(({ id }) => ({ storeId: id, key: randomUUID() }));
    const [blocked] = requests.splice(0, 1);
    requests.splice(2, 0, blocked);
    const id = current.shop.book({ start: START, minutes: 10 });
    for (const body of requests) {
      const response = await close(body);
      if (body === blocked) expect(response).toMatchObject({ status: 409, json: { error: "booked" } });
      else expect(await ask(current, "close", body.key)).toMatchObject({ done: true, closure: { storeId: body.storeId } });
    }
    expect(await ask(current, "close", blocked.key)).toEqual({ ok: true, done: false });
    expect((await current.phone.send("POST", `/bookings/${id}/cancel`, { key: randomUUID(), version: 1 })).status).toBe(200);
    expect((await close(blocked)).status).toBe(200);
    expect(current.db.sqlite.prepare("SELECT DISTINCT store_id FROM store_closures").all()).toHaveLength(stores.length);
    expect(count(current, "store_closures")).toBe(stores.length);
    expect((await close()).json).toMatchObject({ error: "covered", closures: [closeBody] });
  });

  it("covers consecutive days across New Year and the lunch break up to the last displayed midnight", async () => {
    const start = jst("2026-12-31", "00:00"), end = jst("2027-01-08", "14:05");
    expect(await close({ start, end, label: " " + "字".repeat(500) })).toMatchObject({ status: 200, json: { closure: { start, end, label: "字".repeat(500) } } });
    expect((await desk(current)).hours.flatMap((day) => day.free)[0].start).toBe(end);
    expect((await close({ start: end, end: jst("2027-03-25", "00:00") })).status).toBe(200);
  });

  it("rejects full coverage by adjacent closures even when the last one just arrived", async () => {
    const middle = jst("2027-01-08", "15:15");
    current.shop.close(START, middle, "一");
    beforeBatch(() => { current.shop.close(middle, END, "二"); });
    const result = await close();
    expect([result.status, result.json]).toEqual([409, { ok: false, error: "covered", closures: await list() }]);
    expect([count(current, "store_closures"), count(current, "audit_logs"), count(current, "idempotency_keys")]).toEqual([2, 0, 0]);
    expect((await close({ end: middle })).json).toEqual({ ok: false, error: "covered", closures: [{ ...closeBody, end: middle, id: "c0", label: "一" }] });
    expect((await close({ start: middle })).json).toEqual({ ok: false, error: "covered", closures: [{ ...closeBody, start: middle, id: "c1", label: "二" }] });
  });

  it("checks nested closures in one pass instead of looking up coverage again at each end", async () => {
    const prepare = vi.spyOn(current.db, "prepare");
    current.shop.close(jst("2027-01-08", "14:00"), jst("2027-01-08", "14:30"), null);
    current.shop.close(START, jst("2027-01-08", "15:30"), null);
    current.shop.close(jst("2027-01-08", "15:05"), jst("2027-01-08", "15:10"), null);
    current.shop.close(jst("2027-01-08", "15:30"), END, null);
    current.shop.close(jst("2027-01-08", "16:00"), jst("2027-01-08", "16:30"), null);
    expect(await close()).toMatchObject({ status: 409, json: { error: "covered" } });
    const sql = prepare.mock.calls.find(([text]) => text.includes("INSERT INTO store_closures"))![0];
    const plan = current.db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
    expect(plan.filter(({ detail }) => /(?:SEARCH|SCAN) store_closures\b/.test(String(detail)))).toHaveLength(1);
  });

  it("allows partial coverage and leaves the other closures intact on cancellation", async () => {
    current.shop.close(START, jst("2027-01-08", "15:15"), null);
    current.shop.close(jst("2027-01-08", "15:20"), END, null);
    const before = await list(), { status, json } = await close();
    expect(status).toBe(200);
    expect((await close()).json.error).toBe("covered");
    expect((await reopen(String(json.closureId))).status).toBe(200);
    expect(await list()).toEqual(before);
  });
});

describe("closure guards", () => {
  const post = (body: Record<string, unknown> = {}, id?: string) =>
    current.phone.send("POST", id ? `/closures/${id}/cancel` : "/closures", { key: randomUUID(), ...(!id && closeBody), ...body });

  it("rejects bad fields, periods, shops and keys before writing anything", async () => {
    current.shop.close(START, END, null);
    const before = records(current);
    for (const body of [
      { key: "bad" }, { key: [randomUUID()] }, { key: undefined }, { storeIds: [] }, { storeId: ["shop"] }, { storeId: "unknown" },
      { start: END }, { start: "2027-02-30T01:00:00.000Z", end: jst("2027-03-03", "12:00") }, { end: undefined },
      { start: START.replace(".000", "") }, { end: END.replace(".000", "") }, { start: jst("2027-01-08", "15:01") },
      { end: jst("2027-01-08", "15:41") }, { start: jst("2026-12-23", "23:55") }, { end: jst("2027-03-25", "00:05") },
      { label: "字".repeat(501) }, { label: null }, { label: 2 }
    ]) expect(await post(body), JSON.stringify(body)).toMatchObject({ status: 400, json: { error: "invalid" } });
    expect(await post({ start: jst("2027-01-07", "11:55"), end: new Date(NOW).toISOString() })).toMatchObject({ status: 400, json: { error: "closed" } });
    for (const body of [{ key: "bad" }, { version: 1 }, { storeId: "other" }]) expect((await post(body, "c0")).status).toBe(400);
    expect((await post({}, "a".repeat(129))).status).toBe(400);
    expect(await post({}, "missing")).toMatchObject({ status: 409, json: { error: "done" } });
    expect(records(current)).toBe(before);
  });

  it.each([
    ["source = 'google_external_block'", "linked"], ["external_block_id = (SELECT id FROM external_blocks)", "linked"],
    ["store_id = (SELECT id FROM stores WHERE id != store_id LIMIT 1)", "changed"],
    ["starts_at = '2027-01-08T06:05:00.000Z'", "changed"], ["ends_at = '2027-01-08T07:00:00.000Z'", "changed"],
    ["reason = '変更 090-0000-1234'", "changed"], ["removed", "done"]
  ])("rechecks cancellation at commit after %s", async (change, error) => {
    current.shop.close(START, END, null);
    current.shop.block("admin_block", START, END);
    let before = "";
    beforeBatch(() => {
      current.db.sqlite.exec(change === "removed" ? "DELETE FROM store_closures" : `UPDATE store_closures SET ${change}`);
      before = records(current);
    });
    const result = await post({}, "c0");
    expect(result).toMatchObject({ status: 409, json: { error } });
    if (error === "changed") expect(result.json.closure).toEqual(((await current.phone.send("GET", "/desk")).json.closureList as unknown[])[0]);
    expect(records(current)).toBe(before);
    if (error === "linked") expect((await post({}, "c0")).json.error).toBe("linked");
  });

  it.each(["close", "reopen"])("checks shop permission and rate limits for %s", async (action) => {
    const id = action === "close" ? undefined : "c0";
    if (id) current.shop.close(START, END, null);
    const before = records(current);
    const permission = vi.spyOn(settings, "isAdminAllowedForStoreSettings").mockReturnValueOnce(false);
    expect(await post({}, id)).toMatchObject({ status: 403, json: { error: "forbidden" } });
    expect(permission).toHaveBeenCalledWith(expect.objectContaining({ id: admin.id }), closeBody.storeId);
    const hash = await hashRateLimitKey("admin_mutation", admin.id);
    const insert = current.db.sqlite.prepare("INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at) VALUES (?, 'admin_mutation', ?, ?)");
    for (let i = 0; i < 300; i++) insert.run(String(i), hash, new Date(NOW).toISOString());
    expect(await post({}, id)).toMatchObject({ status: 429, json: { error: "wait" } });
    expect(records(current)).toBe(before);
  });

  it.each([
    ["UPDATE app_devices SET stopped_at='2027-01-07T03:00:00.000Z'", 401, "stopped"],
    ["UPDATE admin_users SET active=0 WHERE id='operator'", 401, "stopped"],
    ["UPDATE admin_users SET role='owner' WHERE id='operator'", 401, "stopped"],
    ["UPDATE admin_users SET staff_member_id=(SELECT id FROM staff_members LIMIT 1) WHERE id='operator'", 403, "forbidden"]
  ] as const)("rechecks the closure writer at commit after %s", async (change, status, error) => {
    for (const id of [undefined, "c0"]) {
      if (id) {
        current = open();
        current.shop.close(START, END, null);
      }
      const before = records(current);
      beforeBatch(() => current.db.sqlite.exec(change));
      expect(await post({}, id)).toMatchObject({ status, json: { error } });
      expect(records(current)).toBe(before);
    }
  });

  it("reports a failure also when the look-up after it fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure"), down = new Error("D1_ERROR: Network connection lost.");
    vi.spyOn(current.phone.bindings.DB, "batch").mockRejectedValue(down);
    expect(await post()).toMatchObject({ status: 500, json: { error: "failed" } });
    expect(capture).toHaveBeenCalledExactlyOnceWith(down, { component: "app-api", op: "request_failed", helper: "close" });
  });

  it.each(["close", "reopen"])("rolls back %s for a missed or failing write at each step", async (action) => {
    const id = action === "close" ? undefined : "c0", { sqlite } = current.db;
    if (id) current.shop.close(START, END, null);
    const before = records(current), log = vi.spyOn(console, "error").mockImplementation(() => {});
    const capture = vi.spyOn(sentry, "captureBatchWriteFailure");
    for (const step of ["INSERT ON idempotency_keys", id ? "DELETE ON store_closures" : "INSERT ON store_closures", "INSERT ON audit_logs", "UPDATE ON idempotency_keys"]) {
      for (const failure of ["IGNORE", "ABORT, 'private'"]) {
        sqlite.exec(`CREATE TRIGGER miss BEFORE ${step} BEGIN SELECT RAISE(${failure}); END`);
        expect(await post({}, id), step).toMatchObject({ status: 500, json: { error: "failed" } });
        expect(capture).toHaveBeenCalledExactlyOnceWith(new Error("Closure write failed"), { component: "app-api", op: "request_failed", helper: action });
        expect(log).toHaveBeenCalledExactlyOnceWith(new Error("reservation_handled_failure"));
        capture.mockClear();
        log.mockClear();
        expect(records(current)).toBe(before);
        sqlite.exec("DROP TRIGGER miss");
      }
    }
  });

  it("uses the request clock, omits free text and keeps both receipts while the group is off", async () => {
    const createKey = randomUUID(), cancelKey = randomUUID(), now = new Date(NOW).toISOString();
    beforeBatch(() => { vi.setSystemTime(NOW + 60_000); });
    const { json } = await post({ key: createKey, label: "非公開" }), id = String(json.closureId);
    expect(current.db.sqlite.prepare("SELECT created_at FROM store_closures").get()).toEqual({ created_at: now });
    vi.setSystemTime(NOW);
    beforeBatch(() => { vi.setSystemTime(NOW + 60_000); });
    const result = await post({ key: cancelKey }, id);
    expect(result.status).toBe(200);
    const audits = current.db.sqlite.prepare("SELECT * FROM audit_logs ORDER BY rowid").all();
    expect(audits.map((row) => row.action)).toEqual(["settings.closures.create", "settings.closures.delete"]);
    for (const row of audits) {
      expect(row).toMatchObject({ created_at: now, actor_type: "staff", actor_id: admin.id, target_type: "store_closure", target_id: id });
      expect(JSON.parse(String(row.metadata_json))).toMatchObject({ deviceId: "device-1", closureId: id });
      expect(row.metadata_json).not.toContain("非公開");
    }
    const receipts = current.db.sqlite.prepare("SELECT * FROM idempotency_keys ORDER BY rowid").all();
    expect(receipts.map((row) => row.idempotency_key)).toEqual([`app:close:${createKey}`, `app:reopen:${cancelKey}`]);
    for (const row of receipts) expect(row).toMatchObject({ created_at: now, updated_at: now, expires_at: new Date(NOW + DAY).toISOString() });
    off.add("closure");
    const before = records(current);
    expect((await post()).status).toBe(404);
    expect((await post({}, id)).status).toBe(404);
    expect(await ask(current, "close", createKey)).toEqual({ ...json, done: true, closure: null });
    expect(await ask(current, "reopen", cancelKey)).toEqual({ ...result.json, done: true });
    expect(records(current)).toBe(before);
    expect((await hold(current)).status).toBe(200);
  });

  it.each(["close", "reopen"])("binds %s to its person, operation and target for exactly one day", async (action) => {
    const key = randomUUID(), id = action === "close" ? undefined : "c0", { sqlite } = current.db;
    if (id) current.shop.close(START, END, null);
    vi.setSystemTime(NOW + 321);
    const send = () => post({ key }, id), receipt = () => ask(current, action, key);
    const first = await send();
    expect(first.status).toBe(200);
    expect(await ask(current, id ? "close" : "reopen", key)).toEqual({ ok: true, done: false });
    expect(await post(id ? { key } : { key, storeId: "other" }, id && "other")).toMatchObject({ status: 409, json: { error: "done" } });
    for (const change of ["status='started'", "status='failed'", "target_type='customer'", "target_id=NULL", "target_id='other'", "request_hash='other'"]) {
      sqlite.exec(`SAVEPOINT original; UPDATE idempotency_keys SET ${change}`);
      expect(await receipt(), change).toEqual({ ok: true, done: false });
      expect((await send()).json.error, change).toBe(change === "status='started'" ? "running" : "done");
      sqlite.exec("ROLLBACK TO original; RELEASE original");
    }
    sqlite.exec("SAVEPOINT otherScope; UPDATE idempotency_keys SET scope='public_submit'");
    expect(await receipt()).toEqual({ ok: true, done: false });
    sqlite.exec("ROLLBACK TO otherScope; RELEASE otherScope");
    sqlite.exec("SAVEPOINT renamed");
    sqlite.prepare("UPDATE idempotency_keys SET idempotency_key = ?").run(`app:${id ? "close" : "reopen"}:${key}`);
    expect(await ask(current, id ? "close" : "reopen", key)).toEqual({ ok: true, done: false });
    sqlite.exec("ROLLBACK TO renamed; RELEASE renamed");
    const { phone, db } = current, other = anotherOperator(db);
    expect((await phone.send("GET", `/sent/${action}/${key}`, undefined, other)).json).toEqual({ ok: true, done: false });
    expect(await phone.send("POST", id ? `/closures/${id}/cancel` : "/closures", id ? { key } : { ...closeBody, key }, other))
      .toMatchObject({ status: 409, json: { error: "done" } });
    vi.setSystemTime(NOW + DAY + 320);
    expect((await send()).json).toEqual(first.json);
    expect(await receipt()).toEqual({ ...first.json, done: true });
    vi.setSystemTime(NOW + DAY + 321);
    expect(await receipt()).toEqual({ ok: true, done: false });
    if (!id) expect((await post({ key, start: END, end: jst("2027-01-08", "16:00") })).status).toBe(200);
  });

  it("keeps exactly one result when two different numbers close or reopen the same time", async () => {
    for (const action of ["close", "reopen"]) {
      const id = action === "close" ? undefined : String(current.db.sqlite.prepare("SELECT id FROM store_closures").get()!.id);
      const key = randomUUID();
      let first;
      beforeBatch(async () => { first = (await post({}, id)).status; });
      const second = await post({ key }, id);
      expect([first, second.status, second.json.error]).toEqual([200, 409, id ? "done" : "covered"]);
      expect(await ask(current, action, key)).toEqual({ ok: true, done: false });
    }
    expect([count(current, "store_closures"), count(current, "audit_logs"), count(current, "idempotency_keys")]).toEqual([0, 2, 2]);
  });

  it("preserves a number still live at commit and distinguishes read errors from missing results", async () => {
    const key = randomUUID(), { db } = current;
    beforeBatch(() => {
      db.sqlite.prepare(`INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
        VALUES ('live', 'admin_action', ?, 'started', '2027-01-07T03:00:00.001Z')`).run(`app:close:${key}`);
    });
    expect(await post({ key })).toMatchObject({ status: 503, json: { error: "running" } });
    expect(count(current, "store_closures")).toBe(0);
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM idempotency_keys")) throw new Error("read failed");
      return prepare(sql);
    });
    expect(await ask(current, "close", key)).toEqual({ ok: false, error: "failed" });
    expect(await post({ key })).toMatchObject({ status: 500, json: { error: "failed" } });
  });
});

describe("weekday hours", () => {
  const { storeId } = closeBody, path = `/stores/${storeId}/hours`, date = "2027-01-08";
  const morning = { opensAt: "10:00", closesAt: "13:00", closed: false };
  const afternoon = { opensAt: "14:00", closesAt: "19:00", closed: false };
  const set = { ...afternoon, opensAt: "15:00", closesAt: "17:00" };
  const body = { weekday: 5, was: [afternoon], set };
  const read = (fields: unknown = { date }) => current.phone.send("POST", path + "/read", fields);
  const post = (fields = {}) => current.phone.send("POST", path, { key: randomUUID(), ...body, ...fields });
  const hours = () => current.db.sqlite.prepare("SELECT * FROM store_business_hours ORDER BY id").all();
  const state = () => [hours(), records(current)];
  beforeEach(() => { current.db.sqlite.exec("DELETE FROM store_business_hours WHERE id='a5'"); });

  it("reads every window, only this shop's overlapping day closures, and no date override", async () => {
    const { shop, db } = current;
    shop.close(jst(date, "00:00"), START, "test@example.invalid");
    shop.close(jst("2027-01-07", "16:00"), jst(date, "00:00"), null);
    shop.close(jst("2027-01-09", "00:00"), jst("2027-01-09", "12:00"), null);
    shop.close(START, END, null);
    db.sqlite.exec("UPDATE store_closures SET store_id=(SELECT id FROM stores WHERE id!=store_id LIMIT 1) WHERE id='c3'");
    db.sqlite.exec("UPDATE store_business_hours SET active=0 WHERE id='b1'");
    const before = state(), { status, headers, json } = await read(), both = [morning, afternoon];
    expect(status).toBe(200);
    expect(headers.get("Cache-Control")).toContain("no-store");
    expect(json).toEqual({ ok: true, week: [both, [morning, { ...afternoon, closed: true }], both, [], both, [afternoon], both],
      override: null, closures: [{ id: "c0", storeId, start: jst(date, "00:00"), end: START, label: "[メール]" }] });
    expect(state()).toEqual(before);
    for (let i = 0; i < 1000; i++) shop.close(START, END, null);
    expect(await read()).toMatchObject({ status: 500, json: { error: "incomplete" } });
  });

  it("changes one weekday without touching matching windows on other days or at another store", async () => {
    current.db.sqlite.prepare(`INSERT INTO store_business_hours (id, store_id, weekday, opens_at, closes_at)
      SELECT 'other', id, 5, '14:00', '19:00' FROM stores WHERE id != ? LIMIT 1`).run(storeId);
    current.db.sqlite.exec("DELETE FROM store_business_hours WHERE id='a4'");
    const untouched = () => hours().filter((h) => h.id !== "b5");
    const others = untouched();
    expect(await post()).toMatchObject({ status: 200, json: { ok: true, storeId, weekday: 5, current: [set] } });
    expect(untouched()).toEqual(others);
    const closed = { ...morning, closed: true };
    current.db.sqlite.exec("UPDATE store_business_hours SET weekday=3 WHERE id='other'");
    expect((await post({ weekday: 3, was: [], set: closed })).json.current).toEqual([closed]);
  });

  it("keeps the original times when closed and inserts a missing day", async () => {
    expect((await post()).status).toBe(200);
    const closed = { ...set, closed: true };
    expect((await post({ was: [set], set: { ...morning, closed: true } })).json.current).toEqual([closed]);
    expect(await frees(current)).toBe(false);
    expect((await post({ was: [closed], set: afternoon })).json.current).toEqual([afternoon]);
    expect(await frees(current)).toBe(true);
    expect((await post({ weekday: 3, was: [], set: morning })).json.current).toEqual([morning]);
    expect(((await read()).json.week as unknown[])[3]).toEqual([morning]);
    expect([count(current, "calendar_sync_jobs"), count(current, "notification_jobs")]).toEqual([0, 0]);
  });

  it("rejects malformed dates, IDs, keys and windows, including unknown and date-specific fields", async () => {
    const before = state();
    for (const fields of [{}, { date: [date] }, { date: "2027-02-29" }, { date, extra: true }]) {
      expect(await read(fields)).toMatchObject({ status: 400, json: { error: "invalid" } });
    }
    for (const [id, status] of [["unknown", 404], ["x".repeat(129), 400]] as const) {
      for (const [suffix, fields] of [["/read", { date }], ["", { key: randomUUID(), ...body }]] as const) {
        expect(await current.phone.send("POST", `/stores/${id}/hours${suffix}`, fields))
          .toMatchObject({ status, json: { error: status === 404 ? "gone" : "invalid" } });
      }
    }
    for (const fields of [
      { date }, { force: true }, { key: "bad" }, { key: [randomUUID()] }, { key: undefined },
      { weekday: "5" }, { weekday: 1.5 }, { weekday: -1 }, { weekday: 7 }, { weekday: undefined },
      { was: afternoon }, { was: null }, { was: [null] }, { was: [{ ...afternoon, weekday: 5 }] },
      { was: [{ ...afternoon, opensAt: "14:60" }] }, { set: null }, { set: [set] }, { set: { ...set, extra: "x" } },
      { set: { ...set, closed: 1 } }, { set: { ...set, opensAt: "09:0" } }, { set: { ...set, closesAt: "24:00" } },
      { set: { ...set, opensAt: ["09:00"] } }, { set: { ...set, closesAt: ["18:00"] } },
      { set: { ...set, opensAt: set.closesAt } }, { set: { ...set, opensAt: "20:00", closed: true } }
    ]) expect(await post(fields), JSON.stringify(fields)).toMatchObject({ status: 400, json: { error: "invalid" } });
    expect(state()).toEqual(before);
  });

  it("checks all old fields, absence and multiple windows at commit, even with another weekday split", async () => {
    for (const [sql, expected] of [
      ["UPDATE store_business_hours SET opens_at='14:10' WHERE id='b5'", [{ ...afternoon, opensAt: "14:10" }]],
      ["UPDATE store_business_hours SET closes_at='19:10' WHERE id='b5'", [{ ...afternoon, closesAt: "19:10" }]],
      ["UPDATE store_business_hours SET active=0 WHERE id='b5'", [{ ...afternoon, closed: true }]],
      ["DELETE FROM store_business_hours WHERE weekday=5", []],
      ["INSERT INTO store_business_hours SELECT 'new',store_id,5,opens_at,closes_at,active FROM store_business_hours WHERE id='a1'", [morning, afternoon]]
    ] as const) {
      current = open();
      current.db.sqlite.exec("DELETE FROM store_business_hours WHERE id='a5'");
      beforeBatch(() => current.db.sqlite.exec(sql));
      expect(await post()).toMatchObject({ status: 409, json: { error: expected.length > 1 ? "multiple" : "changed", current: expected } });
      expect((await read()).json.week).toHaveProperty("5", expected);
    }
    expect((await post({ weekday: 2, was: [morning, afternoon] })).json.error).toBe("multiple");
    current.db.sqlite.exec("DELETE FROM store_business_hours WHERE id='new'");
    for (const was of [[], [afternoon, morning]]) expect((await post({ was })).json).toEqual({ ok: false, error: "changed", current: [afternoon] });
    expect([count(current, "audit_logs"), count(current, "idempotency_keys")]).toEqual([0, 0]);
  });

  it("returns newly displaced pending, confirmed cleanup and Minimo beyond the desk, even when they arrive at commit", async () => {
    const { shop, phone } = current, at = (clock: string) => jst("2027-06-04", clock);
    const first = shop.book({ start: at("14:55"), minutes: 15, status: "pending_approval", expires: START });
    const second = shop.book({ start: at("16:00"), minutes: 60, menus: ["menu-60"] });
    let before;
    beforeBatch(() => {
      shop.block("minimo", at("17:00"), at("19:00"), "private");
      before = state();
    });
    const { status, json } = await post();
    const bookings = await Promise.all([first, second].map(async (id) => (await phone.send("GET", `/bookings/${id}`)).json.booking));
    expect([status, json]).toEqual([409, { ok: false, error: "booked", bookings, blocks: [
      { id: expect.any(String), storeId, start: at("17:00"), end: at("19:00"), source: "minimo", label: "ミニモの予約" }
    ] }]);
    expect(state()).toEqual(before);
  });

  it.each(["pending_approval", "confirmed", "minimo"])("blocks %s on its own at commit, including just cleanup", async (status) => {
    const { shop } = current;
    beforeBatch(() => {
      if (status === "minimo") shop.block("minimo", START, END);
      else shop.book({ status, start: jst(date, "16:00"), minutes: 60, expires: START });
    });
    const change = status === "minimo" ? { ...afternoon, closed: true } : set;
    expect(await post({ set: change })).toMatchObject({ status: 409, json: { error: "booked" } });
    expect([count(current, "audit_logs"), count(current, "idempotency_keys")]).toEqual([0, 0]);
  });

  it("checks Friday in the store's timezone, including a booking and a block that arrive at commit", async () => {
    const { shop, db } = current;
    db.sqlite.exec("UPDATE stores SET timezone='UTC'");
    shop.book({ start: START, minutes: 60 });
    const start = "2027-01-08T17:00:00.000Z", end = "2027-01-08T18:05:00.000Z";
    let before;
    beforeBatch(() => {
      shop.book({ start, minutes: 60 });
      shop.block("minimo", end, "2027-01-08T19:00:00.000Z");
      before = state();
    });
    expect(await post()).toMatchObject({ status: 409, json: {
      error: "booked", bookings: [{ start, release: end }], blocks: [{ start: end }]
    } });
    expect(state()).toEqual(before);
    expect((await post({ set: { ...afternoon, opensAt: "16:00" } })).status).toBe(200);
  });

  it("uses each booking's local offset, including summer time beyond the desk", async () => {
    current.db.sqlite.exec("UPDATE stores SET timezone='America/New_York'");
    const start = "2027-06-04T20:00:00.000Z";
    current.shop.book({ start, minutes: 60 });
    current.shop.book({ start: "2027-01-08T20:00:00.000Z", minutes: 60 });
    expect(await post()).toMatchObject({ status: 409, json: { error: "booked", bookings: [{ start }] } });
  });

  it("rechecks a harmless arrival and refuses an interval moved into the shortened part", async () => {
    const { shop, db } = current;
    db.sqlite.exec("UPDATE stores SET timezone='UTC'");
    const start = "2027-01-08T15:00:00.000Z";
    beforeBatch(() => { shop.book({ start, minutes: 55 }); });
    expect((await post()).status).toBe(200);
    beforeBatch(() => db.sqlite.exec("UPDATE reservations SET end_at='2027-01-08T16:30:00.000Z'"));
    expect(await post({ was: [set], set: { ...set, closesAt: "16:00" } }))
      .toMatchObject({ status: 409, json: { error: "booked", bookings: [{ start }] } });
    expect([count(current, "audit_logs"), count(current, "idempotency_keys")]).toEqual([1, 1]);
  });

  it("does not reuse a check after the store's timezone changes", async () => {
    current.shop.book({ start: "2027-01-08T17:00:00.000Z", minutes: 60 });
    const before = state();
    beforeBatch(() => current.db.sqlite.exec("UPDATE stores SET timezone='UTC'"));
    expect(await post()).toMatchObject({ status: 409, json: { error: "changed", current: [afternoon] } });
    expect(state()).toEqual(before);
  });

  it("leaves the key usable if new intervals arrive at both attempts", async () => {
    const { shop, db } = current, key = randomUUID(), batch = db.batch.bind(db);
    const spy = vi.spyOn(db, "batch");
    for (const time of ["15:00", "16:00"]) spy.mockImplementationOnce(async (statements) => {
      shop.book({ start: jst(date, time), minutes: 15 });
      return batch(statements);
    });
    expect(await post({ key })).toMatchObject({ status: 500, json: { error: "failed" } });
    expect([count(current, "audit_logs"), count(current, "idempotency_keys")]).toEqual([0, 0]);
    expect((await post({ key })).status).toBe(200);
  });

  it("ignores past, unrelated, already outside and boundary intervals and checks the new opening time in Japan", async () => {
    const { shop, db } = current, at = (time: string) => jst(date, time);
    for (const status of ["no_show", "completed", "cancelled_by_admin", "rejected", "expired"]) {
      shop.book({ status, start: at("14:00"), minutes: 20, locks: false });
    }
    shop.block("minimo", at("14:00"), START);
    db.sqlite.exec("UPDATE external_blocks SET status='cancelled'");
    shop.block("minimo", at("14:00"), START);
    db.sqlite.exec("UPDATE external_blocks SET (store_id, resource_id)=(SELECT store_id,id FROM store_resources WHERE store_id!=external_blocks.store_id LIMIT 1) WHERE status='active'");
    shop.block("google_calendar", at("14:00"), START);
    shop.block("admin_block", at("14:00"), START);
    shop.block("minimo", at("14:30"), jst("2027-01-09", "00:30"));
    const other = shop.book({ start: at("14:00"), minutes: 10, locks: false });
    db.sqlite.prepare(`INSERT INTO services (id, store_id, name, duration_minutes)
      SELECT 'other', store_id, 'Other', 10 FROM store_resources WHERE store_id != ? LIMIT 1`).run(storeId);
    db.sqlite.prepare(`UPDATE reservations SET service_id='other', (store_id, resource_id)=
      (SELECT store_id, id FROM store_resources WHERE store_id=(SELECT store_id FROM services WHERE id='other') LIMIT 1) WHERE id=?`).run(other);
    shop.book({ start: jst("2027-01-01", "14:00"), minutes: 60 });
    shop.block("minimo", jst("2027-01-01", "17:00"), jst("2027-01-01", "18:00"));
    shop.book({ start: jst("2027-01-09", "14:00"), minutes: 60 });
    const previouslyOutside = shop.book({ start: at("13:55"), minutes: 10 });
    shop.book({ start: at("18:00"), minutes: 60 });
    shop.book({ start: START, minutes: 115 });
    expect((await post()).status).toBe(200);
    const early = { ...set, opensAt: "06:00" };
    expect((await post({ was: [set], set: early })).status).toBe(200);
    const id = shop.book({ start: at("06:00"), minutes: 30 });
    expect(await post({ was: [early] })).toMatchObject({ status: 409, json: { error: "booked", bookings: [{ id }, { id: previouslyOutside }] } });
  });

  it("reopens a closed day without displacing a block already outside business hours", async () => {
    const closed = { ...afternoon, closed: true };
    expect((await post({ set: closed })).status).toBe(200);
    current.shop.block("minimo", jst(date, "14:00"), START);
    expect((await post({ was: [closed] })).status).toBe(200);
  });

  it("checks store permission and the write rate limit, leaving reads open", async () => {
    const before = state();
    vi.spyOn(settings, "isAdminAllowedForStoreSettings").mockReturnValueOnce(false);
    expect(await post()).toMatchObject({ status: 403, json: { error: "forbidden" } });
    const hash = await hashRateLimitKey("admin_mutation", admin.id);
    const insert = current.db.sqlite.prepare("INSERT INTO rate_limit_events (id, action, rate_limit_key, occurred_at) VALUES (?, 'admin_mutation', ?, ?)");
    for (let i = 0; i < 300; i++) insert.run(String(i), hash, new Date(NOW).toISOString());
    expect(await post()).toMatchObject({ status: 429, json: { error: "wait" } });
    expect((await read()).status).toBe(200);
    expect(state()).toEqual(before);
  });

  it.each([
    ["UPDATE app_devices SET stopped_at='2027-01-07T03:00:00.000Z'", 401, "stopped"],
    ["UPDATE admin_users SET active=0", 401, "stopped"],
    ["UPDATE admin_users SET role='owner'", 401, "stopped"],
    ["UPDATE admin_users SET staff_member_id=(SELECT id FROM staff_members LIMIT 1)", 403, "forbidden"]
  ] as const)("rechecks the hours writer in the batch after %s", async (sql, status, error) => {
    const before = state();
    beforeBatch(() => current.db.sqlite.exec(sql));
    expect(await post()).toMatchObject({ status, json: { error } });
    expect(state()).toEqual(before);
  });

  it("aborts on the first missed write and rolls back each failed step", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = state(), { sqlite } = current.db;
    for (const step of ["INSERT ON idempotency_keys", "UPDATE ON store_business_hours", "INSERT ON store_business_hours", "INSERT ON audit_logs", "UPDATE ON idempotency_keys"]) {
      for (const failure of ["IGNORE", "ABORT, 'private'"]) {
        sqlite.exec(`CREATE TRIGGER miss BEFORE ${step} BEGIN SELECT RAISE(${failure}); END`);
        expect(await post(step === "INSERT ON store_business_hours" ? { weekday: 3, was: [] } : {}), step)
          .toMatchObject({ status: 500, json: { error: "failed" } });
        if (failure !== "IGNORE") expect(log).toHaveBeenLastCalledWith("[app-api] hours write failed", { error: "private" });
        if (step === "INSERT ON idempotency_keys") {
          expect(await post({ weekday: 3, was: [] })).toMatchObject({ status: 500, json: { error: "failed" } });
        }
        expect(state()).toEqual(before);
        sqlite.exec("DROP TRIGGER miss");
      }
    }
  });

  it("answers a lost reply with the current hours for exactly one day, even after switching off", async () => {
    const { db, phone } = current, { sqlite } = db, key = randomUUID(), at = NOW + 456;
    const other = anotherOperator(db);
    vi.setSystemTime(at);
    const lookup = settings.storeExists;
    vi.spyOn(settings, "storeExists").mockImplementationOnce((database, id) => {
      vi.setSystemTime(at + 60_000);
      return lookup(database, id);
    });
    const batch = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      await batch(statements);
      throw new Error("reply lost");
    });
    const reply = { ok: true, storeId, weekday: 5, current: [set] };
    expect((await post({ key })).json).toEqual(reply);
    const now = new Date(at).toISOString();
    expect(sqlite.prepare("SELECT * FROM idempotency_keys").get()).toMatchObject({
      scope: "admin_action", idempotency_key: `app:hours:${key}`, created_at: now, updated_at: now, expires_at: new Date(at + DAY).toISOString()
    });
    const audit = sqlite.prepare("SELECT * FROM audit_logs").get()!;
    expect(audit).toMatchObject({ actor_type: "staff", actor_id: admin.id, action: "business_hours.update", created_at: now, target_type: "store", target_id: storeId });
    expect(JSON.parse(String(audit.metadata_json))).toEqual({
      before: [{ ...afternoon, weekday: 5 }], after: [{ ...set, weekday: 5 }], adminRole: admin.role, deviceId: "device-1"
    });
    const before = state();
    const batches = vi.spyOn(db, "batch");
    expect((await post({ key, set: morning })).json).toEqual(reply);
    expect(batches).toHaveBeenCalledTimes(1);
    expect((await post({ key, weekday: 4 })).json.error).toBe("done");
    expect((await phone.send("POST", "/stores/other/hours", { ...body, key })).json.error).toBe("done");
    expect((await phone.send("POST", path, { ...body, key }, other)).json.error).toBe("done");
    expect((await phone.send("GET", `/sent/hours/${key}`, undefined, other)).json).toEqual({ ok: true, done: false });
    expect(await ask(current, "close", key)).toEqual({ ok: true, done: false });
    expect(state()).toEqual(before);
    for (const change of ["status='failed'", "target_type='store_closure'", "target_id=NULL", "target_id='other:5'", "request_hash='other'"]) {
      sqlite.exec(`SAVEPOINT original; UPDATE idempotency_keys SET ${change}`);
      expect(await ask(current, "hours", key)).toEqual({ ok: true, done: false });
      expect((await post({ key })).json.error).toBe("done");
      sqlite.exec("ROLLBACK TO original; RELEASE original");
    }
    sqlite.exec("UPDATE store_business_hours SET active=0 WHERE weekday=5");
    vi.setSystemTime(at + DAY - 1);
    const latest = { ...reply, current: [{ ...set, closed: true }] };
    expect((await post({ key })).json).toEqual(latest);
    off.add("hours");
    const saved = state();
    expect((await read()).status).toBe(404);
    expect((await post()).status).toBe(404);
    expect((await phone.send("GET", "/desk")).json).toMatchObject({ canSetHours: false, stats: true });
    expect(await ask(current, "hours", key)).toEqual({ ...latest, done: true });
    expect(state()).toEqual(saved);
    vi.setSystemTime(at + DAY);
    expect(await ask(current, "hours", key)).toEqual({ ok: true, done: false });
    off.delete("hours");
    expect((await post({ key, was: latest.current })).status).toBe(200);
  });

  it("replays concurrent claims, protects an in-flight number and lets only one editor win", async () => {
    const { db, phone } = current, other = anotherOperator(db), key = randomUUID();
    beforeBatch(async () => { expect((await post({ key })).status).toBe(200); });
    expect(await post({ key })).toMatchObject({ status: 200, json: { current: [set] } });
    const next = { ...body, was: [set], set: afternoon };
    const results = await Promise.all([post(next), phone.send("POST", path, { ...next, key: randomUUID() }, other)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.json.error).toBe("changed");
    expect([count(current, "audit_logs"), count(current, "idempotency_keys")]).toEqual([2, 2]);
    const live = randomUUID();
    beforeBatch(() => {
      db.sqlite.prepare(`INSERT INTO idempotency_keys (id,scope,idempotency_key,status,expires_at)
        VALUES ('live','admin_action',?,'started','2027-01-07T03:00:00.001Z')`).run(`app:hours:${live}`);
    });
    expect(await post({ key: live })).toMatchObject({ status: 503, json: { error: "running" } });
    expect(await ask(current, "hours", live)).toEqual({ ok: true, done: false });
  });

  it("refuses an incomplete conflict list and keeps read failures distinct from unfinished writes", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const key = randomUUID(), { db } = current;
    for (let i = 0; i < 1001; i++) current.shop.block("minimo", jst(date, "14:00"), START);
    expect(await post({ key })).toMatchObject({ status: 500, json: { error: "incomplete" } });
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("FROM idempotency_keys") || sql.includes("FROM store_business_hours")) throw new Error("private");
      return prepare(sql);
    });
    expect((await read()).json).toEqual({ ok: false, error: "failed" });
    expect(log).toHaveBeenLastCalledWith("[app-api] hours read failed", { error: "private" });
    expect((await post({ key })).json).toEqual({ ok: false, error: "failed" });
    expect(log).toHaveBeenLastCalledWith("[app-api] setting hours failed", { error: "private" });
    expect(await ask(current, "hours", key)).toEqual({ ok: false, error: "failed" });
  });
});
