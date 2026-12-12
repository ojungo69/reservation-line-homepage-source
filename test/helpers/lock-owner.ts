import type { DatabaseSync } from "node:sqlite";

// 0067 rejects a lock whose owner row is missing. These helpers create the owner a fixture lock names.
// Both are idempotent, so several locks may name the same owner.
export const seedLockOwnerReservation = (
  sqlite: DatabaseSync,
  input: {
    id: string; customerId: string; startAt: string; endAt: string;
    storeId?: string; serviceId?: string; resourceId?: string; status?: string;
  }
) => {
  // Not INSERT OR IGNORE: that would also swallow a CHECK violation and leave the owner missing.
  sqlite.prepare(
    "INSERT INTO customers (id, display_name, block_status) SELECT ?, 'Lock owner', 'active' WHERE NOT EXISTS (SELECT 1 FROM customers WHERE id = ?)"
  ).run(input.customerId, input.customerId);
  sqlite.prepare(
    `INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes, idempotency_key)
     SELECT ?, ?, ?, ?, ?, 'admin', ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM reservations WHERE id = ?)`
  ).run(
    input.id, input.storeId ?? "kyoto", input.serviceId ?? "service_kyoto_default_60", input.customerId,
    input.resourceId ?? "resource_kyoto_calendar", input.status ?? "confirmed", input.startAt, input.endAt,
    Math.round((Date.parse(input.endAt) - Date.parse(input.startAt)) / 60_000), `lock-owner-${input.id}`, input.id
  );
};

export const seedLockOwnerBlock = (
  sqlite: DatabaseSync,
  // The window defaults to the past so the block does not change what a test reads as busy.
  input: { id: string; startAt?: string; endAt?: string; storeId?: string; resourceId?: string }
) => {
  sqlite.prepare(
    `INSERT INTO external_blocks (id, store_id, resource_id, source, start_at, end_at, status)
     SELECT ?, ?, ?, 'admin_block', ?, ?, 'active' WHERE NOT EXISTS (SELECT 1 FROM external_blocks WHERE id = ?)`
  ).run(
    input.id, input.storeId ?? "kyoto", input.resourceId ?? "resource_kyoto_calendar",
    input.startAt ?? "2000-01-01T00:00:00.000Z", input.endAt ?? "2000-01-01T01:00:00.000Z", input.id
  );
};
