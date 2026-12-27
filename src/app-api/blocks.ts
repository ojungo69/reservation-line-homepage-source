import type { ContentfulStatusCode } from "hono/utils/http-status";
import { cancelAdminExternalBlock, createAdminExternalBlock } from "../admin/external-blocks";
import { parseStrictIsoOffsetInstantMs } from "../admin/parse-iso-instant";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { getString, scheduleQueueKicks } from "../routes/shared";
import { answer, refuse, type AppRequest } from "./auth";
import { readBlock, shownRange } from "./desk";
import { KEY, numberFor, onlyChair, refuseWriter, settledBy } from "./writes";

// A hold takes time under a few words, for what has no registered customer: a surname heard on the phone, cleaning,
// an errand. Nobody is told. It is the "no bookings" block of the web, and one can take away what the other has made.

const LABEL_LIMIT = 120;
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
/** What draws nothing: a title of only these is a line without a name. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\s\u2800]/gu;

/** Unlike a booking, a hold may lie outside the opening hours, so a time that is refused is a malformed one. */
const REFUSALS: Record<string, readonly [ContentfulStatusCode, string]> = {
  slot_unavailable: [409, "taken"], invalid_transition: [409, "done"], closure_linked: [409, "closure"],
  idempotency_in_progress: [503, "running"], not_found: [404, "gone"], write_failed: [500, "failed"],
  // The chair was replaced in the middle of it. Sent again, the same number takes the new one.
  resource_not_available: [503, "running"]
};

/** The signal is safe to repeat; a first request cut off after its commit never sent it. */
const succeed = async (request: AppRequest, id: string): Promise<Response> => {
  scheduleQueueKicks(request.c, { google: true });
  return answer(request.c, { block: await readBlock(request, id) });
};

const fail = (request: AppRequest, reason: string): Response | Promise<Response> =>
  (reason === "forbidden" ? refuseWriter(request) : refuse(request.c, ...REFUSALS[reason] ?? [400, "invalid"]));

export const createHold = async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request;
  const key = getString(body, "key", 36), storeId = getString(body, "storeId", 64), label = getString(body, "label", 200)?.trim();
  const start = getString(body, "start", 40), end = getString(body, "end", 40), startMs = start ? parseStrictIsoOffsetInstantMs(start) : null;
  if (!key || !KEY.test(key) || !storeId || !label?.replace(UNSEEN, "") || label.length > LABEL_LIMIT || CONTROL.test(label)) return refuse(c, 400, "invalid");
  if (!start || !end || startMs === null || parseStrictIsoOffsetInstantMs(end) === null) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  // The number has its hold, whatever was corrected before sending it again. The app compares it with what it asked for.
  const number = numberFor("hold", key), again = await settledBy(request, number);
  if (again) return succeed(request, again);
  // Things are written down while they go on, or afterwards. What the plan does not show could not be found again.
  const { from, to } = shownRange(nowMs), earliestMs = Date.parse(from), resourceId = await onlyChair(request, storeId);
  if (!resourceId || startMs < earliestMs || startMs >= Date.parse(to)) return refuse(c, 400, "invalid");
  const result = await createAdminExternalBlock({
    db, admin, earliestMs, request: { idempotencyKey: number, storeId, resourceId, startAt: start, endAt: end, title: label }
  });
  // The same number may have succeeded in an overlapping request.
  if (result.ok) return succeed(request, result.externalBlockId);
  const late = await settledBy(request, number);
  return late ? succeed(request, late) : fail(request, result.reason);
};

export const cancelHold = async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body } = request;
  const id = getString({ id: c.req.param("id") }, "id", 128), key = getString(body, "key", 36);
  if (!id || !key || !KEY.test(key)) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const number = numberFor("unhold", key), again = await settledBy(request, number);
  if (again) return again === id ? succeed(request, id) : refuse(c, 400, "invalid");
  const result = await cancelAdminExternalBlock({ db, admin, externalBlockId: id, keepsClosure: true, request: { idempotencyKey: number } });
  if (result.ok || await settledBy(request, number) === id) return succeed(request, id);
  // Still there: it came from Google or Minimo, and is not taken away here.
  return result.reason === "invalid_transition" && await readBlock(request, id) ? refuse(c, 400, "invalid") : fail(request, result.reason);
};
