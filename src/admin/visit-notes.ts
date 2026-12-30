import type { AdminUser } from "./access";
import { requireOneChange } from "./settings-common";
import { actingDevice } from "./write-authorization";

export const readTreatmentNotes = (
  body: { treatmentNotes?: unknown; expectedTreatmentNotes?: unknown }
): { ok: true; notes: string | null; hasExpected: boolean; expected: string | null } | { ok: false; reason: string } => {
  if (!("treatmentNotes" in body)) return { ok: false, reason: "missing_treatment_notes" };
  if (body.treatmentNotes !== null && typeof body.treatmentNotes !== "string") {
    return { ok: false, reason: "invalid_request" };
  }
  const notes = typeof body.treatmentNotes === "string" ? body.treatmentNotes.trim() || null : null;
  if (notes !== null && notes.length > 2000) return { ok: false, reason: "notes_too_long" };
  const hasExpected = Object.hasOwn(body, "expectedTreatmentNotes");
  if (hasExpected && body.expectedTreatmentNotes !== null && typeof body.expectedTreatmentNotes !== "string") {
    return { ok: false, reason: "invalid_request" };
  }
  return { ok: true, notes, hasExpected, expected: typeof body.expectedTreatmentNotes === "string" ? body.expectedTreatmentNotes : null };
};

export const noteVersionSql = (visitId: string) => `(SELECT 1 + COUNT(*) FROM audit_logs a
  WHERE a.target_type = 'customer_visit' AND a.target_id = ${visitId} AND a.action = 'customer.visit_notes_update')`;

export const visitNoteStatements = (
  db: D1Database, admin: AdminUser, customerId: string, visitId: string,
  { notes, expected, hasExpected }: Extract<ReturnType<typeof readTreatmentNotes>, { ok: true }>,
  booking?: { id: string; version: number; storeId: string; nowIso: string; auditId: string }
) => [
  db.prepare(`
    UPDATE customer_visits SET treatment_notes = ?
    WHERE id = ? AND customer_id = ? AND status = 'valid'
      AND (? != 'staff' OR store_id = ?)
      AND (? = 0 OR treatment_notes IS ?)
      AND EXISTS (SELECT 1 FROM customers WHERE id = ? AND merged_into_id IS NULL AND archived_at IS NULL)
      ${booking ? `AND reservation_id = ? AND store_id = ? AND EXISTS (
        SELECT 1 FROM reservations r WHERE r.id = customer_visits.reservation_id
          AND r.customer_id = customer_visits.customer_id AND r.store_id = customer_visits.store_id
          AND r.status = 'completed' AND r.version = ? AND r.start_at <= ?
      )` : ""}
  `).bind(notes, visitId, customerId, admin.role, admin.store_id, Number(hasExpected), expected, customerId,
    ...(booking ? [booking.id, booking.storeId, booking.version, booking.nowIso] : [])),
  ...(booking ? [requireOneChange(db, booking.nowIso)] : []),
  db.prepare(`
    INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json${booking ? ", created_at" : ""})
    SELECT ?, 'staff', ?, 'customer.visit_notes_update', 'customer_visit', ?, ?${booking ? ", ?" : " WHERE changes() = 1"}
  `).bind(booking?.auditId ?? crypto.randomUUID(), admin.id, visitId,
    JSON.stringify({ customer_id: customerId, notes_length: notes?.length ?? 0, ...actingDevice(admin) }), ...(booking ? [booking.nowIso] : []))
];
