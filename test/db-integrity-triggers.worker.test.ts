import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

import { classifyReservationWriteError } from "../src/reservations/write-error";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/016-db-consistency. The node:sqlite tests cannot show that D1 accepts the trigger SQL,
// that env.DB.batch fails as a whole, or that the message reaches the Worker.
const MISMATCH = /reservation_primary_service_mismatch/;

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
