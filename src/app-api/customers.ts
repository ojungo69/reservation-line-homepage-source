import { createAdminCustomer, CUSTOMER_MATCH_LIMIT, findMatchingCustomers, parseCreateCustomerFields } from "../admin/customer-create";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { isAcceptedPhoneForWrite } from "../admin/shared";
import { answer, refuse, type AppRequest } from "./auth";
import { fail, KEY, numberFor, registrationFor } from "./writes";

const FIELDS = ["key", "name", "kana", "phone", "seen"];

// Without the error itself: its text could quote what was entered.
const noteFailure = (reason: string) => console.error("[app-api] registering a customer failed", { reason });

export const registerCustomer = async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request;
  const { key, name, kana, phone, seen = [] } = body;
  if (Object.keys(body).some((field) => !FIELDS.includes(field)) || typeof key !== "string" || !KEY.test(key) ||
      typeof name !== "string" || (kana !== undefined && typeof kana !== "string") || (phone !== undefined && typeof phone !== "string") ||
      !Array.isArray(seen) || seen.length > CUSTOMER_MATCH_LIMIT || seen.some((id) => typeof id !== "string" || !id.trim() || id.length > 64)) {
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
