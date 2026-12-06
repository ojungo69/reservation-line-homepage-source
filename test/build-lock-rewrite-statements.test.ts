import { describe, expect, it } from "vitest";

import { buildLockRewriteStatements, buildRescheduleStatements } from "../src/reservations/transitions";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

const STORE = "store_lock_rewrite";
const RESOURCE = "resource_lock_rewrite";
const CUSTOMER = "customer_lock_rewrite";
const RESERVATION = "reservation_lock_rewrite";
const ADMIN = "admin_lock_rewrite";
const PENDING_EXPIRES = "2026-06-01T00:30:00.000Z";
const OLD_SLOTS = ["2026-06-01T01:00:00.000Z", "2026-06-01T01:05:00.000Z", "2026-06-01T01:10:00.000Z"];
// The same start with a longer occupancy, as a menu change that lengthens the reservation.
const NEW_SLOTS = [...OLD_SLOTS, "2026-06-01T01:15:00.000Z"];

// Version 2 stands in for the caller's own reservation UPDATE having landed earlier in the batch.
const APPLIED = { sql: "EXISTS (SELECT 1 FROM reservations WHERE id = ? AND version = ?)", bindings: [RESERVATION, 2] };

const seededDb = () => {
  const db = createMigratedSqliteD1();
  db.sqlite.prepare("INSERT INTO stores (id, name, timezone) VALUES (?, ?, ?)").run(STORE, "Fictional Store", "Asia/Tokyo");
  db.sqlite.prepare("INSERT INTO store_resources (id, store_id, name) VALUES (?, ?, ?)").run(RESOURCE, STORE, "Seat");
  db.sqlite.prepare("INSERT INTO customers (id, display_name) VALUES (?, ?)").run(CUSTOMER, "Fictional Customer");
  db.sqlite.prepare("INSERT INTO services (id, store_id, name, duration_minutes) VALUES (?, ?, ?, ?)")
    .run("service_lock_rewrite", STORE, "Cut", 10);
  db.sqlite.prepare(`
    INSERT INTO reservations (
      id, store_id, service_id, customer_id, resource_id, source, status,
      start_at, end_at, duration_minutes, pending_expires_at, idempotency_key, version
    ) VALUES (?, ?, ?, ?, ?, 'web_line', 'pending_approval', ?, ?, 15, ?, 'idem_lock_rewrite', 1)
  `).run(RESERVATION, STORE, "service_lock_rewrite", CUSTOMER, RESOURCE, OLD_SLOTS[0], "2026-06-01T01:15:00.000Z",
    PENDING_EXPIRES);
  for (const slotAt of OLD_SLOTS) {
    db.sqlite.prepare(`
      INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status, expires_at)
      VALUES (?, ?, ?, ?, 'reservation', ?, 'pending', ?)
    `).run(`old_slot_${slotAt}`, STORE, RESOURCE, slotAt, RESERVATION, PENDING_EXPIRES);
    db.sqlite.prepare(`
      INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status, expires_at)
      VALUES (?, ?, ?, 'reservation', ?, 'pending', ?)
    `).run(`old_customer_${slotAt}`, CUSTOMER, slotAt, RESERVATION, PENDING_EXPIRES);
  }
  return db;
};

const locks = (db: SqliteD1Database) => ({
  slot: db.sqlite.prepare("SELECT id, slot_at, lock_status, expires_at FROM slot_locks WHERE owner_id = ? ORDER BY slot_at")
    .all(RESERVATION),
  customer: db.sqlite.prepare(
    "SELECT id, slot_at, lock_status, expires_at FROM customer_time_locks WHERE owner_id = ? ORDER BY slot_at"
  ).all(RESERVATION),
});

