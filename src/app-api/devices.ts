import { parseStrictIsoOffsetInstantMs } from "../admin/parse-iso-instant";
import { isAdminMutationRateLimited } from "../admin/settings-route-helpers";
import { sha256Hex } from "../crypto-utils";
import { getString } from "../routes/shared";
import { answer, openRequest, refuse, type AppContext, type AppRequest } from "./auth";

// 65 bytes leave two bits of the last character unused. Only zeros there, so that one key has one spelling.
const PUBLIC_KEY = /^[\w-]{86}[AEIMQUYcgkosw048]$/;
const PUSH_TOKEN = /^[0-9a-f]{1,200}$/;
/** Only for people to read: a blank one and one the table would refuse are left out, like one that is too long. */
const note = (body: Record<string, unknown>, name: string) => {
  const text = getString(body, name, 60);
  return !text?.trim() || text.includes("\0") ? null : text;
};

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
      AND (public_key = ? OR (public_key IS NULL AND NOT EXISTS (SELECT 1 FROM app_devices WHERE public_key = ?)))
  `).bind(publicKey, note(body, "model"), note(body, "appVersion"), now, row.id, now, publicKey, publicKey).run();
  if (stored.meta.changes === 1) return answer(c, { state: "waiting", label: row.label });
  // Or the Mac confirmed this very key a moment ago.
  const paired = await db.prepare("SELECT 1 FROM app_devices WHERE id = ? AND public_key = ? AND paired_at IS NOT NULL AND stopped_at IS NULL").bind(row.id, publicKey).first();
  return paired ? answer(c, { state: "paired", label: row.label }) : refused();
};

/** Where to send this device's notifications, and when its build stops opening. Safe to repeat. */
export const updateDevice = async ({ c, db, admin, deviceId, body, nowMs }: AppRequest): Promise<Response> => {
  const { pushToken, pushEnvironment, expiresAt } = body, version = note(body, "appVersion"), expiresMs = typeof expiresAt === "string" ? parseStrictIsoOffsetInstantMs(expiresAt) : null;
  const hasAddress = typeof pushToken === "string" && PUSH_TOKEN.test(pushToken) && (pushEnvironment === "production" || pushEnvironment === "sandbox");
  // Left out while the app waits for its address: the one that is stored may still work, and null would forget it.
  const keepsAddress = pushToken === undefined && pushEnvironment === undefined && (version !== null || expiresMs !== null);
  if (!hasAddress && !keepsAddress && pushToken !== null) return refuse(c, 400, "invalid");
  if (expiresAt !== undefined && expiresMs === null) return refuse(c, 400, "invalid");
  if (await isAdminMutationRateLimited(c, db, admin.id)) return refuse(c, 429, "wait");
  // What was left out keeps its value: the warning before a build expires depends on that date.
  const stored = await db.prepare(`
    UPDATE app_devices SET ${keepsAddress ? "" : "push_token = ?, push_environment = ?, "}app_version = COALESCE(?, app_version), app_expires_at = COALESCE(?, app_expires_at), updated_at = ?
    WHERE id = ? AND stopped_at IS NULL
  `).bind(
    ...(keepsAddress ? [] : [hasAddress ? pushToken : null, hasAddress ? pushEnvironment : null]), version,
    expiresMs === null ? null : new Date(expiresMs).toISOString(), new Date(nowMs).toISOString(), deviceId
  ).run();
  return stored.meta.changes === 1 ? answer(c, {}) : refuse(c, 401, "stopped");
};
