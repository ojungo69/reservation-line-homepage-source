import { parseStrictIsoOffsetInstantMs } from "../admin/parse-iso-instant";
import { createAdminReservation } from "../admin/reservation-create";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { actingDevice } from "../admin/write-authorization";
import { bookingOfPlanSql, isMinimoTitleSql } from "../google/calendar-memos";
import { bookedPlanStatements, readHandWrittenPlan, type HandWrittenPlan } from "../google/import-sync";
import { defaultGoogleCalendarAccessTokenProvider } from "../google/service-account";
import { defaultOutboundFetcher } from "../outbound-timeout";
import { getString, getStringArray } from "../routes/shared";
import { safeCaptureException } from "../sentry-helpers";
import { refuse, type AppRequest } from "./auth";
import { blockLabel, BLOCKS } from "./desk";
import { answerMade, fail, KEY, numberFor, onlyChair, settledBy } from "./writes";

// Staff write "18:00 Yamada, full body" in Google. The import holds the time, but nobody knows whose it is. Here the plan's
// block gives its time to a booking, in one batch. The plan itself stays in Google, where a person deletes it: until then it
// is a memo over the booking, and its block keeps whatever it has beyond the booking (specs/038-app-adopt).

type PlanRow = {
  id: string; store_id: string; resource_id: string; source: string; title_snapshot: string | null; start_at: string; end_at: string;
  calendar_id: string; event_id: string; etag: string | null; isCopy: number; booking_id: string | null;
};

/** The block of a plan, only while the import's record and the shop's calendar agree with it. */
const readPlan = ({ db }: AppRequest, id: string) => db.prepare(`
  SELECT b.id, b.store_id, b.resource_id, b.source, b.title_snapshot, b.start_at, b.end_at,
    e.calendar_id, e.google_event_id AS event_id, e.google_etag AS etag, ${isMinimoTitleSql("COALESCE(b.title_snapshot, '')")} AS isCopy,
    ${bookingOfPlanSql("e")} AS booking_id
  FROM external_blocks b
  JOIN stores s ON s.id = b.store_id
  JOIN google_calendar_events e ON e.calendar_id = s.google_calendar_id AND e.google_event_id = b.google_event_id
    AND e.external_block_id = b.id AND e.store_id = b.store_id AND e.status = 'active'
  WHERE b.id = ? AND b.source = 'google_calendar' AND b.status = 'active'
`).bind(id).first<PlanRow>();

/** The event as Google has it now, or undefined when Google has not said so within five seconds, its token included. */
const askGoogle = async ({ c }: AppRequest, plan: PlanRow): Promise<HandWrittenPlan | null | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("google_plan_timeout:5000ms")), 5_000); });
  const ask = async () => {
    const { GOOGLE_SERVICE_ACCOUNT_EMAIL = "", GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY = "" } = c.env;
    const accessToken = await defaultGoogleCalendarAccessTokenProvider({ GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY }, defaultOutboundFetcher, Date.now);
    return accessToken ? readHandWrittenPlan({ calendarId: plan.calendar_id, eventId: plan.event_id, accessToken, fetcher: defaultOutboundFetcher }) : undefined;
  };
  try {
    return await Promise.race([ask(), late]);
  } catch (error) {
    safeCaptureException(error, { tags: { component: "app-api", operation: "ask_google_for_plan" } });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
};

const isSame = (plan: PlanRow, event: HandWrittenPlan) =>
  event.startAt === plan.start_at && event.endAt === plan.end_at && event.title === plan.title_snapshot && event.etag === plan.etag;

