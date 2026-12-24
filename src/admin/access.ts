import { cancelUnreadBody } from "../outbound-timeout";
import type { WorkerBindings } from "../bindings";
import { isNonEmptyString } from "./reservation-time-utils";
import { errorText } from "../logging";

export type AdminRole = "staff" | "owner" | "system_admin";

export type AdminUser = {
  id: string;
  email: string;
  role: AdminRole;
  staff_member_id: string | null;
  store_id: string | null;
  /** Set only for a request signed by a device of the operators' app; its writes also require that device. */
  deviceId?: string;
};

export type AdminAuthResult =
  | {
      ok: true;
      admin: AdminUser;
    }
  | {
      ok: false;
      reason: "admin_auth_failed" | "admin_not_registered";
    };

type AccessJwtHeader = {
  alg?: unknown;
  kid?: unknown;
};

type AccessJwtPayload = {
  aud?: unknown;
  iss?: unknown;
  email?: unknown;
  sub?: unknown;
  // Cloudflare Access Service Tokens carry an empty email/sub and identify the
  // Service Token Client ID via common_name (verified against Cloudflare docs,
  // 2026-05-16). See classifyAccessPrincipal() for the principal kinds.
  common_name?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
};

type AccessPrincipal =
  | { kind: "human"; email: string; sub: string }
  | { kind: "service_token"; commonName: string };

type AccessJwks = {
  keys?: unknown;
};

type AdminUserRow = {
  id: string;
  email: string;
  role: AdminRole;
  staff_member_id: string | null;
  store_id: string | null;
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const CLOCK_SKEW_SECONDS = 60;
const LAST_SEEN_UPDATE_INTERVAL_MS = 5 * 60 * 1000;
const ACCESS_JWKS_TIMEOUT_MS = 5_000;
const ACCESS_JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const ACCESS_JWKS_FORCE_REFRESH_COOLDOWN_MS = 60 * 1000;

type CachedAccessJwks = {
  keys: JsonWebKey[];
  expiresAtMs: number;
  forceRefreshAfterMs: number;
};

type AccessJwksResult = {
  keys: JsonWebKey[];
  fromCache: boolean;
  canForceRefresh: boolean;
};

type ParsedAccessJwt = {
  kid: string;
  payload: AccessJwtPayload;
  signingInput: string;
  signaturePart: string;
};

const accessJwksCaches = new WeakMap<typeof fetch, Map<string, CachedAccessJwks>>();

const callFetcher = (
  fetcher: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]
) => Reflect.apply(fetcher, globalThis, [input, init]);

const normalizeTeamDomain = (value: string | undefined) => {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
};

const base64UrlToBytes = (value: string) => {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.codePointAt(index) ?? 0;
  }
  return bytes;
};

export const decodeJsonPart = <T>(part: string): T | undefined => {
  try {
    return JSON.parse(textDecoder.decode(base64UrlToBytes(part))) as T;
  } catch {
    return undefined;
  }
};

const hasAudience = (audience: unknown, expected: string) => {
  if (typeof audience === "string") {
    return audience === expected;
  }
  if (Array.isArray(audience)) {
    return audience.includes(expected);
  }
  return false;
};

const verifyJwtSignature = async (
  signingInput: string,
  signaturePart: string,
  jwk: JsonWebKey
) => {
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256"
      },
      false,
      ["verify"]
    );

    return crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64UrlToBytes(signaturePart),
      textEncoder.encode(signingInput)
    );
  } catch {
    return false;
  }
};

// Validates JWT envelope claims that are independent of which principal type
// (human IdP vs Service Token) issued the token: iss, aud, exp, nbf, iat.
// Principal claims (email/sub/common_name) are classified separately in
// classifyAccessPrincipal so that downstream code can branch on principal kind
// without retrofitting principal-shape assumptions into the envelope check.
const validateAccessJwtEnvelope = (
  payload: AccessJwtPayload,
  teamDomain: string,
  accessAud: string,
  nowSeconds: number
): boolean => {
  if (payload.iss !== teamDomain) {
    return false;
  }
  if (!hasAudience(payload.aud, accessAud)) {
    return false;
  }
  if (typeof payload.exp !== "number" || payload.exp <= nowSeconds - CLOCK_SKEW_SECONDS) {
    return false;
  }
  if (typeof payload.nbf === "number" && payload.nbf > nowSeconds + CLOCK_SKEW_SECONDS) {
    return false;
  }
  if (typeof payload.iat === "number" && payload.iat > nowSeconds + CLOCK_SKEW_SECONDS) {
    return false;
  }
  return true;
};

