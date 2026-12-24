import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { verifyCloudflareAccessJwt, type AdminUser } from "../admin/access";
import { errorText } from "../logging";
import { ADMIN_PRIVATE_HEADERS, isObject } from "../routes/shared";
import type { AppEnvironment } from "../routes/types";
import { isAppApiEnabled, type AppApiGroup } from "../runtime-config";
import { readDeviceProof, type DeviceProof } from "./proof";

// Two locks, one inside the other. Cloudflare Access checks the device's own service token before the Worker runs;
// here the same request must also be signed by the key that device was paired with. A new device needs the pairing
// tool: a browser session, however it was obtained, cannot add one.

export type AppContext = Context<AppEnvironment>;
export type AppRequest = { c: AppContext; db: D1Database; admin: AdminUser; deviceId: string; body: Record<string, unknown>; nowMs: number };

type Refusal = "device" | "stopped" | "clock" | "busy" | "off" | "invalid";

const UNUSED_LIMIT_MS = 90 * 24 * 60 * 60 * 1000;
const SEEN_EVERY_MS = 5 * 60 * 1000;

export type DeviceRow = {
  id: string;
  label: string;
  pair_code_hash: string;
  pair_expires_at: string;
  public_key: string | null;
  paired_at: string | null;
  last_seen_at: string | null;
  stopped_at: string | null;
  admin_id: string;
  email: string;
  role: AdminUser["role"];
  staff_member_id: string | null;
  store_id: string | null;
  person_allowed: number;
};

/** Whom a device may belong to; `au` is the person's row. */
export const PERSON_ALLOWED = "(au.active = 1 AND au.is_service_token = 0 AND au.role = 'system_admin')";

const SELECT_DEVICE = `
  SELECT d.id, d.label, d.pair_code_hash, d.pair_expires_at, d.public_key, d.paired_at, d.last_seen_at, d.stopped_at,
    au.id AS admin_id, au.email, au.role, au.staff_member_id, sm.store_id,
    ${PERSON_ALLOWED} AS person_allowed
  FROM app_devices d
  JOIN admin_users au ON au.id = d.admin_user_id
  LEFT JOIN staff_members sm ON sm.id = au.staff_member_id
  WHERE d.access_client_id = ?
`;

export const refuse = (c: AppContext, status: ContentfulStatusCode, error: Refusal | (string & {}), extra?: Record<string, unknown>) =>
  c.json({ ok: false, error, ...extra }, status, ADMIN_PRIVATE_HEADERS);

export const answer = (c: AppContext, body: Record<string, unknown>) => c.json({ ok: true, ...body }, 200, ADMIN_PRIVATE_HEADERS);

const limitBody = bodyLimit({ maxSize: 64 * 1024, onError: (c) => refuse(c as AppContext, 413, "invalid") });

const parseBody = (bytes: ArrayBuffer): Record<string, unknown> | null => {
  if (bytes.byteLength === 0) return {};
  try {
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return isObject(body) ? body : null;
  } catch {
    return null;
  }
};

/** Everything that can be refused without touching the database, then the one row this request is about. */
export const openRequest = async (c: AppContext, group: AppApiGroup): Promise<
  | { ok: true; db: D1Database; row: DeviceRow; body: Record<string, unknown> | null; proof: Extract<DeviceProof, { ok: true }>; nowMs: number }
  | { ok: false; response: Response }
> => {
  const no = (status: ContentfulStatusCode, error: Refusal) => ({ ok: false, response: refuse(c, status, error) }) as const;

  // Hono matches the decoded path; Access and the log templates see the raw one. Only the plain spelling is served.
  const { pathname, search } = new URL(c.req.raw.url);
  if (pathname !== c.req.path || search || !isAppApiEnabled(c.env, group) || !c.env.DB) return no(404, "off");

  const access = await verifyCloudflareAccessJwt({ token: c.req.header("Cf-Access-Jwt-Assertion"), env: c.env });
  // A passing fault at Access must not look like a lost pairing, which only the Mac can repair.
  if (!access.ok && access.unavailable) return no(503, "busy");
  if (!access.ok || access.principal.kind !== "service_token") return no(401, "device");
  // A browser adds these by itself; the app never does.
  if (c.req.header("Origin") || c.req.header("Sec-Fetch-Site")) return no(401, "device");

  const tooLong = await limitBody(c, async () => {});
  if (tooLong) return { ok: false, response: tooLong };
  const bytes = await c.req.arrayBuffer();

  const nowMs = Date.now();
  const proof = await readDeviceProof({ proof: c.req.header("X-Device-Auth"), method: c.req.method, url: c.req.raw.url, body: bytes, nowMs });
  if (!proof.ok) return no(401, proof.error);

  const row = await c.env.DB.prepare(SELECT_DEVICE).bind(access.principal.commonName).first<DeviceRow>();
  return row ? { ok: true, db: c.env.DB, row, body: parseBody(bytes), proof, nowMs } : no(401, "device");
};

/** Reading must go on while the database refuses writes, as it does during an export. */
const rememberSeen = async (db: D1Database, { id, last_seen_at }: DeviceRow, now: string) => {
  try {
    await db.prepare("UPDATE app_devices SET last_seen_at = ?, updated_at = ? WHERE id = ? AND stopped_at IS NULL AND last_seen_at IS ?").bind(now, now, id, last_seen_at).run();
  } catch (error) {
    console.warn("[app-api] last-seen write failed", { error: errorText(error) });
  }
};

export type DeviceState = Pick<DeviceRow, "public_key" | "paired_at" | "last_seen_at" | "stopped_at" | "person_allowed">;

const lastSeenMs = (row: DeviceState) => Date.parse(row.last_seen_at ?? row.paired_at ?? "");

/** All a device needs besides the signature. The notices ask the same, so a device that is refused here hears nothing either. */
export const isUsable = (row: DeviceState, nowMs: number): boolean =>
  // An unreadable time compares false, which counts as unused for too long.
  Boolean(row.public_key && row.paired_at && !row.stopped_at && row.person_allowed) && nowMs - lastSeenMs(row) < UNUSED_LIMIT_MS;

/** The gate of every route except pairing. "Stopped" is told only to the device that holds the key. */
export const authenticateDevice = async (c: AppContext, group: AppApiGroup): Promise<
  { ok: true; request: AppRequest } | { ok: false; response: Response }
> => {
  const opened = await openRequest(c, group);
  if (!opened.ok) return opened;
  const { db, row, body, proof, nowMs } = opened;
  if (!row.public_key || !row.paired_at || !await proof.signedBy(row.public_key)) return { ok: false, response: refuse(c, 401, "device") };
  if (row.stopped_at) return { ok: false, response: refuse(c, 401, "stopped") };
  if (!isUsable(row, nowMs)) return { ok: false, response: refuse(c, 401, "device") };
  if (!body) return { ok: false, response: refuse(c, 400, "invalid") };
  if (!row.last_seen_at || nowMs - lastSeenMs(row) > SEEN_EVERY_MS) await rememberSeen(db, row, new Date(nowMs).toISOString());

  const admin: AdminUser = { id: row.admin_id, email: row.email, role: row.role, staff_member_id: row.staff_member_id, store_id: row.store_id, deviceId: row.id };
  return { ok: true, request: { c, db, admin, deviceId: row.id, body, nowMs } };
};
