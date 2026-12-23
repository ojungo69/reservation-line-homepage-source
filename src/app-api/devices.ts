import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { sha256Hex } from "../crypto-utils";
import { getString } from "../routes/shared";
import { answer, openRequest, refuse, type AppContext, type AppRequest } from "./auth";

const PUBLIC_KEY = /^[\w-]{87}$/;
const PUSH_TOKEN = /^[0-9a-f]{1,200}$/;
const isInstant = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/**
 * The first contact of a new device: it hands over its public key together with the code from the QR.
 * That alone gives it nothing. Someone at the Mac compares the digits both sides show and pairs that one key.
 * The app repeats the same request until the answer turns to "paired".
 */
export const pairDevice = async (c: AppContext): Promise<Response> => {
  const opened = await openRequest(c, "read");
  if (!opened.ok) return opened.response;
  const { db, row, proof, nowMs } = opened, body = opened.body ?? {};
  const refused = () => refuse(c, 401, "device");

  const code = getString(body, "code", 100), publicKey = getString(body, "publicKey", 87);
  if (!code || !publicKey || !PUBLIC_KEY.test(publicKey) || !await proof.signedBy(publicKey)) return refused();
  if (await sha256Hex(code) !== row.pair_code_hash || row.stopped_at || !row.person_allowed) return refused();
  // Only the key that came first; a second reader of the same QR is turned away.
  if (row.public_key && row.public_key !== publicKey) return refused();

  // Also after the ten minutes: the app may have been asleep while the Mac confirmed it.
  if (row.paired_at) return answer(c, { state: "paired", label: row.label });

  const now = new Date(nowMs).toISOString();
  const stored = await db.prepare(`
    UPDATE app_devices SET public_key = ?, model = ?, app_version = ?, updated_at = ?
    WHERE id = ? AND paired_at IS NULL AND stopped_at IS NULL AND julianday(pair_expires_at) > julianday(?)
      AND (public_key IS NULL OR public_key = ?)
  `).bind(publicKey, getString(body, "model", 60) ?? null, getString(body, "appVersion", 60) ?? null, now, row.id, now, publicKey).run();
  if (stored.meta.changes === 1) return answer(c, { state: "waiting", label: row.label });
  // Or the Mac confirmed this very key a moment ago.
  const paired = await db.prepare("SELECT 1 FROM app_devices WHERE id = ? AND public_key = ? AND paired_at IS NOT NULL AND stopped_at IS NULL").bind(row.id, publicKey).first();
  return paired ? answer(c, { state: "paired", label: row.label }) : refused();
};

/** Where to send this device's notifications, and when its build stops opening. Safe to repeat. */
export const updateDevice = async ({ c, db, admin, deviceId, body, nowMs }: AppRequest): Promise<Response> => {
  const { pushToken, pushEnvironment, expiresAt } = body;
  const hasAddress = typeof pushToken === "string" && PUSH_TOKEN.test(pushToken) && (pushEnvironment === "production" || pushEnvironment === "sandbox");
  if (!hasAddress && pushToken !== null) return refuse(c, 400, "invalid");
  if (expiresAt !== undefined && !isInstant(expiresAt)) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");
  // What was left out keeps its value: the warning before a build expires depends on that date.
  const stored = await db.prepare(`
    UPDATE app_devices SET push_token = ?, push_environment = ?, app_version = COALESCE(?, app_version), app_expires_at = COALESCE(?, app_expires_at), updated_at = ?
    WHERE id = ? AND stopped_at IS NULL
  `).bind(
    hasAddress ? pushToken : null, hasAddress ? pushEnvironment : null, getString(body, "appVersion", 60) ?? null,
    isInstant(expiresAt) ? new Date(expiresAt).toISOString() : null, new Date(nowMs).toISOString(), deviceId
  ).run();
  return stored.meta.changes === 1 ? answer(c, {}) : refuse(c, 401, "stopped");
};