const letGo = ({ db, admin }: AppRequest, plan: PlanRow, event: HandWrittenPlan, nowIso: string) => (booking: { id: string; endAt: string }): D1PreparedStatement[] => {
  const released = "FROM slot_locks WHERE owner_type = 'external_block' AND owner_id = ? AND slot_at < ?";
  return [
    db.prepare(`
      UPDATE external_blocks
      SET status = CASE WHEN end_at > ?1 THEN 'active' ELSE 'cancelled' END, start_at = CASE WHEN end_at > ?1 THEN ?1 ELSE start_at END, updated_at = ?2
      WHERE id = ?3 AND source = 'google_calendar' AND status = 'active' AND resource_id = ?4 AND start_at = ?5 AND end_at = ?6 AND title_snapshot IS ?7
        AND EXISTS (
          SELECT 1 FROM google_calendar_events e
          WHERE e.calendar_id = ?8 AND e.google_event_id = ?9 AND e.google_etag = ?10
            AND e.external_block_id = external_blocks.id AND e.store_id = external_blocks.store_id AND e.status = 'active'
            AND ${bookingOfPlanSql("e")} IS NULL
        )
    `).bind(booking.endAt, nowIso, plan.id, plan.resource_id, plan.start_at, plan.end_at, plan.title_snapshot, plan.calendar_id, plan.event_id, event.etag),
    // The invalid scope breaks the batch, as in bookingCatalogGuard. Directly after the UPDATE.
    db.prepare(`
      INSERT INTO idempotency_keys (id, scope, idempotency_key, status, expires_at) SELECT ?, 'plan_changed', 'plan_guard', 'started', ? WHERE changes() != 1
    `).bind(crypto.randomUUID(), nowIso),
    db.prepare(`
      INSERT INTO slot_lock_history (id, slot_lock_id, store_id, resource_id, old_slot_at, old_owner_id, action, actor_type, actor_id, reason)
      SELECT lower(hex(randomblob(16))), id, store_id, resource_id, slot_at, owner_id, 'released', 'staff', ?, 'plan_made_a_booking' ${released}
    `).bind(admin.id, plan.id, booking.endAt),
    db.prepare(`DELETE ${released}`).bind(plan.id, booking.endAt),
    ...bookedPlanStatements({ db, storeId: plan.store_id, calendarId: plan.calendar_id, plan: event, blockId: plan.id, reservationId: booking.id }),
    db.prepare(`
      INSERT INTO audit_logs (id, actor_type, actor_id, action, target_type, target_id, metadata_json)
      VALUES (?, 'staff', ?, 'admin_plan_made_a_booking', 'external_block', ?, ?)
    `).bind(crypto.randomUUID(), admin.id, plan.id, JSON.stringify({ reservationId: booking.id, storeId: plan.store_id, ...actingDevice(admin) }))
  ];
};

export const bookPlan = async (request: AppRequest): Promise<Response> => {
  const { c, db, admin, body, nowMs } = request;
  const id = getString({ id: c.req.param("id") }, "id", 128), key = getString(body, "key", 36), customerId = getString(body, "customerId", 64);
  const serviceIds = getStringArray(body, "menuIds", 12, 128), seen = body.seen as Record<string, unknown> | null | undefined;
  if (!id || !key || !KEY.test(key) || !customerId || !seen || typeof seen !== "object") return refuse(c, 400, "invalid");
  if (!serviceIds || serviceIds.length !== (body.menuIds as unknown[]).length || (body.tell !== undefined && typeof body.tell !== "boolean")) return refuse(c, 400, "invalid");
  const start = getString(seen, "start", 40), end = getString(seen, "end", 40), startMs = start ? parseStrictIsoOffsetInstantMs(start) : null, endMs = end ? parseStrictIsoOffsetInstantMs(end) : null;
  if (startMs === null || endMs === null || typeof seen.label !== "string") return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");

  const number = numberFor("adopt", key), again = await settledBy(request, number);
  if (again) return answerMade(request, again, customerId, true);

  // Sent twice, the same number may have made the booking meanwhile.
  const unlessMade = async (refusal: () => Response | Promise<Response>) => {
    const own = await settledBy(request, number);
    return own ? answerMade(request, own, customerId, true) : refusal();
  };
  // Not what the person saw. Or it is a booking already: then the answer has that one. If it is this number's own, the number
  // is found below, as it is read later.
  const refuseChanged = async () => {
    const made = (await db.prepare(`${BLOCKS} WHERE b.id = ?`).bind(id).first<{ booking_id: string | null }>())?.booking_id;
    return unlessMade(() => fail(request, made ? "invalid_transition" : "version_conflict", made ?? undefined));
  };
  const plan = await readPlan(request, id);
  if (!plan || plan.booking_id || Date.parse(plan.start_at) !== startMs || Date.parse(plan.end_at) !== endMs || blockLabel(plan) !== seen.label) return refuseChanged();
  if (plan.isCopy || await onlyChair(request, plan.store_id) !== plan.resource_id) return refuse(c, 400, "invalid");
  const event = await askGoogle(request, plan);
  if (event === undefined) return unlessMade(() => refuse(c, 503, "google_unsure"));
  // Google tells the import of a change by itself.
  if (!event || !isSame(plan, event)) return refuseChanged();

  const result = await createAdminReservation({
    db, admin, lineChannelId: c.env.LINE_CHANNEL_ID, quiet: body.tell !== true,
    takesPlan: { calendarId: plan.calendar_id, release: letGo(request, plan, event, new Date(nowMs).toISOString()) },
    request: { idempotencyKey: number, source: "phone_admin", origin: "walk_in", storeId: plan.store_id, serviceIds, resourceId: plan.resource_id, startAt: plan.start_at, customerId }
  });
  if (result.ok) return answerMade(request, result.reservationId, customerId, true);
  // The batch does not say which of its conditions failed. Whatever came first, here or in Google, has changed the plan.
  const now = await readPlan(request, id);
  return now && !now.booking_id && isSame(now, event) ? fail(request, result.reason) : refuseChanged();
};
