import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { classifyReservationWriteError } from "../src/reservations/write-error";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/016-db-consistency. The node:sqlite tests cannot show that D1 accepts the trigger SQL,
// that env.DB.batch fails as a whole, or that the message reaches the Worker.
const MISMATCH = /reservation_primary_service_mismatch/;

// File-level, so either describe can run alone (vitest -t) and still find the
// migrated schema and these fixtures.
beforeAll(async () => {
  for (const name of Object.keys(hotPathMigrations).sort()) {
    const statements = migrationStatements(hotPathMigrations[name]);
    await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO stores (id, name, timezone) VALUES ('menu-guard-store', 'Fixture', 'Asia/Tokyo')"),
    env.DB.prepare("INSERT INTO store_resources (id, store_id, name) VALUES ('menu-guard-resource', 'menu-guard-store', 'Fixture')"),
    env.DB.prepare("INSERT INTO services (id, store_id, name, duration_minutes) VALUES ('menu-guard-a', 'menu-guard-store', 'A', 60)"),
    env.DB.prepare("INSERT INTO services (id, store_id, name, duration_minutes) VALUES ('menu-guard-b', 'menu-guard-store', 'B', 30)"),
    env.DB.prepare("INSERT INTO customers (id, display_name) VALUES ('menu-guard-customer', 'Fixture')")
  ]);
});

describe("reservation primary menu guard on D1", () => {
  const db = () => env.DB;
  const reservation = (id: string, serviceId: string) => db().prepare(`
    INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id,
      source, status, start_at, end_at, duration_minutes)
    VALUES (?, ?, 'menu-guard-store', ?, 'menu-guard-customer', 'menu-guard-resource', 'admin', 'confirmed',
      '2027-01-10T01:00:00.000Z', '2027-01-10T02:00:00.000Z', 60)
  `).bind(id, `${id}-key`, serviceId);
  const menu = (id: string, serviceId: string, order: number) => db().prepare(`
    INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
    VALUES (?, ?, ?, 'Snapshot', 30)
  `).bind(id, serviceId, order);
  const rejection = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error("expected the D1 write to fail");
  };

  it("fails the whole batch when the first menu differs, and leaves no reservation", async () => {
    const error = await rejection(() => env.DB.batch([reservation("menu-insert", "menu-guard-a"), menu("menu-insert", "menu-guard-b", 0)]));
    expect(String(error)).toMatch(MISMATCH);
    expect(classifyReservationWriteError(error)).toBeNull();
    await expect(db().prepare("SELECT id FROM reservations WHERE id = 'menu-insert'").first()).resolves.toBeNull();
  });

  it("fails an update that makes the first menu differ", async () => {
    await env.DB.batch([reservation("menu-update", "menu-guard-a"), menu("menu-update", "menu-guard-a", 0)]);
    const error = await rejection(() => db().prepare(
      "UPDATE reservation_services SET service_id = 'menu-guard-b' WHERE reservation_id = 'menu-update' AND display_order = 0"
    ).run());
    expect(String(error)).toMatch(MISMATCH);
    expect(classifyReservationWriteError(error)).toBeNull();
    await expect(db().prepare("SELECT service_id FROM reservation_services WHERE reservation_id = 'menu-update'").first())
      .resolves.toEqual({ service_id: "menu-guard-a" });
  });

  it("accepts a matching first menu with a later one", async () => {
    await env.DB.batch([reservation("menu-ok", "menu-guard-a"), menu("menu-ok", "menu-guard-b", 1), menu("menu-ok", "menu-guard-a", 0)]);
    await expect(db().prepare("SELECT COUNT(*) AS n FROM reservation_services WHERE reservation_id = 'menu-ok'").first())
      .resolves.toEqual({ n: 2 });
  });

  // Last, and the guard comes back in finally: every test in this file shares one database.
  it("is undone on D1 by the two DROP TRIGGER statements without changing any row", async () => {
    // The same two statements as the rollback in test/migration-reservation-primary-service.test.ts.
    await env.DB.batch([reservation("menu-rollback", "menu-guard-a"), menu("menu-rollback", "menu-guard-a", 0)]);
    const rows = async () => (await db().prepare(
      "SELECT reservation_id, service_id, display_order FROM reservation_services ORDER BY reservation_id, display_order"
    ).all()).results;
    const guards = async () => (await db().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_reservation_services_primary_%'"
    ).all()).results;
    const before = await rows();
    try {
      await env.DB.batch([
        db().prepare("DROP TRIGGER IF EXISTS trg_reservation_services_primary_insert"),
        db().prepare("DROP TRIGGER IF EXISTS trg_reservation_services_primary_update")
      ]);
      expect(await guards()).toEqual([]);
      expect(await rows()).toEqual(before);
      await env.DB.batch([reservation("menu-unguarded", "menu-guard-a"), menu("menu-unguarded", "menu-guard-b", 0)]);
    } finally {
      const guard = Object.keys(hotPathMigrations).find((file) => file.includes("/0066_"))!;
      await env.DB.batch(migrationStatements(hotPathMigrations[guard]).map((sql) => env.DB.prepare(sql)));
    }
    expect(await guards()).toHaveLength(2);
  });
});