const history = (db: SqliteD1Database) => db.sqlite.prepare(`
  SELECT action, actor_type, actor_id, reason,
         coalesce(old_owner_id, new_owner_id) AS owner_id, coalesce(old_slot_at, new_slot_at) AS slot_at
  FROM slot_lock_history WHERE ? IN (old_owner_id, new_owner_id) ORDER BY action, slot_at
`).all(RESERVATION);

const historyRows = (action: "created" | "released", reason: string, slots: string[]) => slots.map((slot_at) => ({
  action, actor_type: "staff", actor_id: ADMIN, reason, owner_id: RESERVATION, slot_at,
}));

const lengthChange = (db: D1Database) => ({
  db,
  reservationId: RESERVATION,
  customerId: CUSTOMER,
  storeId: STORE,
  resourceId: RESOURCE,
  adminId: ADMIN,
  reason: "admin_menu_change",
  newStartAt: OLD_SLOTS[0],
  newEndAt: "2026-06-01T01:20:00.000Z",
  newLockStatus: "pending" as const,
  newLockExpiresAt: PENDING_EXPIRES,
});

describe("buildLockRewriteStatements", () => {
  it("still records the reschedule reason and the admin when the reschedule path rewrites the locks", async () => {
    const db = seededDb();
    await db.batch(buildRescheduleStatements({
      db: db as unknown as D1Database,
      reservationId: RESERVATION,
      customerId: CUSTOMER,
      storeId: STORE,
      resourceId: RESOURCE,
      expectedStatusList: ["pending_approval", "confirmed"],
      newStartAt: "2026-06-02T01:00:00.000Z",
      newEndAt: "2026-06-02T01:10:00.000Z",
      newDurationMinutes: 10,
      nowIso: "2026-06-01T00:00:00.000Z",
      newLockExpiresAt: PENDING_EXPIRES,
      newLockStatus: "pending",
      actor: { kind: "admin", adminId: ADMIN },
    }));

    expect(history(db)).toEqual([
      ...historyRows("created", "admin_reschedule", ["2026-06-02T01:00:00.000Z", "2026-06-02T01:05:00.000Z"]),
      ...historyRows("released", "admin_reschedule", OLD_SLOTS),
    ]);
  });

  it("writes nothing until the caller's own UPDATE has landed, then rewrites the locks with the given reason", async () => {
    const db = seededDb();
    const before = locks(db);

    await db.batch(buildLockRewriteStatements({ ...lengthChange(db as unknown as D1Database), applied: APPLIED }));
    expect(locks(db)).toEqual(before);
    expect(history(db)).toEqual([]);

    db.sqlite.prepare("UPDATE reservations SET version = 2 WHERE id = ?").run(RESERVATION);
    await db.batch(buildLockRewriteStatements({ ...lengthChange(db as unknown as D1Database), applied: APPLIED }));
    const rewritten = NEW_SLOTS.map((slot_at) => ({
      id: expect.any(String), slot_at, lock_status: "pending", expires_at: PENDING_EXPIRES,
    }));
    expect(locks(db)).toEqual({ slot: rewritten, customer: rewritten });
    expect(history(db)).toEqual([
      ...historyRows("created", "admin_menu_change", NEW_SLOTS),
      ...historyRows("released", "admin_menu_change", OLD_SLOTS),
    ]);
  });

  it("keeps the 48-slot cap of the reschedule path", () => {
    expect(() => buildLockRewriteStatements({
      ...lengthChange({} as D1Database), newEndAt: "2026-06-01T05:05:00.000Z", applied: APPLIED,
    })).toThrow("transitions: reschedule slot count 49 exceeds 48");
  });

  it("cannot be called without the applied condition (checked by npm run typecheck)", () => {
    // Only the legacy /reschedule path rewrites locks unconditionally (research D16, CHK006).
    // @ts-expect-error -- `applied` is required: a 0-row UPDATE does not stop the rest of a D1 batch.
    const ungated = () => buildLockRewriteStatements(lengthChange({} as D1Database));
    expect(ungated).toBeTypeOf("function");
  });
});