// Classifies the JWT principal as either a human IdP authentication (email + sub)
// or a Cloudflare Access Service Token (empty email/sub, common_name = Client ID).
// Mixed/partial shapes are rejected as undefined so the caller can fail closed.
const classifyAccessPrincipal = (payload: AccessJwtPayload): AccessPrincipal | undefined => {
  const { email, sub, common_name: commonName } = payload;
  const emailValid = isNonEmptyString(email, 320);
  const subValid = isNonEmptyString(sub, 256);
  const commonNameValid = isNonEmptyString(commonName, 256);

  if (emailValid && subValid && !commonNameValid) {
    return { kind: "human", email, sub };
  }
  if (!emailValid && !subValid && commonNameValid) {
    return { kind: "service_token", commonName };
  }
  return undefined;
};

const jwksCacheForFetcher = (fetcher: typeof fetch) => {
  const existing = accessJwksCaches.get(fetcher);
  if (existing) {
    return existing;
  }
  const next = new Map<string, CachedAccessJwks>();
  accessJwksCaches.set(fetcher, next);
  return next;
};

const fetchAccessJwks = async (input: {
  teamDomain: string;
  fetcher: typeof fetch;
  nowMs: number;
  forceRefresh?: boolean;
}): Promise<AccessJwksResult | undefined> => {
  const cache = jwksCacheForFetcher(input.fetcher);
  const cached = cache.get(input.teamDomain);
  if (!input.forceRefresh && cached && cached.expiresAtMs > input.nowMs) {
    return {
      keys: cached.keys,
      fromCache: true,
      canForceRefresh: cached.forceRefreshAfterMs <= input.nowMs
    };
  }

  if (input.forceRefresh && cached) {
    cache.set(input.teamDomain, {
      ...cached,
      forceRefreshAfterMs: input.nowMs + ACCESS_JWKS_FORCE_REFRESH_COOLDOWN_MS
    });
  }

  let jwks: AccessJwks;
  try {
    const response = await callFetcher(
      input.fetcher,
      `${input.teamDomain}/cdn-cgi/access/certs`,
      { signal: AbortSignal.timeout(ACCESS_JWKS_TIMEOUT_MS) }
    );
    if (!response.ok) {
      await cancelUnreadBody(response);
      return undefined;
    }
    jwks = await response.json<AccessJwks>();
  } catch {
    return undefined;
  }
  const keys = Array.isArray(jwks?.keys)
    ? jwks.keys.filter((key): key is JsonWebKey => typeof key === "object" && key !== null)
    : [];
  if (keys.length === 0) {
    return undefined;
  }
  cache.set(input.teamDomain, {
    keys,
    expiresAtMs: input.nowMs + ACCESS_JWKS_CACHE_TTL_MS,
    forceRefreshAfterMs: input.forceRefresh
      ? input.nowMs + ACCESS_JWKS_FORCE_REFRESH_COOLDOWN_MS
      : input.nowMs
  });

  return {
    keys,
    fromCache: false,
    canForceRefresh: false
  };
};

const findJwkByKid = (keys: JsonWebKey[], kid: string) => {
  return keys.find((key) => (key as { kid?: unknown }).kid === kid);
};

const parseAccessJwt = (token: string): ParsedAccessJwt | undefined => {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return undefined;
  }

  const header = decodeJsonPart<AccessJwtHeader>(parts[0]);
  const payload = decodeJsonPart<AccessJwtPayload>(parts[1]);
  if (!header || !payload || header.alg !== "RS256" || !isNonEmptyString(header.kid, 256)) {
    return undefined;
  }

  return {
    kid: header.kid,
    payload,
    signingInput: `${parts[0]}.${parts[1]}`,
    signaturePart: parts[2]
  };
};