// 0067: a lock needs an existing owner, owners are immutable, and a reservation with locks cannot be deleted.
// Reuses the store, resource and customer that the describe above seeds.
describe("lock owner integrity on D1", () => {
  const db = () => env.DB;
  const LOCK_MISSING = /lock_owner_missing/;
  const reservation = (id: string) => db().prepare(`
    INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id,
      source, status, start_at, end_at, duration_minutes)
    VALUES (?, ?, 'menu-guard-store', 'menu-guard-a', 'menu-guard-customer', 'menu-guard-resource', 'admin', 'confirmed',
      '2027-02-10T01:00:00.000Z', '2027-02-10T02:00:00.000Z', 60)
  `).bind(id, `${id}-key`);
  const slotLock = (id: string, ownerId: string, slotAt = "2027-02-10T01:00:00.000Z") => db().prepare(`
    INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
    VALUES (?, 'menu-guard-store', 'menu-guard-resource', ?, 'reservation', ?, 'confirmed')
  `).bind(id, slotAt, ownerId);
  const customerLock = (id: string, ownerId: string, slotAt = "2027-02-10T01:00:00.000Z") => db().prepare(`
    INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status)
    VALUES (?, 'menu-guard-customer', ?, 'reservation', ?, 'confirmed')
  `).bind(id, slotAt, ownerId);
  const rejection = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error("expected the D1 write to fail");
  };
  const count = async (sql: string) => ((await db().prepare(sql).first()) as { n: number }).n;

  it.each([
    ["slot_locks", (id: string) => slotLock(`lock-${id}`, "no-such-owner")],
    ["customer_time_locks", (id: string) => customerLock(`ctl-${id}`, "no-such-owner")]
  ])("fails the whole batch when a %s row has no owner, and leaves no reservation", async (_table, lock) => {
    const id = `lock-batch-${_table}`;
    const error = await rejection(() => env.DB.batch([reservation(id), lock(id)]));
    expect(String(error)).toMatch(LOCK_MISSING);
    expect(classifyReservationWriteError(error)).toBeNull();
    await expect(db().prepare("SELECT id FROM reservations WHERE id = ?").bind(id).first()).resolves.toBeNull();
  });

  it("accepts locks whose owner row is written earlier in the same batch", async () => {
    await env.DB.batch([reservation("lock-ok"), slotLock("lock-ok-slot", "lock-ok", "2027-02-09T01:00:00.000Z"),
      customerLock("lock-ok-customer", "lock-ok", "2027-02-09T01:00:00.000Z")]);
    expect(await count("SELECT COUNT(*) AS n FROM slot_locks WHERE owner_id = 'lock-ok'")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM customer_time_locks WHERE owner_id = 'lock-ok'")).toBe(1);
  });

  it("fails an update of the owner of a lock, in both tables", async () => {
    await env.DB.batch([
      reservation("lock-imm-a"), reservation("lock-imm-b"),
      slotLock("lock-imm-slot", "lock-imm-a", "2027-02-11T01:00:00.000Z"),
      customerLock("lock-imm-customer", "lock-imm-a", "2027-02-11T01:00:00.000Z")
    ]);
    for (const sql of [
      "UPDATE slot_locks SET owner_id = 'lock-imm-b' WHERE id = 'lock-imm-slot'",
      "UPDATE slot_locks SET owner_type = 'external_block' WHERE id = 'lock-imm-slot'",
      "UPDATE customer_time_locks SET owner_id = 'lock-imm-b' WHERE id = 'lock-imm-customer'",
      // The table's CHECK allows only 'reservation'; the BEFORE trigger must refuse first, by name.
      "UPDATE customer_time_locks SET owner_type = 'external_block' WHERE id = 'lock-imm-customer'"
    ]) {
      const error = await rejection(() => db().prepare(sql).run());
      expect(String(error)).toMatch(/lock_owner_immutable/);
      expect(classifyReservationWriteError(error)).toBeNull();
    }
    await db().prepare("UPDATE slot_locks SET lock_status = 'pending' WHERE id = 'lock-imm-slot'").run();
  });

  type LockTable = "slot_locks" | "customer_time_locks";
  const deleteCases: Array<[string, LockTable[], string]> = [
    ["a slot lock", ["slot_locks"], "2027-02-14T01:00:00.000Z"],
    ["a customer time lock", ["customer_time_locks"], "2027-02-15T01:00:00.000Z"],
    ["both locks", ["slot_locks", "customer_time_locks"], "2027-02-12T01:00:00.000Z"]
  ];
  // One lock kind per case, so narrowing the guard to one of the two tables fails a case.
  it.each(deleteCases)("fails the deletion of a reservation that still has %s, and allows it after release", async (_label, tables, slotAt) => {
    const id = `lock-del-${tables.join("-")}`;
    const lockFor = { slot_locks: slotLock, customer_time_locks: customerLock };
    await env.DB.batch([reservation(id), ...tables.map((table) => lockFor[table](`${id}-${table}`, id, slotAt))]);
    const error = await rejection(() => db().prepare("DELETE FROM reservations WHERE id = ?").bind(id).run());
    expect(String(error)).toMatch(/reservation_has_locks/);
    expect(classifyReservationWriteError(error)).toBeNull();
    await env.DB.batch([
      ...tables.map((table) => db().prepare(`DELETE FROM ${table} WHERE owner_type = 'reservation' AND owner_id = ?`).bind(id)),
      db().prepare("DELETE FROM reservations WHERE id = ?").bind(id)
    ]);
    await expect(db().prepare("SELECT id FROM reservations WHERE id = ?").bind(id).first()).resolves.toBeNull();
  });

  it("keeps the booking conflict classification for a lock whose owner exists", async () => {
    await env.DB.batch([reservation("lock-conflict"), slotLock("lock-conflict-a", "lock-conflict", "2027-02-13T01:00:00.000Z"),
      customerLock("lock-conflict-c", "lock-conflict", "2027-02-13T01:00:00.000Z")]);
    expect(classifyReservationWriteError(await rejection(() => slotLock("lock-conflict-b", "lock-conflict", "2027-02-13T01:00:00.000Z").run())))
      .toBe("slot_unavailable");
    expect(classifyReservationWriteError(await rejection(() => customerLock("lock-conflict-d", "lock-conflict", "2027-02-13T01:00:00.000Z").run())))
      .toBe("customer_time_conflict");
  });
});
