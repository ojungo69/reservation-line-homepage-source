import type { AdminUser } from "./access";
import { OWN_STORE_MEMBERSHIP_ARMS } from "./customers";
import { sha256Hex } from "./settings-common";
import { isAcceptedPhoneForWrite, normalizePhone } from "./shared";
import { actingDevice } from "./write-authorization";

export const parseCustomerMemo = (value: string | null) => {
  const memo = value?.trim() || null;
  return memo && memo.length > 1000 ? undefined : memo;
};

export const isCustomerTimeConflict = (error: unknown) => /UNIQUE constraint failed: customer_time_locks\./.test(String(error));

const VALID_GENDERS = new Set(["male", "female", "other", "unspecified"]);
const BIRTH_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

type FieldResult = { value: string | null } | { error: string };

function validateBirthDateField(v: unknown): FieldResult {
  if (v !== null && (typeof v !== "string" || !BIRTH_DATE_PATTERN.test(v))) {
    return { error: "invalid_birth_date" };
  }
  if (typeof v === "string") {
    const [y, m, d] = v.split("-").map(Number);
    const parsed = new Date(Date.UTC(y, m - 1, d));
    if (parsed.getUTCFullYear() !== y || parsed.getUTCMonth() !== m - 1 || parsed.getUTCDate() !== d) {
      return { error: "invalid_birth_date" };
    }
    return { value: v };
  }
  return { value: null };
}

function validateGenderField(v: unknown): FieldResult {
  if (v !== null && (typeof v !== "string" || !VALID_GENDERS.has(v))) {
    return { error: "invalid_gender" };
  }
  return { value: typeof v === "string" ? v : null };
}

function validateAllergyNotesField(v: unknown): FieldResult {
  if (v !== null && (typeof v !== "string" || v.length > 2000)) {
    return { error: "invalid_allergy_notes" };
  }
  return { value: typeof v === "string" ? (v.trim() || null) : null };
}

function validateDisplayNameField(v: unknown): FieldResult {
  if (typeof v !== "string") return { error: "invalid_display_name" };
  const trimmed = v.trim();
  if (trimmed.length === 0 || trimmed.length > 120) return { error: "invalid_display_name" };
  return { value: trimmed };
}

function validateDisplayNameKanaField(v: unknown): FieldResult {
  if (v === null) return { value: null };
  if (typeof v !== "string") return { error: "invalid_display_name_kana" };
  const trimmed = v.trim();
  if (trimmed.length === 0) return { value: null };
  if (trimmed.length > 120) return { error: "invalid_display_name_kana" };
  return { value: trimmed };
}

const PROFILE_FIELD_SPECS: ReadonlyArray<{
  key: string;
  column: string;
  validate: (v: unknown) => FieldResult;
}> = [
  { key: "birthDate", column: "birth_date", validate: validateBirthDateField },
  { key: "gender", column: "gender", validate: validateGenderField },
  { key: "allergyNotes", column: "allergy_notes", validate: validateAllergyNotesField },
  { key: "displayName", column: "display_name", validate: validateDisplayNameField },
  { key: "displayNameKana", column: "display_name_kana", validate: validateDisplayNameKanaField },
];

type ProfileFields = { values: Record<string, string | null>; changes: Record<string, boolean> };

export async function validateProfileFields(body: Record<string, unknown>): Promise<
  ({ ok: true } & ProfileFields) | { ok: false; reason: string; field: string }
> {
  const values: ProfileFields["values"] = {}, changes: ProfileFields["changes"] = {};
  for (const spec of PROFILE_FIELD_SPECS) {
    if (!(spec.key in body)) continue;
    const r = spec.validate(body[spec.key]);
    if ("error" in r) return { ok: false, reason: r.error, field: spec.key };
    values[spec.column] = r.value;
    changes[`${spec.column}_updated`] = true;
  }
  const phone = await buildPhoneUpdate(body);
  if (phone && "error" in phone) return { ok: false, reason: phone.error, field: "phone" };
  if (phone) {
    Object.assign(values, phone);
    changes.phone_updated = true;
  }
  return { ok: true, values, changes };
}

async function buildPhoneUpdate(
  rawBody: Record<string, unknown>
): Promise<{ phone_normalized: string | null; phone_hash: string | null } | { error: "invalid_phone" } | null> {
  if (!("phone" in rawBody)) return null;
  const rawPhone = rawBody.phone;
  if (rawPhone !== null && typeof rawPhone !== "string") return { error: "invalid_phone" };
  // Staff may echo the masked phone when submitting the web form.
  if (typeof rawPhone === "string" && rawPhone.includes("*")) return null;
  let phoneNormalized: string | null = null;
  if (typeof rawPhone === "string" && rawPhone.trim().length > 0) {
    const normalized = normalizePhone(rawPhone);
    if (!normalized || !isAcceptedPhoneForWrite(normalized)) return { error: "invalid_phone" };
    phoneNormalized = normalized;
  }
  const phoneHash = phoneNormalized ? await sha256Hex(phoneNormalized) : null;
  return { phone_normalized: phoneNormalized, phone_hash: phoneHash };
}

