import { customerArchiveStatements, withdrawalStatus } from "../admin/customer-actions";
import { createAdminCustomer, CUSTOMER_MATCH_LIMIT, findMatchingCustomers, parseCreateCustomerFields, unseenCustomerGuard } from "../admin/customer-create";
import { customerProfileStatements, isCustomerTimeConflict, parseCustomerMemo, validateProfileFields } from "../admin/customer-profile";
import {
  buildCreateContext, expiredSettingsIdempotencyStatement, startedIdempotencyStatement, succeededIdempotencyStatement
} from "../admin/settings-common";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { isAcceptedPhoneForWrite } from "../admin/shared";
import { adminWriteGuard, adminWriteWasRevoked } from "../admin/write-authorization";
import { getString, isObject, scheduleQueueKicks } from "../routes/shared";
import { captureBatchWriteFailure } from "../sentry-helpers";
import { customerDetails, readCustomer } from "./bookings";
import { answer, refuse, type AppRequest } from "./auth";
import { fail, KEY, numberFor, profileFor, profileHash, registrationFor } from "./writes";

const validSeen = (seen: unknown): seen is string[] =>
  Array.isArray(seen) && seen.length <= CUSTOMER_MATCH_LIMIT && seen.every((id) => typeof id === "string" && id.trim() && id.length <= 64);

const FIELDS = ["key", "name", "kana", "phone", "seen"];

// Without the error itself: its text could quote what was entered.
const noteFailure = (step: string) => console.error("[app-api] registering a customer failed", { step });

export const registerCustomer = async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request;
  const { key, name, kana, phone, seen = [] } = body;
  if (Object.keys(body).some((field) => !FIELDS.includes(field)) || typeof key !== "string" || !KEY.test(key) ||
      typeof name !== "string" || (kana !== undefined && typeof kana !== "string") || (phone !== undefined && typeof phone !== "string") ||
      !validSeen(seen)) {
    return refuse(c, 400, "invalid");
  }
  const number = numberFor("register", key);
  const customer = { idempotencyKey: number, displayName: name, displayNameKana: kana, phone };
  const fields = parseCreateCustomerFields(customer);
  if (!fields || (fields.phoneNormalized && !isAcceptedPhoneForWrite(fields.phoneNormalized))) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const previous = async () => {
    const result = await registrationFor(request, number);
    if (!result) return null;
    return result.reason ? fail(request, result.reason) : answer(c, { customerId: result.customerId });
  };
  const check = async () => {
    const again = await previous();
    if (again) return again;
    const matches = await findMatchingCustomers(db, fields);
    if (matches.every(({ id }) => seen.includes(id))) return null;
    // A concurrent send of this number may itself have put the customer on the list.
    return await previous() ?? refuse(c, 409, "similar", { matches: matches.slice(0, CUSTOMER_MATCH_LIMIT), more: matches.length > CUSTOMER_MATCH_LIMIT });
  };

  try {
    const refusalOrReplay = await check();
    if (refusalOrReplay) return refusalOrReplay;
    const result = await createAdminCustomer({ db, admin, request: customer, seen, now: () => nowMs });
    if (result.ok) return answer(c, { customerId: result.customerId });
    if (result.reason === "forbidden") return await fail(request, result.reason);
    const again = await check();
    if (again) return again;
    noteFailure(result.reason);
    return await fail(request, result.reason);
  } catch {
    noteFailure("unreadable");
    return refuse(c, 500, "failed");
  }
};

const PROFILE = {
  name: ["displayName", "display_name"], kana: ["displayNameKana", "display_name_kana"],
  phone: ["phone", "phone_normalized"], memo: ["memo", "memo"], allergy: ["allergyNotes", "allergy_notes"]
} as const;
type Field = keyof typeof PROFILE;

const parseEdit = async ({ c, body }: AppRequest, id: string) => {
  const { was, set, seen = [] } = body;
  if (Object.keys(body).some((key) => !["key", "was", "set", "seen"].includes(key)) || !validSeen(seen) ||
      !isObject(was) || Array.isArray(was) || !isObject(set) || Array.isArray(set)) return refuse(c, 400, "invalid");
  const keys = Object.keys(set) as Field[];
  if (!keys.length || keys.length !== Object.keys(was).length) return refuse(c, 400, "invalid");

  const input: Record<string, unknown> = {}, expected: Record<string, string | null> = {};
  for (const key of keys) {
    if (!Object.hasOwn(PROFILE, key) || !Object.hasOwn(was, key)) return refuse(c, 400, "invalid");
    const old = was[key], value = set[key];
    if ((typeof old !== "string" && (key === "name" || old !== null)) || (value !== null && typeof value !== "string")) {
      return refuse(c, 400, "invalid", { field: key });
    }
    const [field, column] = PROFILE[key];
    input[field] = value;
    expected[column] = old;
  }
  const fields = await validateProfileFields(input);
  if (!fields.ok) return refuse(c, 400, "invalid", { field: keys.find((key) => PROFILE[key][0] === fields.field) });
  if ("memo" in input) {
    const memo = parseCustomerMemo(input.memo as string | null);
    if (memo === undefined) return refuse(c, 400, "invalid", { field: "memo" });
    fields.values.memo = memo;
  }
  for (const key of keys) {
    const value = fields.values[PROFILE[key][1]];
    if (value === undefined || value === was[key]) return refuse(c, 400, "invalid", { field: key });
  }
  const { display_name: displayName, phone_normalized: phoneNormalized } = fields.values;
  const match = displayName || phoneNormalized ? { displayName, phoneNormalized, excludeId: id } : null;
  return { fields, expected, match, seen, keys, was };
};

