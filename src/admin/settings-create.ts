import type { AdminUser } from "./access";
import {
  expiredSettingsIdempotencyStatement,
  recoverFromCreateBatchFailure,
  startedIdempotencyStatement,
  succeededIdempotencyStatement,
  type CreateContext,
  type IdempotencyRow
} from "./settings-common";
import { adminWriteGuard, adminWriteWasRevoked } from "./write-authorization";

// The write guard, idempotency claim, insert, and audit must commit or roll back together.
export async function commitSettingsCreate<T>(input: {
  db: D1Database;
  admin: AdminUser;
  context: CreateContext;
  key: string;
  requestHash: string;
  targetType: "service" | "store_resource" | "staff_member";
  targetId: string;
  auditAction: string;
  auditMetadata: Record<string, unknown>;
  errorLabel: string;
  insert: () => D1PreparedStatement;
  resolveReplay: (row: IdempotencyRow | null) => T | undefined;
}): Promise<T | { ok: false; error: "forbidden" | "write_failed" } | undefined> {
  const { db, admin, key, requestHash, targetId, targetType } = input;
  const { nowIso, expiresAt, idempotencyId } = input.context;
  try {
    await db.batch([
      adminWriteGuard(db, admin),
      expiredSettingsIdempotencyStatement({ db, key, requestHash, targetType, nowIso }),
      startedIdempotencyStatement({ db, id: idempotencyId, key, requestHash, expiresAt, nowIso }),
      input.insert(),
      db.prepare(`INSERT INTO audit_logs (
        id, actor_type, actor_id, action, target_type, target_id, metadata_json
      ) VALUES (?, 'staff', ?, ?, ?, ?, ?)`).bind(
        crypto.randomUUID(), admin.id, input.auditAction, targetType, targetId,
        JSON.stringify({ ...input.auditMetadata, adminRole: admin.role })
      ),
      succeededIdempotencyStatement({ db, idempotencyId, targetType, targetId, nowIso })
    ]);
  } catch (error) {
    if (await adminWriteWasRevoked(db, admin, error)) return { ok: false, error: "forbidden" };
    return recoverFromCreateBatchFailure({
      db,
      idempotencyKey: key,
      error,
      errorLabel: input.errorLabel,
      nowIso,
      resolveReplay: input.resolveReplay
    });
  }
}
