/**
 * PII redaction for Sentry events (beforeSend / beforeBreadcrumb).
 *
 * Three-layer guard:
 *   1. sendDefaultPii: false (SDK auto-collection disabled)
 *   2. This filter — deep-scrubs event payloads before upload
 *   3. Capture callsites never put raw PII in contexts/extra
 *
 * Pattern primitives + phone normalisation live in src/pii-normalize.ts and
 * are shared with src/logging.ts and src/google/calendar-sync.ts.
 */
import type { ErrorEvent, Breadcrumb } from "@sentry/cloudflare";

import { redactSecretsAndNormalise, sanitizeValue } from "./logging";
import {
  isSensitiveContextKey,
  normalizeForPii,
  redactEmailsAndPhones,
  redactPushEndpoints
} from "./pii-normalize";

function redactStringExtended(value: string): string {
  // Phase 1, in redactString's order: the raw-text passes and normalisation
  // (redactSecretsAndNormalise in logging.ts), then LINE userIds, addresses
  // and phone numbers together (a number in an address takes the address,
  // and a LINE userId cannot leave part of a number). They are redacted here
  // so the [REDACTED_EMAIL], [REDACTED_PHONE] and [REDACTED_LINE_USER_ID]
  // labels survive: sanitizeValue would otherwise replace them with the
  // generic [REDACTED] sentinel from logging.ts.
  let result = redactSecretsAndNormalise(value);
  result = redactEmailsAndPhones(result, "[REDACTED_EMAIL]", "[REDACTED_PHONE]", "[REDACTED_LINE_USER_ID]");
  // Web Push endpoints are bearer-equivalent: sanitizeValue below only knows
  // about Bearer headers and `?access_token=`, and the token here is a path
  // segment, so it needs its own pass.
  result = redactPushEndpoints(result);
  // Phase 2: delegate to logging.ts sanitizeValue so Bearer tokens,
  // ?access_token= / sync_token / channel_token query strings, PEM private
  // keys, and inline-JSON secret blobs are stripped before Sentry sees them.
  const base = sanitizeValue("", result);
  return typeof base === "string" ? base : result;
}

// ── recursive deep scrub ─────────────────────────────────────────────

/**
 * Self-contained recursive scrubber. Does NOT delegate to sanitizeValue
 * from src/logging.ts because that function's extended blocklist does
 * not cover LINE userId, email, or the wider isSensitiveContextKey set.
 */
function deepScrub(value: unknown, key: string = ""): unknown {
  if (key && isSensitiveContextKey(key)) return "[REDACTED]";
  // Note: deepScrub deliberately does NOT honor SERVICE_IDENTIFIER_KEY_PATTERN
  // because the Sentry path walks arbitrary capture context shapes — any
  // misuse putting a customer email under a nested `calendar_id` key would
  // leak through. Calendar IDs hitting the Google-service or IAM exempt
  // domains in EMAIL_PATTERN still pass through the address redaction; only
  // Gmail-shaped primary calendar IDs (e.g. `store@gmail.com`) get redacted
  // to [REDACTED_EMAIL] in Sentry events. The typed input flow through
  // src/logging.ts retains the SERVICE_IDENTIFIER_KEY_PATTERN bypass because
  // LogGoogleEventInput.calendar_id is a structurally constrained field.
  if (typeof value === "string") return redactStringExtended(value);
  if (Array.isArray(value)) return value.map((item, i) => deepScrub(item, String(i)));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepScrub(v, k);
    }
    return out;
  }
  return value;
}

// ── Sentry hooks ─────────────────────────────────────────────────────

type SentryRequest = NonNullable<ErrorEvent["request"]>;

/**
 * A decoded URL part (the path, a query key, the fragment) with its PII
 * redacted, or null when it has none, so the part keeps its own escapes. The
 * pass over the whole URL reads it still encoded, where a quote's %22 glues
 * onto a number, and a full-width number, an address's "@" and a push
 * endpoint's slashes are escapes.
 */
function redactedUrlPart(decoded: string): string | null {
  const clean = redactStringExtended(decoded);
  // Normalising alone (a full-width letter, a long vowel mark read as a dash) is no redaction.
  return clean === normalizeForPii(decoded) ? null : clean;
}

/**
 * The path, read decoded across its separators as the pass over the whole URL
 * reads it encoded, so a number that runs over a "/" is found whole. The
 * values of sensitive keys end first on the encoded text, where an escaped
 * quote or ampersand inside one is no delimiter. A segment that cannot be
 * decoded is redacted.
 */
