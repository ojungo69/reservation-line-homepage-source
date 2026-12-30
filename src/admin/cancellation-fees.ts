import type { AdminUser } from "./access";
import { requireOneChange } from "./settings-common";
import { actingDevice } from "./write-authorization";

// Web receipts do not bump the booking version. Count their audits too, even when two writes share a timestamp.
export const feeVersionSql = (alias: string) => `(SELECT 1 + COUNT(*) FROM audit_logs a
  WHERE a.target_type = 'reservation' AND a.target_id = ${alias}.id AND a.action IN (
    'reservation.cancellation_fee_update', 'admin_reservation_no_show', 'admin_reservation_correct_no_show', 'admin_reservation_restore_completed'
  ))`;

export const RECEIPT_FOR_UNDO_SQL = `
  SELECT 1 FROM audit_logs a JOIN idempotency_keys k ON k.id = a.id
  WHERE a.id = ? AND a.actor_id = ? AND a.target_id = reservations.id AND a.action = 'reservation.cancellation_fee_update'
    AND a.target_type = 'reservation' AND CASE WHEN json_valid(a.metadata_json) THEN
      json_extract(a.metadata_json, '$.operation') = 'receive' AND json_type(a.metadata_json, '$.unpaid') = 'false'
      AND json_extract(a.metadata_json, '$.receiptId') = a.id
      AND json_extract(a.metadata_json, '$.version') = reservations.version
      AND json_extract(a.metadata_json, '$.feeVersion') = ? AND json_extract(a.metadata_json, '$.unpaidAt') = ? END
    AND k.scope = 'admin_action' AND k.status = 'succeeded' AND k.expires_at > ?`;

export const cancellationFeeStatements = (
  db: D1Database, admin: AdminUser, id: string, unpaid: boolean, nowIso: string,
  receipt?: { auditId: string; version: number; feeVersion: number; unpaidAt: string; receiptId: string }
) => [
  db.prepare(`
    UPDATE reservations
    SET cancellation_fee_unpaid_at = CASE WHEN ? = 1 THEN COALESCE(cancellation_fee_unpaid_at, ?) ELSE NULL END,
        updated_at = ?
    WHERE id = ? AND (? = 0 OR status = 'no_show')
      AND (? IN ('owner', 'system_admin') OR store_id = ?)
      ${receipt ? `AND version = ? AND ${feeVersionSql("reservations")} = ? AND cancellation_fee_unpaid_at IS ?` : ""}
      ${receipt && unpaid ? `AND EXISTS (${RECEIPT_FOR_UNDO_SQL})` : ""}
  `).bind(Number(unpaid), receipt?.unpaidAt ?? nowIso, nowIso, id, Number(unpaid || !!receipt), admin.role, admin.store_id,
    ...(receipt ? [receipt.version, receipt.feeVersion, unpaid ? null : receipt.unpaidAt] : []),
    ...(receipt && unpaid ? [receipt.receiptId, admin.id, receipt.feeVersion, receipt.unpaidAt, nowIso] : [])),
  ...(receipt ? [requireOneChange(db, nowIso)] : []),
  db.prepare(`
    INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json${receipt ? ", created_at" : ""})
    SELECT ?, 'staff', ?, 'reservation.cancellation_fee_update', 'reservation', ?, ?${receipt ? ", ?" : " WHERE changes() = 1"}
  `).bind(receipt?.auditId ?? crypto.randomUUID(), admin.id, id, JSON.stringify({
    unpaid, ...actingDevice(admin), ...(receipt && {
      operation: unpaid ? "undo_receipt" : "receive", version: receipt.version, feeVersion: receipt.feeVersion + 1,
      receiptId: receipt.receiptId, unpaidAt: receipt.unpaidAt
    })
  }), ...(receipt ? [nowIso] : []))
];
