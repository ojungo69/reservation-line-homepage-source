import { expect, it, onTestFinished } from "vitest";
import { readMinimoEvents } from "../src/minimo/events";
import { runMinimoSync } from "../src/minimo/sync";
import { addForeignMinimoLock, createMinimoFixture } from "./helpers/minimo";
import { createMigratedSqliteD1 } from "./helpers/sqlite-d1";

const now = Date.parse("2026-09-30T00:00:00Z");
const HOUR = 60 * 60_000;

function fixture() {
  const db = createMigratedSqliteD1();
  onTestFinished(() => db.sqlite.close());
  const add = (id: string, action: string, metadata: string | null, createdAt: string) => db.sqlite.prepare(`INSERT INTO audit_logs
    (id, actor_type, action, target_type, target_id, metadata_json, created_at) VALUES (?, 'system', ?, 'store', 'kyoto', ?, ?)`)
    .run(id, action, metadata, createdAt);
  return { add, read: () => readMinimoEvents(db as unknown as D1Database, now) };
}

const ago = (ms: number) => new Date(now - ms).toISOString();
const taken = (startAt?: string, reason = "slot_conflict") => JSON.stringify({ reason, external_id: "private-booking", start_at: startAt });
const accepted = (closed: number, opened: number) => JSON.stringify({ date: "2026-10-01", closed, opened });
const start = "2026-10-01T04:00:00.000Z";

it("lists the last 48 hours, oldest first, with times and counts only", async () => {
  const { add, read } = fixture();
  add("1".repeat(64), "minimo_sync_conflict", taken(start), ago(48 * HOUR + 1000));
  add("4".repeat(64), "minimo_sync_accept", accepted(3, 0), ago(HOUR));
  // The column's own default has no "T": as text, this day would sort before every ISO time of the same date.
  add("3".repeat(64), "minimo_sync_accept", accepted(0, 1), "2026-09-28 00:00:01");
  add("2".repeat(64), "minimo_sync_conflict", taken(start), ago(48 * HOUR));
  add("5".repeat(64), "minimo_sync_conflict", taken(start, "store_closed"), ago(47 * HOUR + 1000));
  expect(await read()).toEqual([
    { id: "2".repeat(16), storeId: "kyoto", kind: "taken", startAt: start },
    { id: "3".repeat(16), storeId: "kyoto", kind: "accepted", date: "2026-10-01", closed: 0, opened: 1 },
    { id: "5".repeat(16), storeId: "kyoto", kind: "closed", startAt: start },
    { id: "4".repeat(16), storeId: "kyoto", kind: "accepted", date: "2026-10-01", closed: 3, opened: 0 }
  ]);
});

it("leaves out what nobody has to hear of", async () => {
  const { add, read } = fixture();
  // A hold of an older version that ended without a change, an overlap that it recorded without a time, a configuration
  // to review, a booking covered by its hand-made copy, a settlement, and somebody else's row that is no JSON.
  const rows: [string, string | null][] = [["minimo_sync_accept", accepted(0, 0)], ["minimo_sync_conflict", taken()],
    ["minimo_sync_conflict", taken(start, "mapping_changed")], ["minimo_sync_conflict", taken(start, "mirror_covered")],
    ["minimo_sync_settle", JSON.stringify({ date: "2026-10-01", status: "verified" })], ["settings_updated", "not JSON"], ["settings_updated", null]];
  rows.forEach(([action, metadata], index) => add(`row-${index}`, action, metadata, ago(HOUR)));
  expect(await read()).toEqual([]);
});

it("keeps the newest, in an answer of less than 16 KiB", async () => {
  const { add, read } = fixture();
  for (let index = 0; index < 140; index += 1) {
    add(`${String(index).padStart(3, "0")}-${"x".repeat(60)}`, "minimo_sync_conflict", taken(start), ago((140 - index) * 60_000));
  }
  const events = await read();
  expect(events.map((event) => event.id.slice(0, 3))).toEqual(Array.from({ length: 128 }, (_, index) => String(index + 12).padStart(3, "0")));
  expect(new TextEncoder().encode(JSON.stringify({ events })).length).toBeLessThan(16_384);
});

it("reads what the synchronization itself records", async () => {
  const f = createMinimoFixture("apply");
  onTestFinished(() => f.db.sqlite.close());
  f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
  const db = f.db as unknown as D1Database;
  // A booking comes from Minimo for 10:00, where the store has one of its own.
  addForeignMinimoLock(f.db.sqlite, "own", "kyoto", f.accounts[0].staff[0].resourceId, "2026-09-29T01:00:00.000Z");
  await runMinimoSync({ ...f, db });
  // The database's own clock stamps both rows.
  f.db.sqlite.exec("UPDATE audit_logs SET created_at = datetime('now', '-31 minutes')");
  f.remote.set("salon-kyoto:2026-09-29", ["2026-09-29 16:00:00", "2026-09-29 18:00:00"]);
  f.advance(31 * 60_000);
  await runMinimoSync({ ...f, db });
  expect(await readMinimoEvents(db)).toEqual([
    { id: expect.stringMatching(/^[0-9a-f]{16}$/) as string, storeId: "kyoto", kind: "taken", startAt: "2026-09-29T01:00:00.000Z" },
    { id: expect.stringMatching(/^[0-9a-f-]{16}$/) as string, storeId: "kyoto", kind: "accepted", date: "2026-09-29", closed: 0, opened: 1 }
  ]);
});