// shortcut: the web form always sends displayName, so even an unchanged name queues calendar upserts.
function buildCustomerRenameCalendarUpsert(
  db: D1Database,
  args: { auditId: string; nowIso: string; customerId: string; storeScope: string | null; app: boolean }
): D1PreparedStatement {
  const storeFilter = args.storeScope ? "AND store_id = ?" : "";
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO calendar_sync_jobs (
       id, dedupe_key, owner_type, owner_id, google_action, status, available_at${args.app ? ", created_at, updated_at" : ""}
     )
     SELECT
       lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' ||
             substr(hex(randomblob(2)),2) || '-' ||
             substr('89ab', abs(random()) % 4 + 1, 1) ||
             substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))),
       substr('cpu:' || ? || ':r:' || id, 1, 256),
       'reservation',
       id,
       'upsert',
       'queued',
       ?${args.app ? ", datetime(?), ?" : ""}
     FROM reservations
     WHERE customer_id = ?
       ${storeFilter}
       AND EXISTS (SELECT 1 FROM audit_logs WHERE id = ?)`
  );
  return stmt.bind(args.auditId, args.nowIso, ...(args.app ? [args.nowIso, args.nowIso] : []), args.customerId,
    ...(args.storeScope ? [args.storeScope] : []), args.auditId);
}

type AppEdit = { number: string; nowIso: string; was: Record<string, string | null> };

const customerAudit = (
  db: D1Database, admin: AdminUser, customerId: string, id: string, action: string, metadata: Record<string, unknown>, app?: AppEdit
) => db.prepare(`
  INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json${app ? ", created_at" : ""})
  SELECT ?, ${app ? "CASE WHEN changes() = 1 THEN 'staff' ELSE 'profile_conflict' END" : "'staff'"}, ?, ?, 'customer', ?, ?
  ${app ? ", ?" : "WHERE changes() = 1"}
`).bind(id, admin.id, action, customerId, JSON.stringify({ ...metadata, ...actingDevice(admin), operation: app?.number }),
  ...(app ? [app.nowIso] : []));

export const customerTextAudit = (
  db: D1Database, admin: AdminUser, customerId: string, field: "memo" | "referrer_name", value: string | null, app?: AppEdit
) => customerAudit(db, admin, customerId, crypto.randomUUID(), field === "memo" ? "customer.memo_update" : "customer.referrer_update",
  { [`${field}_length`]: value?.length ?? 0 }, app);

export const customerProfileStatements = (
  db: D1Database, admin: AdminUser, customerId: string, { values, changes }: ProfileFields, app?: AppEdit
) => {
  const nowIso = app?.nowIso ?? new Date().toISOString();
  const was = app?.was;
  const customerScopeSql = `(? != 'staff' OR ${OWN_STORE_MEMBERSHIP_ARMS})`;
  const customerScopeBindings = [admin.role, admin.store_id, admin.store_id, admin.store_id];
  const statements: D1PreparedStatement[] = [];
  if (changes.phone_updated) {
    const locks = `WHERE customer_id = ? AND owner_type = 'reservation'
        AND EXISTS (
          SELECT 1 FROM reservations r
          WHERE r.id = customer_time_locks.owner_id
            AND r.customer_id = customer_time_locks.customer_id
            AND r.source IN ('phone_admin', 'admin')
        )
        AND EXISTS (
          SELECT 1 FROM customers c
          WHERE c.id = customer_time_locks.customer_id
            AND c.merged_into_id IS NULL AND c.archived_at IS NULL
            AND c.phone_hash IS NOT ?
            AND ${customerScopeSql}
        )`;
    const params = [customerId, values.phone_hash, ...customerScopeBindings];
    statements.push(db.prepare(`UPDATE customer_time_locks SET phone_hash = ? ${locks}`).bind(values.phone_hash, ...params));
    // A customer can have zero or many manual locks. No affected lock may keep the old hash.
    if (app) statements.push(db.prepare(`INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
      SELECT ?, 'phone_incomplete', 'phone_guard', 'started', ?
      WHERE EXISTS (SELECT 1 FROM customer_time_locks ${locks} AND phone_hash IS NOT ?)`)
      .bind(crypto.randomUUID(), nowIso, ...params, values.phone_hash));
  }
  const customerUpdateIndex = statements.length;
  const set = Object.keys(values).map((column) => `${column} = ?`);
  const expected = Object.keys(was ?? {}).map((column) => ` AND c.${column} IS ?`).join("");
  statements.push(db.prepare(`UPDATE customers AS c SET ${set.join(", ")}, updated_at = ${was ? "?" : "datetime(?)"}
    WHERE c.id = ? AND c.merged_into_id IS NULL AND c.archived_at IS NULL AND ${customerScopeSql}${expected}`)
    .bind(...Object.values(values), nowIso, customerId, ...customerScopeBindings, ...Object.values(was ?? {})));

  const auditId = crypto.randomUUID();
  if (Object.keys(changes).length) {
    statements.push(customerAudit(db, admin, customerId, auditId, "customer.profile_update", changes, app));
  }
  if ("memo" in values) statements.push(customerTextAudit(db, admin, customerId, "memo", values.memo, app));
  if (changes.display_name_updated) {
    const storeScope = admin.role === "staff" ? admin.store_id : null;
    statements.push(buildCustomerRenameCalendarUpsert(db, { auditId, nowIso, customerId, storeScope, app: !!was }));
  }
  return { statements, customerUpdateIndex };
};
