import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyReservationWriteError } from "../src/reservations/write-error";
import { seedLockOwnerReservation } from "./helpers/lock-owner";

// specs/016-db-consistency US3 (FR-006, FR-020, FR-021, FR-022). Lock rows name their owner by
// owner_type and owner_id without a foreign key. 0067 adds triggers that check future writes only.
const migrationsDir = join(process.cwd(), "migrations");
const MIGRATION = "0067_lock_owner_integrity.sql";
const TRIGGERS = [
  "trg_slot_locks_owner_insert",
  "trg_customer_time_locks_owner_insert",
  "trg_slot_locks_owner_immutable",
  "trg_customer_time_locks_owner_immutable",
  "trg_reservations_delete_requires_released_locks"
];
// The rollback of 0067. It lives here only, never under migrations/.
const ROLLBACK = TRIGGERS.map((name) => `DROP TRIGGER IF EXISTS ${name};`).join("\n");
let sqlite: DatabaseSync;

const apply = (keep: (name: string) => boolean) => {
  for (const name of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql") && keep(name)).sort()) {
    sqlite.exec(readFileSync(join(migrationsDir, name), "utf8"));
  }
};
const block = (id: string) =>
  `INSERT INTO external_blocks (id,store_id,resource_id,source,start_at,end_at,status)
   VALUES ('${id}','kyoto','resource_kyoto_calendar','admin_block','2030-01-02T00:00:00.000Z','2030-01-02T01:00:00.000Z','active')`;
const slotLock = (id: string, ownerType: string, ownerId: string, slotAt = "2030-01-01T00:00:00.000Z") =>
  `INSERT INTO slot_locks (id,store_id,resource_id,slot_at,owner_type,owner_id,lock_status)
   VALUES ('${id}','kyoto','resource_kyoto_calendar','${slotAt}','${ownerType}','${ownerId}','confirmed')`;
const customerLock = (id: string, ownerId: string, slotAt = "2030-01-01T00:00:00.000Z") =>
  `INSERT INTO customer_time_locks (id,customer_id,slot_at,owner_type,owner_id,lock_status)
   VALUES ('${id}','owner_customer','${slotAt}','reservation','${ownerId}','confirmed')`;
const errorOf = (sql: string): Error | null => {
  try {
    sqlite.exec(sql);
    return null;
  } catch (error) {
    return error as Error;
  }
};
const seedOwners = () => {
  sqlite.exec(readFileSync(join(process.cwd(), "seeds/dev.sql"), "utf8"));
  seedLockOwnerReservation(sqlite, {
    id: "owner_reservation", customerId: "owner_customer",
    startAt: "2030-01-01T00:00:00.000Z", endAt: "2030-01-01T01:00:00.000Z"
  });
  sqlite.exec(block("owner_block"));
};
const triggerNames = () =>
  (sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name IN (" + TRIGGERS.map(() => "?").join(",") + ") ORDER BY name")
    .all(...TRIGGERS) as { name: string }[]).map((row) => row.name);
const schema = () => sqlite.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");
});
afterEach(() => sqlite.close());

