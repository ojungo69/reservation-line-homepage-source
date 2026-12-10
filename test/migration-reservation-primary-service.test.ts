import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SqliteD1Database } from "./helpers/sqlite-d1";

const PRIMARY = "primary_guard_first";
const SECOND = "primary_guard_second";
const THIRD = "primary_guard_third";
const MISMATCH = /^reservation_primary_service_mismatch$/;
// The rollback of 0066 lives here, not under migrations/: a roll-forward migration would be the
// next one in line and the guard only needs removing if it blocks a writer.
const ROLLBACK = `
  DROP TRIGGER IF EXISTS trg_reservation_services_primary_insert;
  DROP TRIGGER IF EXISTS trg_reservation_services_primary_update;
`;

describe("0066 reservation primary service guard", () => {
  let db: DatabaseSync;
  const addReservation = (id: string, serviceId = PRIMARY) => db.prepare(`
    INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id,
      source, status, start_at, end_at, duration_minutes)
    VALUES (?, ?, 'primary_guard_store', ?, 'primary_guard_customer', 'primary_guard_resource', 'admin', 'confirmed',
      '2027-01-10T01:00:00.000Z', '2027-01-10T02:05:00.000Z', 65)
  `).run(id, `${id}-key`, serviceId);
  const addMenu = (reservationId: string, serviceId: string, order: number) => db.prepare(`
    INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
    VALUES (?, ?, ?, 'Snapshot', 30)
  `).run(reservationId, serviceId, order);
  const menus = (reservationId: string) => db.prepare(
    "SELECT service_id, display_order FROM reservation_services WHERE reservation_id = ? ORDER BY display_order"
  ).all(reservationId);
  const primaryOf = (reservationId: string) => db.prepare("SELECT service_id FROM reservations WHERE id = ?").get(reservationId);
  const guardNames = () => db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_reservation_services_primary_%' ORDER BY name"
  ).all();
  // The menu change batch order: reservation first, then the whole list is deleted and written again.
  const changeMenus = (reservationId: string, serviceIds: string[]) => {
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE reservations SET service_id = ? WHERE id = ?").run(serviceIds[0], reservationId);
      db.prepare("DELETE FROM reservation_services WHERE reservation_id = ?").run(reservationId);
      serviceIds.forEach((serviceId, order) => addMenu(reservationId, serviceId, order));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    const migrationsDir = join(process.cwd(), "migrations");
    const migrations = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
    const apply = (file: string) => db.exec(readFileSync(join(migrationsDir, file), "utf8"));
    migrations.filter((file) => file < "0066").forEach(apply);
    // Own rows rather than seeds/dev.sql, which may come to need columns a later migration adds.
    db.exec(`
      INSERT INTO stores (id, name, timezone) VALUES ('primary_guard_store', 'Store', 'Asia/Tokyo');
      INSERT INTO store_resources (id, store_id, name) VALUES ('primary_guard_resource', 'primary_guard_store', 'Seat');
      INSERT INTO services (id, store_id, name, duration_minutes) VALUES
        ('${PRIMARY}', 'primary_guard_store', 'First', 60), ('${SECOND}', 'primary_guard_store', 'Second', 30),
        ('${THIRD}', 'primary_guard_store', 'Third', 30);
      INSERT INTO customers (id, display_name) VALUES ('primary_guard_customer', 'Test Customer');
    `);
    addReservation("legacy");
    addReservation("drifted");
    addMenu("drifted", SECOND, 0);
    migrations.filter((file) => file >= "0066").forEach(apply);
    addReservation("booked");
    addMenu("booked", SECOND, 1);
    addMenu("booked", PRIMARY, 0);
  });

  afterEach(() => db?.close());

  it("keeps rows written before the migration as they were", () => {
    expect(menus("legacy")).toEqual([]);
    expect(primaryOf("drifted")).toEqual({ service_id: PRIMARY });
    expect(menus("drifted")).toEqual([{ service_id: SECOND, display_order: 0 }]);
  });

  it("rejects a first menu that differs from reservations.service_id", () => {
    expect(() => addMenu("legacy", SECOND, 0)).toThrow(MISMATCH);
    expect(menus("legacy")).toEqual([]);
  });

  it("rejects updates that put another service first", () => {
    const update = (sql: string) => () => db.prepare(sql).run();
    // service_id changes on the first row
    expect(update("UPDATE reservation_services SET service_id = 'primary_guard_third' WHERE reservation_id = 'booked' AND display_order = 0"))
      .toThrow(MISMATCH);
    // reservation_id alone moves the first row under a reservation with another service
    addReservation("other", THIRD);
    expect(update("UPDATE reservation_services SET reservation_id = 'other' WHERE reservation_id = 'booked' AND display_order = 0"))
      .toThrow(MISMATCH);
    expect(menus("other")).toEqual([]);
    // display_order moves a different service to the first place
    db.exec("DELETE FROM reservation_services WHERE reservation_id = 'booked' AND display_order = 0");
    expect(update("UPDATE reservation_services SET display_order = 0 WHERE reservation_id = 'booked'")).toThrow(MISMATCH);
    // reservation_id moves the first row under another reservation
    expect(update("UPDATE reservation_services SET reservation_id = 'legacy', display_order = 0 WHERE reservation_id = 'booked'"))
      .toThrow(MISMATCH);
    expect(menus("booked")).toEqual([{ service_id: SECOND, display_order: 1 }]);
  });

  it("allows the writers' order, a later menu after the first, and a legacy reservation gaining its list", () => {
    expect(menus("booked")).toEqual([
      { service_id: PRIMARY, display_order: 0 },
      { service_id: SECOND, display_order: 1 }
    ]);
    changeMenus("booked", [SECOND, PRIMARY]);
    expect(primaryOf("booked")).toEqual({ service_id: SECOND });
    changeMenus("legacy", [THIRD]);
    expect(menus("legacy")).toEqual([{ service_id: THIRD, display_order: 0 }]);
  });

  it("lets the next menu change repair a reservation that drifted before the migration", () => {
    changeMenus("drifted", [THIRD, SECOND]);
    expect(primaryOf("drifted")).toEqual({ service_id: THIRD });
    expect(menus("drifted")).toEqual([
      { service_id: THIRD, display_order: 0 },
      { service_id: SECOND, display_order: 1 }
    ]);
  });

  it("rolls back the whole batch when the first menu does not match", async () => {
    const d1 = new SqliteD1Database(db) as unknown as D1Database;
    await expect(d1.batch([
      d1.prepare(`
        INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id,
          source, status, start_at, end_at, duration_minutes)
        VALUES ('batch', 'batch-key', 'primary_guard_store', ?, 'primary_guard_customer', 'primary_guard_resource', 'admin',
          'confirmed', '2027-01-11T01:00:00.000Z', '2027-01-11T02:05:00.000Z', 65)
      `).bind(PRIMARY),
      d1.prepare(`
        INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
        VALUES ('batch', ?, 0, 'Snapshot', 30)
      `).bind(SECOND)
    ])).rejects.toThrow(MISMATCH);
    expect(primaryOf("batch")).toBeUndefined();
  });

  it("is undone by the two DROP TRIGGER statements without changing any row", () => {
    const rows = () => ({
      reservations: db.prepare("SELECT id, service_id FROM reservations ORDER BY id").all(),
      menus: db.prepare("SELECT reservation_id, service_id, display_order FROM reservation_services ORDER BY reservation_id, display_order").all()
    });
    const before = rows();
    db.exec(ROLLBACK);
    expect(guardNames()).toEqual([]);
    expect(rows()).toEqual(before);
    // With the guard gone a mismatched first menu is accepted again.
    expect(() => addMenu("legacy", SECOND, 0)).not.toThrow();
  });
});
