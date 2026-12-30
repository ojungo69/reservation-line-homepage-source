import type { WorkerBindings } from "../bindings";
import { countLineSendsSince, readLineQuotaStatus } from "../line/quota";

/** What the customer will get when the button is pressed. A forecast made before sending, never "we told them". */
export type Tell = "line" | "none" | "unlikely";

/**
 * How the month's LINE quota stands. Once it is used up the sender drops customer messages unsent,
 * so promising one would leave the customer uninformed.
 */
export const readDelivery = async (db: D1Database, env: Partial<WorkerBindings>, now?: () => number): Promise<Tell> => {
  const status = await readLineQuotaStatus({ db, env, now });
  if (status?.limit == null) return "line";
  const used = status.used + await countLineSendsSince(db, status.asOf);
  if (used >= status.limit) return "none";
  return used >= status.softCap ? "unlikely" : "line";
};

/** LINE accepts a message to someone who blocked the account and delivers nothing. */
export const tellFor = (friendStatus: string | null, delivery: Tell): Tell => (friendStatus === "friend" ? delivery : "none");