describe("0067 lock owner integrity", () => {
  beforeEach(() => {
    apply(() => true);
    seedOwners();
  });

  it.each([
    ["a reservation lock", slotLock("l1", "reservation", "missing")],
    ["an external block lock", slotLock("l2", "external_block", "missing")],
    ["an admin_hold lock", slotLock("l3", "admin_hold", "owner_reservation")],
    ["a reservation lock that names a block", slotLock("l4", "reservation", "owner_block")],
    ["a customer time lock", customerLock("t1", "missing")]
  ])("rejects %s whose owner row does not exist", (_name, sql) => {
    const error = errorOf(sql);
    expect(error?.message).toBe("lock_owner_missing");
    expect(classifyReservationWriteError(error)).toBeNull();
  });

  it("accepts locks of existing owners and keeps the booking conflict classification", () => {
    sqlite.exec(slotLock("l1", "reservation", "owner_reservation"));
    sqlite.exec(slotLock("l2", "external_block", "owner_block", "2030-01-02T00:00:00.000Z"));
    sqlite.exec(customerLock("t1", "owner_reservation"));
    expect(classifyReservationWriteError(errorOf(slotLock("l3", "reservation", "owner_reservation")))).toBe("slot_unavailable");
    expect(classifyReservationWriteError(errorOf(customerLock("t2", "owner_reservation")))).toBe("customer_time_conflict");
  });

  // A BEFORE INSERT trigger runs before the UNIQUE check, so a lock with no owner on a taken slot reports the
  // missing owner, not a booking conflict. App writers insert the owner first, so they still get the conflict.
  it("reports a missing owner before a taken slot or customer time", () => {
    sqlite.exec(slotLock("l1", "reservation", "owner_reservation"));
    sqlite.exec(customerLock("t1", "owner_reservation"));
    for (const sql of [slotLock("l2", "reservation", "missing"), customerLock("t2", "missing")]) {
      const error = errorOf(sql);
      expect(error?.message).toBe("lock_owner_missing");
      expect(classifyReservationWriteError(error)).toBeNull();
    }
  });

  it("keeps lock owners immutable and other lock columns writable", () => {
    sqlite.exec(slotLock("l1", "reservation", "owner_reservation"));
    sqlite.exec(customerLock("t1", "owner_reservation"));
    expect(errorOf("UPDATE slot_locks SET owner_id = 'owner_block', owner_type = 'external_block' WHERE id = 'l1'")?.message)
      .toBe("lock_owner_immutable");
    expect(errorOf("UPDATE customer_time_locks SET owner_id = 'owner_block' WHERE id = 't1'")?.message)
      .toBe("lock_owner_immutable");
    sqlite.exec("UPDATE slot_locks SET lock_status = 'pending', expires_at = '2030-01-01T00:10:00.000Z' WHERE id = 'l1'");
    sqlite.exec("UPDATE customer_time_locks SET phone_hash = 'hash', lock_status = 'pending' WHERE id = 't1'");
    sqlite.exec("UPDATE slot_locks SET owner_id = owner_id WHERE id = 'l1'");
  });

  it("refuses to delete a reservation until both lock tables release it", () => {
    sqlite.exec(slotLock("l1", "reservation", "owner_reservation"));
    sqlite.exec(customerLock("t1", "owner_reservation"));
    const deleteOwner = "DELETE FROM reservations WHERE id = 'owner_reservation'";
    const error = errorOf(deleteOwner);
    expect(error?.message).toBe("reservation_has_locks");
    expect(classifyReservationWriteError(error)).toBeNull();
    sqlite.exec("DELETE FROM slot_locks WHERE owner_type = 'reservation' AND owner_id = 'owner_reservation'");
    expect(errorOf(deleteOwner)?.message).toBe("reservation_has_locks");
    sqlite.exec("DELETE FROM customer_time_locks WHERE owner_type = 'reservation' AND owner_id = 'owner_reservation'");
    expect(errorOf(deleteOwner)).toBeNull();
  });

  it("refuses to delete a reservation while only its slot lock remains", () => {
    sqlite.exec(slotLock("l1", "reservation", "owner_reservation"));
    sqlite.exec(customerLock("t1", "owner_reservation"));
    const deleteOwner = "DELETE FROM reservations WHERE id = 'owner_reservation'";
    sqlite.exec("DELETE FROM customer_time_locks WHERE owner_type = 'reservation' AND owner_id = 'owner_reservation'");
    expect(errorOf(deleteOwner)?.message).toBe("reservation_has_locks");
    sqlite.exec("DELETE FROM slot_locks WHERE owner_type = 'reservation' AND owner_id = 'owner_reservation'");
    expect(errorOf(deleteOwner)).toBeNull();
  });

  it("does not guard the deletion of an external block", () => {
    sqlite.exec(slotLock("l1", "external_block", "owner_block", "2030-01-02T00:00:00.000Z"));
    expect(errorOf("DELETE FROM external_blocks WHERE id = 'owner_block'")).toBeNull();
  });

  it("is undone by the five DROP TRIGGER statements without changing any row", () => {
    sqlite.exec(slotLock("l1", "reservation", "owner_reservation"));
    sqlite.exec(customerLock("t1", "owner_reservation"));
    const rows = () => [
      sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all(),
      sqlite.prepare("SELECT * FROM customer_time_locks ORDER BY id").all(),
      sqlite.prepare("SELECT id FROM reservations ORDER BY id").all()
    ];
    const before = rows();
    expect(triggerNames()).toHaveLength(5);
    sqlite.exec(ROLLBACK);
    expect(triggerNames()).toEqual([]);
    expect(rows()).toEqual(before);
    expect(errorOf(slotLock("l9", "reservation", "missing", "2030-01-09T00:00:00.000Z"))).toBeNull();
  });
});

describe("data from before 0067", () => {
  beforeEach(() => {
    apply((name) => name < MIGRATION);
    seedOwners();
    sqlite.exec(slotLock("kept", "reservation", "owner_reservation"));
    sqlite.exec(slotLock("gone_reservation", "reservation", "missing", "2030-01-03T00:00:00.000Z"));
    sqlite.exec(slotLock("gone_block", "external_block", "missing", "2030-01-03T00:05:00.000Z"));
    sqlite.exec(slotLock("admin_hold", "admin_hold", "missing", "2030-01-03T00:10:00.000Z"));
    sqlite.exec(customerLock("gone_customer_lock", "missing", "2030-01-03T00:00:00.000Z"));
  });

  it("keeps rows and schema objects, adds five triggers, and checks only future writes", () => {
    const before = schema();
    const slots = sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all();
    const customers = sqlite.prepare("SELECT * FROM customer_time_locks ORDER BY id").all();
    sqlite.exec(readFileSync(join(migrationsDir, MIGRATION), "utf8"));
    expect(sqlite.prepare("SELECT * FROM slot_locks ORDER BY id").all()).toEqual(slots);
    expect(sqlite.prepare("SELECT * FROM customer_time_locks ORDER BY id").all()).toEqual(customers);
    const after = schema();
    expect(after).toEqual(expect.arrayContaining(before));
    expect(after.length - before.length).toBe(5);
    expect(triggerNames()).toEqual([...TRIGGERS].sort());
    expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(sqlite.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(errorOf(slotLock("new_gone", "reservation", "missing", "2030-01-04T00:00:00.000Z"))?.message).toBe("lock_owner_missing");
    expect(errorOf(customerLock("new_gone_customer", "missing", "2030-01-04T00:00:00.000Z"))?.message).toBe("lock_owner_missing");
    sqlite.exec(slotLock("new_ok", "reservation", "owner_reservation", "2030-01-04T00:00:00.000Z"));
  });

  it("can be applied twice", () => {
    const sql = readFileSync(join(migrationsDir, MIGRATION), "utf8");
    sqlite.exec(sql);
    sqlite.exec(sql);
    expect(triggerNames()).toHaveLength(5);
  });
});