function scrubPathname(pathname: string): string {
  const bounded = redactSecretsAndNormalise(pathname);
  const segments = bounded.split("/");
  const decoded = segments.map((segment) => {
    try {
      return normalizeForPii(decodeURIComponent(segment));
    } catch {
      return null;
    }
  });
  const text = decoded.map((part) => part ?? "[REDACTED]").join("/");
  const clean = redactedUrlPart(text);
  // Keep safe escaping (including encoded slashes) and route templates intact.
  if (clean === null && !decoded.includes(null)) return bounded;
  // So do the segments at either end that the redaction left alone. A segment
  // whose decoded text holds a slash spans that many more pieces.
  const pieces = (clean ?? text).split("/");
  const width = (i: number): number => (decoded[i] ?? "").split("/").length;
  const kept = (i: number, from: number): boolean => decoded[i] === pieces.slice(from, from + width(i)).join("/");
  let head = 0;
  let headPiece = 0;
  while (head < segments.length && kept(head, headPiece)) headPiece += width(head++);
  let tail = segments.length;
  let tailPiece = pieces.length;
  while (tail > head && tailPiece - width(tail - 1) >= headPiece && kept(tail - 1, tailPiece - width(tail - 1))) tailPiece -= width(--tail);
  const changed = pieces.slice(headPiece, tailPiece).map(encodeURIComponent);
  return [...segments.slice(0, head), ...changed, ...segments.slice(tail)].join("/");
}

function scrubQuery(query: SentryRequest["query_string"]): SentryRequest["query_string"] {
  // A key with no value is still text ("&{"phone":"0901234…"}"), so it is read too.
  const scrubKey = (key: string): string => redactedUrlPart(key) ?? key;
  if (typeof query === "string") {
    const params = new URLSearchParams(query);
    const clean = new URLSearchParams();
    for (const [key, value] of params) clean.append(scrubKey(key), String(deepScrub(value, key)));
    return clean.toString();
  }
  // The SDK also represents queries as ordered pairs, including duplicate keys.
  if (Array.isArray(query)) return query.map(([key, value]) => [scrubKey(key), String(deepScrub(value, key))]);
  if (query === null || typeof query !== "object") return query;
  return Object.fromEntries(Object.entries(query).map(([key, value]) => [scrubKey(key), deepScrub(value, key)])) as SentryRequest["query_string"];
}

/** The fragment, read as a query (so "#access_token=…" counts) and, like the path, bounded on its encoded text first. */
function scrubFragment(hash: string): string {
  const bounded = redactSecretsAndNormalise(`?${hash.slice(1)}`);
  try {
    const clean = redactedUrlPart(decodeURIComponent(bounded));
    return `#${(clean ?? bounded).replace(/^\?/, "")}`;
  } catch {
    return "#[REDACTED]";
  }
}

/** Error and transaction events both receive request data from the SDK. */
export function scrubSentryRequest(request: ErrorEvent["request"]): void {
  if (!request) return;
  if (request.url) {
    try {
      const url = new URL(request.url);
      url.pathname = scrubPathname(url.pathname);
      if (url.search) url.search = scrubQuery(url.search) as string;
      if (url.hash) url.hash = scrubFragment(url.hash);
      request.url = redactStringExtended(url.toString());
    } catch {
      request.url = redactStringExtended(request.url);
    }
  }
  if (request.headers) request.headers = deepScrub(request.headers) as Record<string, string>;
  if (request.query_string !== undefined) request.query_string = scrubQuery(request.query_string);
  if (request.data !== undefined && request.data !== null) request.data = deepScrub(request.data);
}

export function scrubSentryEvent(event: ErrorEvent): ErrorEvent | null {
  if (event.message) event.message = redactStringExtended(event.message);
  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (ex.value) ex.value = redactStringExtended(ex.value);
    }
  }
  if (event.extra) event.extra = deepScrub(event.extra) as Record<string, unknown>;
  if (event.contexts) {
    for (const [k, v] of Object.entries(event.contexts)) {
      event.contexts[k] = deepScrub(v, k) as Record<string, unknown>;
    }
  }
  scrubSentryRequest(event.request);
  return event;
}

export function scrubSentryBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
  if (breadcrumb.message) breadcrumb.message = redactStringExtended(breadcrumb.message);
  if (typeof breadcrumb.data?.url === "string") {
    const request = { url: breadcrumb.data.url };
    scrubSentryRequest(request);
    breadcrumb.data.url = request.url;
  }
  if (breadcrumb.data) breadcrumb.data = deepScrub(breadcrumb.data) as Record<string, unknown>;
  return breadcrumb;
}

// deepScrub is reused by the transaction-event normalizer in index.ts (beforeSend
// does not run for transaction events); the *_ForTest aliases stay for existing tests.
export { deepScrub, deepScrub as _deepScrubForTest, redactStringExtended as _redactStringExtendedForTest };