const resolveJwkByKid = async (input: {
  jwks: AccessJwksResult;
  kid: string;
  teamDomain: string;
  fetcher: typeof fetch;
  now: () => number;
}) => {
  const jwk = findJwkByKid(input.jwks.keys, input.kid);
  if (jwk || !input.jwks.fromCache || !input.jwks.canForceRefresh) {
    return {
      jwk,
      jwks: input.jwks
    };
  }

  const refreshedJwks = await fetchAccessJwks({
    teamDomain: input.teamDomain,
    fetcher: input.fetcher,
    nowMs: input.now(),
    forceRefresh: true
  });

  if (!refreshedJwks) {
    return {
      jwk: undefined,
      jwks: input.jwks
    };
  }

  return {
    jwk: findJwkByKid(refreshedJwks.keys, input.kid),
    jwks: refreshedJwks
  };
};

const verifyAccessJwtSignature = async (input: {
  jwk: JsonWebKey;
  jwks: AccessJwksResult;
  kid: string;
  signingInput: string;
  signaturePart: string;
  teamDomain: string;
  fetcher: typeof fetch;
  now: () => number;
}) => {
  const signatureValid = await verifyJwtSignature(input.signingInput, input.signaturePart, input.jwk);
  if (signatureValid) {
    return true;
  }
  if (!input.jwks.fromCache || !input.jwks.canForceRefresh) {
    return false;
  }

  const refreshedJwks = await fetchAccessJwks({
    teamDomain: input.teamDomain,
    fetcher: input.fetcher,
    nowMs: input.now(),
    forceRefresh: true
  });
  const refreshedJwk = refreshedJwks ? findJwkByKid(refreshedJwks.keys, input.kid) : undefined;

  return refreshedJwk
    ? verifyJwtSignature(input.signingInput, input.signaturePart, refreshedJwk)
    : false;
};

export async function verifyCloudflareAccessJwt(input: {
  token: string | undefined;
  env: Partial<WorkerBindings>;
  fetcher?: typeof fetch;
  now?: () => number;
}): Promise<
  | {
      ok: true;
      principal: AccessPrincipal;
    }
  | {
      ok: false;
      /** The signing keys could not be fetched, so nothing was learned about the token itself. */
      unavailable?: true;
    }
> {
  const fail = {
    ok: false
  } as const;
  const unavailable = { ok: false, unavailable: true } as const;
  const teamDomain = normalizeTeamDomain(input.env.ACCESS_TEAM_DOMAIN);
  const accessAud = input.env.ACCESS_AUD?.trim();
  if (!input.token || !teamDomain || !accessAud) {
    return fail;
  }

  const parsed = parseAccessJwt(input.token);
  if (!parsed) {
    return fail;
  }

  const now = input.now ?? Date.now;
  if (!validateAccessJwtEnvelope(parsed.payload, teamDomain, accessAud, Math.floor(now() / 1000))) {
    return fail;
  }

  const principal = classifyAccessPrincipal(parsed.payload);
  if (!principal) {
    return fail;
  }

  try {
    // Do NOT replace with `fetch.bind(globalThis)` here: jwksCacheForFetcher keys its WeakMap by
    // fetcher identity, and `bind` returns a fresh function each call, which would defeat the
    // JWKS cache and trigger a fetch per JWT verification.
    const fetcher = input.fetcher ?? fetch;
    const jwks = await fetchAccessJwks({
      teamDomain,
      fetcher,
      nowMs: now()
    });
    if (!jwks) {
      return unavailable;
    }

    const resolved = await resolveJwkByKid({
      jwks,
      kid: parsed.kid,
      teamDomain,
      fetcher,
      now
    });
    if (!resolved.jwk) {
      // Still on cached keys: a refresh failed or was held back, and the key may simply be new.
      return resolved.jwks.fromCache ? unavailable : fail;
    }

    const signatureValid = await verifyAccessJwtSignature({
      jwk: resolved.jwk,
      jwks: resolved.jwks,
      kid: parsed.kid,
      signingInput: parsed.signingInput,
      signaturePart: parsed.signaturePart,
      teamDomain,
      fetcher,
      now
    });
    if (!signatureValid) {
      return fail;
    }

    return {
      ok: true,
      principal
    };
  } catch {
    return fail;
  }
}

type HumanAdminRow = AdminUserRow & { last_seen_seconds: number | null };