type Edit = Exclude<Awaited<ReturnType<typeof parseEdit>>, Response>;

const editFailure = async (request: AppRequest, id: string, edit: Edit, error: unknown) => {
  const { c, db } = request;
  const details = await customerDetails(request, id);
  if (!details?.can.edit) return refuse(c, 404, "gone");
  const { name, kana } = details.customer;
  const current = { name, kana, phone: details.phone, ...details.notes };
  const fields = edit.keys.filter((key) => edit.was[key] !== current[key]);
  if (fields.length) return refuse(c, 409, "changed", { fields, current });
  if (edit.match) {
    const matches = await findMatchingCustomers(db, edit.match);
    if (matches.some(({ id }) => !edit.seen.includes(id))) {
      return refuse(c, 409, "similar", { matches: matches.slice(0, CUSTOMER_MATCH_LIMIT), more: matches.length > CUSTOMER_MATCH_LIMIT });
    }
  }
  return fail(request, isCustomerTimeConflict(error) ? "customer_time_conflict" : "write_failed");
};

const withdrawalFailure = async ({ db, c }: AppRequest, id: string, nowIso: string) => {
  const row = await withdrawalStatus(db, id, nowIso).first<{ refusal: string | null }>();
  if (!row) return refuse(c, 404, "gone");
  const { refusal } = row;
  if (!refusal) return refuse(c, 500, "failed");
  if (refusal === "forbidden") return refuse(c, 403, refusal);
  if (["booking", "visit", "line", "merge"].includes(refusal)) return refuse(c, 409, "linked", { reason: refusal });
  return refuse(c, 409, refusal);
};

const changeCustomer = async (request: AppRequest, operation: "profile" | "withdraw"): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request;
  const id = getString({ id: c.req.param("id") }, "id", 128), { key } = body;
  if (!id || typeof key !== "string" || !KEY.test(key) || (operation === "withdraw" && Object.keys(body).length !== 1)) {
    return refuse(c, 400, "invalid");
  }
  const edit = operation === "profile" ? await parseEdit(request, id) : null;
  if (edit instanceof Response) return edit;
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const number = numberFor(operation, key);
  const success = (replayed: boolean) => {
    if (!edit) return answer(c, { customerId: id });
    // A replay can have a different body, and the original rename may have committed before the signal was sent.
    if (replayed || edit.fields.changes.display_name_updated) scheduleQueueKicks(c, { google: true });
    return readCustomer(request);
  };
  const previous = async () => {
    const result = await profileFor(request, number);
    if (!result) return null;
    if (result.reason) return fail(request, result.reason);
    return result.customerId === id ? success(true) : refuse(c, 409, "done");
  };

  try {
    const again = await previous();
    if (again) return again;
    const { nowIso, expiresAt, idempotencyId } = buildCreateContext(() => nowMs);
    const requestHash = await profileHash(request, number, id);
    const statements = edit
      ? customerProfileStatements(db, admin, id, edit.fields, { nowIso, number, was: edit.expected }).statements
      : customerArchiveStatements(db, admin, id, nowIso, { action: "withdraw", number });
    try {
      await db.batch([
        adminWriteGuard(db, admin),
        expiredSettingsIdempotencyStatement({ db, key: number, requestHash, targetType: "customer", nowIso }),
        startedIdempotencyStatement({ db, id: idempotencyId, key: number, requestHash, expiresAt, nowIso }),
        ...(edit?.match ? [unseenCustomerGuard(db, edit.match, edit.seen, nowIso)] : []),
        ...statements,
        succeededIdempotencyStatement({ db, idempotencyId, targetType: "customer", targetId: id, nowIso }),
        db.prepare(`INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at)
          SELECT ?, 'profile_incomplete', 'profile_guard', 'started', ? WHERE changes() != 1`).bind(crypto.randomUUID(), nowIso)
      ]);
    } catch (error) {
      if (await adminWriteWasRevoked(db, admin, error)) return await fail(request, "forbidden");
      const replay = await previous();
      if (replay) return replay;
      const failure = edit ? await editFailure(request, id, edit, error) : await withdrawalFailure(request, id, nowIso);
      if (failure.status === 500) {
        // A database error can quote the submitted customer fields.
        captureBatchWriteFailure(new Error("Customer write failed"), { component: "customer-actions", op: "batch_write_failed", helper: operation });
      }
      return failure;
    }
    return await success(false);
  } catch {
    captureBatchWriteFailure(new Error("Customer write failed"), { component: "customer-actions", op: "batch_write_failed", helper: operation });
    return refuse(c, 500, "failed");
  }
};

export const editCustomer = (request: AppRequest) => changeCustomer(request, "profile");
export const withdrawCustomer = (request: AppRequest) => changeCustomer(request, "withdraw");