const HUMAN_ADMIN_SELECT = `
  SELECT au.id, au.email, au.role, au.staff_member_id, sm.store_id,
    unixepoch(au.last_seen_at, 'subsec') AS last_seen_seconds
  FROM admin_users au
  LEFT JOIN staff_members sm ON au.staff_member_id = sm.id
  WHERE lower(au.email) = lower(?)
    AND au.access_subject = ?
    AND au.is_service_token = 0
    AND au.active = 1
  LIMIT 1
`;

const fetchHumanAdmin = (db: D1Database, email: string, sub: string) =>
  db.prepare(HUMAN_ADMIN_SELECT).bind(email, sub).first<HumanAdminRow>();

// Binds the current verified subject to a pending store-login row (access_subject='pending:%').
// email is UNIQUE so at most one row matches. We do NOT rely on changes count; we re-fetch by
// (email, sub) so a concurrent first-login with the SAME sub (double submit) still resolves.
// An email already bound to a DIFFERENT real subject never matches 'pending:%' and the re-fetch
// by THIS sub returns null -> admin_not_registered (prevents hijacking an existing identity).
const bindPendingAdmin = async (
  db: D1Database,
  email: string,
  sub: string,
  nowIso: string
): Promise<HumanAdminRow | null> => {
  try {
    await db
      .prepare(
        `UPDATE admin_users
           SET access_subject = ?, last_seen_at = ?, updated_at = ?
         WHERE lower(email) = lower(?)
           AND access_subject LIKE 'pending:%'
           AND is_service_token = 0
           AND active = 1`
      )
      .bind(sub, nowIso, nowIso, email)
      .run();
  } catch (error) {
    // access_subject is UNIQUE. If this verified sub is already stored on a
    // DIFFERENT admin_users row, the bind UPDATE collides with that constraint.
    // Fail CLOSED (return null -> admin_not_registered) rather than bubbling a
    // 500 on every login for the account. Re-throw any other DB error.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("UNIQUE constraint failed: admin_users.access_subject")) {
      return null;
    }
    throw error;
  }
  return fetchHumanAdmin(db, email, sub);
};

// Best-effort first-bind audit (codex PR #308 review, Fix E): record when an
// external identity first claims a pre-registered store-login row. The raw
// subject is intentionally NOT logged; the bound admin id + email suffice.
const recordPendingBindAudit = async (
  db: D1Database,
  admin: AdminUserRow,
  nowIso: string
): Promise<void> => {
  try {
    await db
      .prepare(
        `INSERT INTO audit_logs (
           id, actor_type, actor_id, action, target_type, target_id, metadata_json, created_at
         ) VALUES (?, 'staff', ?, 'admin.login.pending_bind', 'admin_user', ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        admin.id,
        admin.id,
        JSON.stringify({ email: admin.email, role: admin.role, storeId: admin.store_id }),
        nowIso
      )
      .run();
  } catch (error) {
    console.warn("[access] pending_bind audit write failed", {
      adminId: admin.id,
      error: errorText(error)
    });
  }
};

/**
 * Best-effort, throttled last-seen refresh shared by the human and Service Token
 * paths. Skips the write inside LAST_SEEN_UPDATE_INTERVAL_MS, and a failed write
 * (e.g. D1 export lock) is logged but never fails authentication.
 */
const refreshLastSeen = async (
  db: D1Database,
  adminId: string,
  lastSeenSeconds: number | null,
  nowIso: string
): Promise<void> => {
  const cutoffMs = Date.parse(nowIso) - LAST_SEEN_UPDATE_INTERVAL_MS;
  if (lastSeenSeconds !== null && lastSeenSeconds * 1000 > cutoffMs) return;
  try {
    // Recheck the timestamp in D1 so parallel requests cannot all update it.
    await db.prepare(`UPDATE admin_users SET last_seen_at = ?, updated_at = ?
      WHERE id = ? AND (julianday(last_seen_at) IS NULL OR julianday(last_seen_at) <= julianday(?))`)
      .bind(nowIso, nowIso, adminId, new Date(cutoffMs).toISOString())
      .run();
  } catch (error) {
    console.warn("[access] last-seen write failed", { error: errorText(error) });
  }
};

/**
 * Resolves a verified human principal to an admin_users row.
 *
 * Exact (email, access_subject) matches authenticate directly. When no exact match
 * exists, a pre-registered "pending" store-login row (access_subject='pending:%') for
 * the same email is bound to this verified subject on first login. See bindPendingAdmin
 * for the no-hijack invariant.
 */
export const resolveHumanAdmin = async (
  db: D1Database,
  principal: { email: string; sub: string },
  nowIso: string
): Promise<AdminAuthResult> => {
  const exact = await fetchHumanAdmin(db, principal.email, principal.sub);
  if (exact) {
    const { last_seen_seconds: lastSeenSeconds, ...admin } = exact;
    await refreshLastSeen(db, admin.id, lastSeenSeconds, nowIso);
    return { ok: true, admin };
  }
  const bound = await bindPendingAdmin(db, principal.email, principal.sub, nowIso);
  if (bound) {
    await recordPendingBindAudit(db, bound, nowIso);
    const { last_seen_seconds: _lastSeenSeconds, ...admin } = bound;
    return { ok: true, admin };
  }
  return { ok: false, reason: "admin_not_registered" };
};

/**
 * Which kind of caller is asking for the Service Token path:
 * - "machine": the designated machine endpoints (CSV export, staging drift sweep,
 *   staging Sentry test).
 * - "admin-api": the shared chokepoints that front every admin API route.
 */
export type ServiceTokenScope = "machine" | "admin-api";

/**
 * Per-environment, per-scope gate for the Cloudflare Access Service Token path.
 * - production (both scopes): PRODUCTION_SERVICE_TOKEN_AUTH === "true".
 * - staging, "machine":       STAGING_SERVICE_TOKEN_AUTH === "true" (legacy contract).
 * - staging, "admin-api":     STAGING_SERVICE_TOKEN_AUTH === "true" AND
 *                             STAGING_SERVICE_TOKEN_ADMIN_API_AUTH === "true".
 * The staging flags never enable production and vice versa. Any other
 * ENVIRONMENT rejects.
 */
const isServiceTokenAuthEnabled = (env: Partial<WorkerBindings>, scope: ServiceTokenScope): boolean => {
  if (env.ENVIRONMENT === "production") return env.PRODUCTION_SERVICE_TOKEN_AUTH === "true";
  if (env.ENVIRONMENT !== "staging" || env.STAGING_SERVICE_TOKEN_AUTH !== "true") return false;
  return scope === "machine" || env.STAGING_SERVICE_TOKEN_ADMIN_API_AUTH === "true";
};

/**
 * Authenticates an admin request against admin_users.
 *
 * @param input.token - The Cf-Access-Jwt-Assertion header value.
 * @param input.env  - Worker bindings (DB + Access config + flags).
 * @param options.allowServiceToken
 *   When `true`, allows Cloudflare Access Service Token JWTs (empty `email`/`sub`,
 *   `common_name` = Service Token Client ID) to authenticate against admin_users
 *   rows flagged `is_service_token = 1`. Defaults to `false` (human IdP only).
 * @param options.serviceTokenScope
 *   `"machine"` (default) for the designated machine endpoints, `"admin-api"` for
 *   the shared chokepoints that front every admin API route.
 *
 *   OPERATIONAL RULES (do not bypass):
 *   1. `allowServiceToken: true` MUST only appear at the admin API's shared
 *      chokepoints (`authenticateAdminRoute`, `requireAdminContext`,
 *      `guardConflictAction`, the `/search` caller of `prepareAdminPeriodHandler`,
 *      and `GET /me`), which MUST pass `serviceTokenScope: "admin-api"`, and at
 *      the three designated machine endpoints (the CSV export, the staging drift
 *      sweep, and the staging Sentry test), which use the `"machine"` scope: the
 *      CSV export by default, the two staging ones explicitly through
 *      `requireStagingSystemAdmin`. Do not sprinkle it on individual routes
 *      outside those sites.
 *   2. Even when `allowServiceToken: true`, the Service Token path is gated again
 *      per environment and scope (see `isServiceTokenAuthEnabled`):
 *        - production, any scope: `env.PRODUCTION_SERVICE_TOKEN_AUTH === "true"`
 *        - staging, "machine":    `env.STAGING_SERVICE_TOKEN_AUTH === "true"`
 *        - staging, "admin-api":  `env.STAGING_SERVICE_TOKEN_AUTH === "true"` AND
 *                                 `env.STAGING_SERVICE_TOKEN_ADMIN_API_AUTH === "true"`
 *      Production use of Service Tokens is an explicit exception by owner
 *      decision (2026-12-11) and requires that per-environment opt-in. Staging
 *      needs the extra admin-api flag to preserve the legacy contract:
 *      environments that already set STAGING_SERVICE_TOKEN_AUTH for the machine
 *      endpoints must not have their existing tokens silently widened
 *      to every admin route on upgrade. PRODUCTION_SERVICE_TOKEN_AUTH is new, so a
 *      single flag suffices there. The staging and production flags never enable
 *      each other's environment, and every other ENVIRONMENT value (local,
 *      unset, ...) rejects the Service Token path.
 *   3. The human path always filters `is_service_token = 0` (unchanged), so
 *      Service Token rows never satisfy a human-authenticated request.
 *   4. PR review checklist: run `grep -rn "allowServiceToken: true" src/` and
 *      confirm every site is a shared chokepoint (with `serviceTokenScope:
 *      "admin-api"`) or a designated machine endpoint.
 */
export async function authenticateAdmin(
  input: {
    token: string | undefined;
    env: Partial<WorkerBindings>;
    fetcher?: typeof fetch;
    now?: () => number;
  },
  options?: {
    allowServiceToken?: boolean;
    serviceTokenScope?: ServiceTokenScope;
  }
): Promise<AdminAuthResult> {
  if (!input.env.DB) {
    return {
      ok: false,
      reason: "admin_auth_failed"
    };
  }

  const jwt = await verifyCloudflareAccessJwt(input);
  if (!jwt.ok) {
    return {
      ok: false,
      reason: "admin_auth_failed"
    };
  }

  const db = input.env.DB;
  const nowIso = new Date((input.now ?? Date.now)()).toISOString();

  if (jwt.principal.kind === "service_token") {
    // Five layers of defense-in-depth must all hold for the Service Token path:
    //   1. The caller explicitly opts in via allowServiceToken (shared admin API
    //      chokepoints with scope "admin-api", designated machine endpoints with
    //      scope "machine").
    //   2. ENVIRONMENT must be exactly "staging" or "production".
    //   3. That environment's flags for the scope must be exactly "true":
    //      production needs PRODUCTION_SERVICE_TOKEN_AUTH for either scope (owner
    //      decision 2026-12-11; a new flag, so no legacy contract to preserve);
    //      staging needs STAGING_SERVICE_TOKEN_AUTH, plus
    //      STAGING_SERVICE_TOKEN_ADMIN_API_AUTH for "admin-api" so existing
    //      machine tokens are not silently widened to every admin route.
    //      Neither environment's flags enable the other environment.
    //   4. The admin_users row must be flagged is_service_token = 1.
    //   5. The human path (below) filters is_service_token = 0, preventing the
    //      same row from satisfying both paths.
    if (!options?.allowServiceToken) {
      return {
        ok: false,
        reason: "admin_auth_failed"
      };
    }
    if (!isServiceTokenAuthEnabled(input.env, options.serviceTokenScope ?? "machine")) {
      return {
        ok: false,
        reason: "admin_auth_failed"
      };
    }

    const row = await db
      .prepare(
        `
          SELECT au.id, au.email, au.role, au.staff_member_id, sm.store_id,
            unixepoch(au.last_seen_at, 'subsec') AS last_seen_seconds
          FROM admin_users au
          LEFT JOIN staff_members sm ON au.staff_member_id = sm.id
          WHERE au.access_subject = ?
            AND au.is_service_token = 1
            AND au.active = 1
          LIMIT 1
        `
      )
      .bind(jwt.principal.commonName)
      .first<AdminUserRow & { last_seen_seconds: number | null }>();

    if (!row) {
      return {
        ok: false,
        reason: "admin_not_registered"
      };
    }

    const { last_seen_seconds: lastSeenSeconds, ...admin } = row;
    await refreshLastSeen(db, admin.id, lastSeenSeconds, nowIso);

    return {
      ok: true,
      admin
    };
  }

  return resolveHumanAdmin(db, { email: jwt.principal.email, sub: jwt.principal.sub }, nowIso);
}
