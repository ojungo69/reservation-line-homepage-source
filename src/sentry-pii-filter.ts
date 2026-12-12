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

import { MAX_STRING_LENGTH, redactSecretsAndNormalise, sanitizeValue } from "./logging";
import {
  isSensitiveContextKey,
  normalizeForPii,
  PHONE_SEPARATORS,
  redactEmailsAndPhones,
  redactEmailsInString,
  redactPushEndpoints,
  TRUNCATED_MARK
} from "./pii-normalize";

function redactStringExtended(value: string, toEnd?: () => void): string {
  // Phase 1, in redactString's order: the raw-text passes and normalisation
  // (redactSecretsAndNormalise in logging.ts), then LINE userIds, addresses
  // and phone numbers together (a number in an address takes the address,
  // and a LINE userId cannot leave part of a number). They are redacted here
  // so the [REDACTED_EMAIL], [REDACTED_PHONE] and [REDACTED_LINE_USER_ID]
  // labels survive: sanitizeValue would otherwise replace them with the
  // generic [REDACTED] sentinel from logging.ts. `toEnd` hears of a value they hid with no raw end (see
  // redactSecretsAndNormalise), from both runs of the passes: the second reads escapes that only normalising
  // made ("%２６").
  let result = redactSecretsAndNormalise(value, toEnd);
  result = redactEmailsAndPhones(result, "[REDACTED_EMAIL]", "[REDACTED_PHONE]", "[REDACTED_LINE_USER_ID]");
  // Web Push endpoints are bearer-equivalent: sanitizeValue below only knows
  // about Bearer headers and `?access_token=`, and the token here is a path
  // segment, so it needs its own pass.
  result = redactPushEndpoints(result);
  // Phase 2: delegate to logging.ts sanitizeValue so Bearer tokens,
  // ?access_token= / sync_token / channel_token query strings, PEM private
  // keys, and inline-JSON secret blobs are stripped before Sentry sees them.
  const base = sanitizeValue("", result, toEnd);
  return typeof base === "string" ? base : result;
}

// ── recursive deep scrub ─────────────────────────────────────────────

/**
 * Self-contained recursive scrubber. Does NOT delegate to sanitizeValue
 * from src/logging.ts because that function's extended blocklist does
 * not cover LINE userId, email, or the wider isSensitiveContextKey set.
 */
function deepScrub(value: unknown, key: string = "", toEnd?: () => void): unknown {
  if (key && isSensitiveContextKey(key)) return "[REDACTED]";
  // Note: deepScrub deliberately does NOT honor SERVICE_IDENTIFIER_KEY_PATTERN
  // because the Sentry path walks arbitrary capture context shapes — any
  // misuse putting a customer email under a nested `calendar_id` key would
  // leak through. Calendar IDs hitting the Google-service or IAM exempt
  // service domains still pass through redactEmailsInString; only
  // Gmail-shaped primary calendar IDs (e.g. `store@gmail.com`) get redacted
  // to [REDACTED_EMAIL] in Sentry events. The typed input flow through
  // src/logging.ts retains the SERVICE_IDENTIFIER_KEY_PATTERN bypass because
  // LogGoogleEventInput.calendar_id is a structurally constrained field.
  if (typeof value === "string") return redactStringExtended(value, toEnd);
  if (Array.isArray(value)) return value.map((item, i) => deepScrub(item, String(i), toEnd));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepScrub(v, k, toEnd);
    }
    return out;
  }
  return value;
}

// ── Sentry hooks ─────────────────────────────────────────────────────

/** What `scrub` returns, and whether the passes it ran hid a value with no raw end (see redactSecretsAndNormalise). */
function withToEnd<T>(scrub: (toEnd: () => void) => T): [T, boolean] {
  let toEnd = false;
  const result = scrub(() => {
    toEnd = true;
  });
  return [result, toEnd];
}

type SentryRequest = NonNullable<ErrorEvent["request"]>;

function scrubPathSegment(segment: string): string {
  try {
    const decoded = decodeURIComponent(segment);
    const clean = redactEmailsInString(decoded, "[REDACTED_EMAIL]");
    // Keep safe escaping (including encoded slashes) and route templates intact.
    return clean === decoded ? segment : encodeURIComponent(clean);
  } catch {
    return "[REDACTED]";
  }
}

/**
 * Whether text holds PII, read as a query ("?" before it, so a sensitive key at its start counts). Normalising alone
 * (a full-width letter, a long vowel mark read as a dash) is no redaction. Text too long to log whole counts, as only
 * its logged head is compared, unless `cut`: text already cut to that length shows no more than its head. The "?"
 * does not make text that fits the log too long. A zero-width no-break space (U+FEFF) is read as the space the
 * passes take it for between a scheme and a token, and as nothing, which it is inside an address. `toEnd` hears of a
 * value the passes hid with no raw end.
 */
function holdsPii(text: string, cut = false, toEnd?: () => void): boolean {
  const query = `?${text}`;
  const plain = normalizeForPii(query);
  const clean = redactStringExtended(query, toEnd);
  const fits = cut || Array.from(plain).length <= MAX_STRING_LENGTH + 1;
  const cutOnly = fits && clean.endsWith(TRUNCATED_MARK) && plain.startsWith(clean.slice(0, -TRUNCATED_MARK.length));
  const held = clean !== plain && !cutOnly;
  // With `toEnd`, the reading without U+FEFF is read even when this one holds PII, so it hears that reading too.
  const bare = text.includes("\uFEFF") && (toEnd !== undefined || !held);
  return (bare && holdsPii(text.replaceAll("\uFEFF", ""), cut, toEnd)) || held;
}

/**
 * A query with its values scrubbed. Each key and value that holds PII, read as a query itself ("access_token=…"), is
 * then taken out whole, unless `inUrl`: redactDecodedParts reads the URL's own query after the passes over the whole
 * URL. `toEnd` hears of a value taken out whole for hiding one with no raw end.
 */
function scrubQuery(
  query: SentryRequest["query_string"],
  inUrl = false,
  toEnd?: () => void
): SentryRequest["query_string"] {
  // A key with no value is still text ("&{"phone":"0901234…"}"). A pair given as such can still hold escapes. A
  // reading that normalising makes longer than the text it was read from (U+FDFA is 18 letters) was not cut with it.
  const width = (text: string): number => Array.from(normalizeForPii(text)).length;
  const read = (text: string, cut = false): string => {
    if (inUrl) return text;
    const limit = cut ? width(text) : 0;
    const holds = [text, ...decodings(text)].some((reading) => holdsPiiOrKey(reading, cut && width(reading) <= limit));
    return holds || escapedDeeper(text) ? "[REDACTED]" : text;
  };
  // A value is read once scrubbed, so a string is already cut to the log's length (a list's items are cut one by one).
  // Its key is read decoded too ("%61ccess_token"), except in the URL's own query, which redactDecodedParts reads.
  const scrubPair = ([key, value]: [string, unknown]): [string, string] => {
    const readings = inUrl ? [] : [key, ...decodings(key)];
    // A key that ends in a sensitive key after a separator ("x&access_token", from "x%26access_token") is that key.
    const sensitive =
      (!inUrl && escapedDeeper(key)) ||
      readings.some((reading) => isSensitiveContextKey(reading) || setsSensitiveKey(`${reading}=`));
    // A value that hides one with no raw end goes whole, as the part of a URL does (see redactDecodedParts).
    const [clean, hidesToEnd] = sensitive
      ? (["[REDACTED]", false] as const)
      : withToEnd((note) => deepScrub(value, key, note));
    if (hidesToEnd) toEnd?.();
    return [read(key), hidesToEnd ? "[REDACTED]" : read(String(clean), typeof clean === "string")];
  };
  if (typeof query === "string") {
    // URLSearchParams decodes a key leniently: one that cannot be decoded as it was given ("access_token%ZZ%26page")
    // has its value hidden, as in a log. The given parameters are the ones it reads: split at "&", empty ones skipped.
    const given = query.replace(/^\?/, "").split("&").filter(Boolean);
    const clean = new URLSearchParams();
    let index = 0;
    for (const [key, value] of new URLSearchParams(query)) {
      const decodes = canDecode(given[index]?.split("=")[0] ?? "");
      index += 1;
      clean.append(...scrubPair([key, decodes ? value : "[REDACTED]"]));
    }
    return clean.toString();
  }
  // The SDK also represents queries as ordered pairs, including duplicate keys. An object becomes pairs as well:
  // two of its keys can be taken out to the same label. A key given so that cannot be decoded hides its value too.
  const given = ([key, value]: [string, unknown]): [string, unknown] => [key, canDecode(key) ? value : "[REDACTED]"];
  if (Array.isArray(query)) return query.map((pair) => scrubPair(given(pair)));
  if (query === null || typeof query !== "object") return deepScrub(query) as SentryRequest["query_string"];
  return Object.entries(query).map((pair) => scrubPair(given(pair)));
}

/** Whether text decodes as a URL component as it is, every escape whole and UTF-8. */
function canDecode(text: string): boolean {
  try {
    decodeURIComponent(text);
    return true;
  } catch {
    return false;
  }
}

// One decoder keeps a byte order mark that starts an escape run, the other drops it; a part is read both ways, and
// holdsPii reads each with and without the marks.
const DECODERS = [new TextDecoder("utf-8", { ignoreBOM: true }), new TextDecoder()];

// The layers a part is decoded to: as deep as a log reads a query key (see hidesQueryValue in logging.ts).
const LAYERS = 4;
// The layers the release before decoded a part to: a path is decided at that depth first (see redactDecodedParts).
const SHALLOW = 3;

const decodeOnce = (decoder: TextDecoder, text: string): string =>
  text.replace(/(?:%[\da-f]{2})+/gi, (run) =>
    decoder.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))));

/**
 * What percent-encoded text decodes to, other than itself: up to four layers, as a URL can be escaped again inside
 * another ("next=%2Fu%2Falice%2540example.com"). Bytes that are no UTF-8 read as U+FFFD, so this never fails. A part
 * that still decodes after the fourth layer is taken out whole (see escapedDeeper).
 */
function decodings(text: string, layers = LAYERS): Set<string> {
  const found = new Set<string>();
  for (const decoder of DECODERS) {
    for (let layer = 0, current = text; layer < layers; layer += 1) {
      const next = decodeOnce(decoder, current);
      if (next === current) break;
      found.add(next);
      current = next;
    }
  }
  return found;
}

/** Whether text still decodes after the layers it is read to, as a log hides the value of a key escaped deeper. */
function escapedDeeper(text: string): boolean {
  return DECODERS.some((decoder) => {
    let current = text;
    for (let layer = 0; layer <= LAYERS; layer += 1) {
      const next = decodeOnce(decoder, current);
      if (next === current) return false;
      current = next;
    }
    return true;
  });
}

// A key ("access_token=…") after any separator, and after a "/" or "#" only: a URL inside a part can set one there
// ("x%2Faccess_token=…", "https%3A%2F%2Fapp.test%2Fcb%23access_token%3D…").
const KEY_AFTER_ANY = /[?&/#]([^?=&/#]+)=/g;
const KEY_AFTER_SLASH_OR_HASH = /[/#]([^?=&/#]+)=/g;

/**
 * Whether text, its start counting as "?", sets a sensitive key after a separator `key` reads. An ampersand escaped
 * as an HTML reference ("&#38;") or in JSON ("\u0026") separates as "&" does.
 */
function setsSensitiveKey(text: string, key = KEY_AFTER_ANY): boolean {
  const query = normalizeForPii(`?${text}`).replace(/&(?:amp|#0*38|#x0*26);|(?<!\\)\\+u0026/gi, "&");
  return [...query.matchAll(key)].some((match) => isSensitiveContextKey(match[1]));
}

/** Whether a reading of a part holds PII, or sets a sensitive key after a "/" or "#" in it (see holdsPii). */
function holdsPiiOrKey(reading: string, cut = false, toEnd?: () => void): boolean {
  return holdsPii(reading, cut, toEnd) || setsSensitiveKey(reading, KEY_AFTER_SLASH_OR_HASH);
}

/**
 * A URL the pass over the whole URL cut short, without the part it cut: a part cut short is no whole part to read, so
 * it is taken out whole, a fragment, a query parameter or a path segment. Its label (`cutTail`) goes back on at the
 * end, after the rest is read. What was taken out of a path is still read with it (`dropped`) when that can go on with
 * a number over its last slash, which then is found: it starts with a digit or a separator.
 */
function uncut(url: string): { url: string; cutTail: string; dropped: string } {
  if (!url.endsWith(TRUNCATED_MARK)) return { url, cutTail: "", dropped: "" };
  const cut = url.slice(0, -TRUNCATED_MARK.length);
  const fragment = cut.indexOf("#");
  const query = cut.includes("?") ? Math.max(cut.lastIndexOf("?"), cut.lastIndexOf("&")) : -1;
  let end = cut.lastIndexOf("/") + 1;
  if (fragment >= 0) end = fragment + 1;
  else if (query >= 0) end = query + 1;
  const tail = cut.slice(end);
  const continues = (reading: string): boolean => onNumber(normalizeForPii(reading).charAt(0));
  const dropped = fragment < 0 && query < 0 && [tail, ...decodings(tail, SHALLOW)].some(continues) ? tail : "";
  return { url: cut.slice(0, end), cutTail: `[REDACTED]${TRUNCATED_MARK}`, dropped };
}

/**
 * A URL part read as it is and decoded, each as a query, so a sensitive key that starts it, plain or with an escaped
 * "=" ("access_token=…", "access_token%3D…"), or follows a "/" or "#" in it, is found: the passes over the whole URL
 * read none of these. `text` is what the part stands for before decoding.
 */
function readingsOf(part: string, text = part, layers = LAYERS): string[] {
  return [...new Set([part, text, ...decodings(text, layers)])];
}

/** Whether a character can be part of a phone number: a digit or a separator. */
function onNumber(char: string | undefined): boolean {
  return char !== undefined && (/\d/.test(char) || PHONE_SEPARATORS.test(char));
}

/**
 * Whether a URL part, decoded, starts (or with `end`, ends) with a digit or a separator, where a number can run on over
 * a "/" ("5678%22…", "…%22090-1234"). Its raw escapes are not read: "%22" ends in digits.
 */
function edgeOnNumber(part: string, end = false): boolean {
  const decoded = [...decodings(part, SHALLOW)];
  return (decoded.length > 0 ? decoded : [part]).some((text) => {
    const plain = Array.from(normalizeForPii(text));
    return onNumber(end ? plain.at(-1) : plain[0]);
  });
}

/**
 * Whether a reading of a URL part holds PII or sets a sensitive key (see readingsOf). Every reading is read, so `toEnd`
 * hears of each that hides a value with no raw end.
 */
function heldIn(part: string, text = part, toEnd?: () => void, layers = LAYERS): boolean {
  let held = false;
  for (const reading of readingsOf(part, text, layers)) {
    if (holdsPiiOrKey(reading, false, toEnd)) held = true;
  }
  return held;
}

/** A URL part, or "[REDACTED]" when it is held (see heldIn) or escaped deeper than it is read. */
function scrubPart(part: string, text = part, toEnd?: () => void): string {
  return heldIn(part, text, toEnd) || escapedDeeper(text) ? "[REDACTED]" : part;
}

/**
 * A URL's query parameter with its key and value taken out when they hold PII. The query is form-encoded, where "+"
 * stands for a space. Its values are read too: a relative URL's were not decoded before. A value also goes with a key
 * that is sensitive only once decoded ("%2561ccess_token="), read with the pair. In a reading whose key holds a bare
 * "%", a percent sign decoded one layer too far ("discount%25="), only a sensitive key counts: the passes hide a value
 * after a key they cannot decode.
 */
function scrubParam(param: string, toEnd?: () => void): string {
  const form = (part: string): string => scrubPart(part, part.replaceAll("+", " "), toEnd);
  const equals = param.indexOf("=");
  if (equals < 0) return form(param);
  const value = param.slice(equals + 1);
  const bare = (reading: string): boolean => /%(?![\da-f]{2})/i.test(reading.split("=")[0]);
  const pair = readingsOf(param, param.replaceAll("+", " ")).filter((reading) =>
    bare(reading) ? setsSensitiveKey(reading) : holdsPiiOrKey(reading, false, toEnd)
  );
  const cleanValue = form(value) === value;
  // A key escaped deeper than it is read goes, and its value with it, as a log hides the value of such a key.
  const deepKey = escapedDeeper(param.slice(0, equals).replaceAll("+", " "));
  return `${form(param.slice(0, equals))}=${pair.length > 0 || !cleanValue || deepKey ? "[REDACTED]" : value}`;
}

/**
 * The scrubbed URL with each part that still holds PII taken out whole: its authority, path segments and whole path,
 * query keys and values, and fragment, each read as it is and decoded, as a query ("#access_token=…"). The pass over
 * the whole URL reads it encoded, where a quote's %22 glues onto a number, and a full-width number, an address's "@"
 * or a push endpoint's slashes are escapes; and it reads a key only after "?" or "&". A part is only ever taken out,
 * never rewritten, so nothing that pass hid comes back. Every reading of every part is read, so `toEnd` hears of
 * each that hides a value with no raw end (see scrubSentryRequest).
 */
function redactDecodedParts(scrubbed: string, toEnd?: () => void): string {
  const { url, cutTail, dropped } = uncut(scrubbed);
  // An absolute URL's path starts at the first "/", "?" or "#" after its authority, which is read like a path
  // segment. A relative URL ("/api/…", "alice%40example.com/profile"), or one whose slashes the pass took
  // ("https://09012345678@x.test/…" reads "https:[REDACTED_EMAIL]/…"), is path from its start.
  const from = /^[a-z][\da-z+.-]*:\/\//i.exec(url)?.[0].length ?? 0;
  const authority = from === 0 ? 0 : url.slice(from).search(/[/?#]/);
  const start = authority < 0 ? url.length : from + authority;
  const hash = url.indexOf("#", start);
  const beforeHash = url.slice(start, hash < 0 ? url.length : hash);
  const question = beforeHash.indexOf("?");
  const pathname = question < 0 ? beforeHash : beforeHash.slice(0, question);
  // A sensitive key's value in the path runs on past "/" ("access_token=https:/%2Ffcm…"), as a query value runs to
  // "&": the segment that sets the key and every one after it go. The path is decided first as the release before
  // decided it, three layers deep: its segments, a key in one and the whole path. Reading four layers deep then only
  // takes more out, and is not read back into that decision, which could keep what the release before took out.
  const raw = pathname.split("/");
  const keyIn = (layers: number): number =>
    raw.findIndex((segment) => readingsOf(segment, segment, layers).some((reading) => setsSensitiveKey(reading)));
  const keyAt = keyIn(SHALLOW);
  const kept = keyAt < 0 ? raw : [...raw.slice(0, keyAt), "[REDACTED]"];
  const cleaned = kept.map((segment) => (heldIn(segment, segment, toEnd, SHALLOW) ? "[REDACTED]" : segment));
  const segments = cleaned.join("/");
  // A number can run over a slash with only part of it escaped ("/090%2F1234/5678"), so the path is read whole too:
  // a segment taken out for a number of its own goes back in when one can run into it over a slash: it meets the
  // segment on that side (past the empty ones a doubled slash leaves) on digits or separators. A cut tail needs no
  // such reading: it is taken out anyway.
  const beside = (index: number, step: number): string | undefined => {
    let at = index + step;
    while (kept[at] === "") at += step;
    return kept[at];
  };
  const joins = (index: number): boolean => {
    const before = beside(index, -1);
    const after = beside(index, 1);
    return (
      (before !== undefined && edgeOnNumber(kept[index]) && edgeOnNumber(before, true)) ||
      (after !== undefined && edgeOnNumber(kept[index], true) && edgeOnNumber(after))
    );
  };
  const reread = kept.map((segment, index) => (cleaned[index] !== segment && joins(index) ? segment : cleaned[index]));
  // It is read with the labels too, which can end a number that a segment put back would make too long to be one.
  const wholes = new Set([reread.join("/"), segments].map((text) => text + (keyAt < 0 ? dropped : "")));
  const lead = pathname.startsWith("/") ? "/" : "";
  // The whole path is read four layers deep, so it goes wherever it went three layers deep.
  const keepPath = [...wholes].filter((whole) => heldIn(whole, whole, toEnd)).length === 0;
  // Four layers deep every segment is read, so `toEnd` hears each (the ones a key takes out too): a segment held there
  // or escaped deeper goes, and so does every one from a key found there.
  const deep = raw.map((segment) => scrubPart(segment, segment, toEnd));
  // A segment escaped deeper goes whole, and it is read to its end for a key, whose value runs on past "/".
  const keyDeep = keyIn(Infinity);
  const end = keyDeep >= 0 && (keyAt < 0 || keyDeep < keyAt) ? keyDeep : kept.length;
  const shown = cleaned.slice(0, end).map((segment, index) => (deep[index] === "[REDACTED]" ? deep[index] : segment));
  const path = keepPath ? [...shown, ...(end < kept.length ? ["[REDACTED]"] : [])].join("/") : `${lead}[REDACTED]`;
  const host = url.slice(from, start);
  let result = url.slice(0, from) + scrubPart(host, host, toEnd) + path;
  if (question >= 0) {
    result += `?${beforeHash.slice(question + 1).split("&").map((param) => scrubParam(param, toEnd)).join("&")}`;
  }
  if (hash >= 0) {
    // A fragment also sets a key after the separator the query can end in, as the pass over the whole URL read it,
    // raw and once normalised: the key then starts at the "#" that starts the fragment ("…%26#38;nonce=…",
    // "…%26#38;#38;email=…", "…%26#38;nonce＝…"). The URL was cut to the log's length, so normalising it is cheap.
    const fragment = url.slice(hash + 1);
    const keyAtHash = readingsOf(`#${fragment}`).some((reading) =>
      [reading, normalizeForPii(reading)].some((text) => {
        const key = /^[^?=&\s"']+(?==)/.exec(text)?.[0];
        return key !== undefined && isSensitiveContextKey(key);
      })
    );
    const keepFragment = scrubPart(fragment, fragment, toEnd) === fragment && !keyAtHash;
    result += `#${keepFragment ? fragment : "[REDACTED]"}`;
  }
  return result + cutTail;
}

/** Error and transaction events both receive request data from the SDK. */
export function scrubSentryRequest(request: ErrorEvent["request"]): void {
  if (!request) return;
  if (request.url) {
    const given = request.url;
    // A value hidden with no raw end, by the pre-scrub of the URL's query, the pass over the whole URL or a re-read of
    // a part, was read otherwise than the releases before read it: what it took could have taken any part of the URL
    // out there, and a hide can merge parts (a host key that runs on into the query). Only a web scheme before "//" is
    // kept: a word before ":" alone could be a name that the releases before took out with the path.
    const [scrubbed, toEnd] = withToEnd((note) => {
      const scrub = (url: string): string => redactDecodedParts(redactStringExtended(url, note), note);
      try {
        const url = new URL(given);
        url.pathname = url.pathname.split("/").map(scrubPathSegment).join("/");
        if (url.search) url.search = scrubQuery(url.search, true, note) as string;
        return scrub(url.toString());
      } catch {
        return scrub(given);
      }
    });
    request.url = toEnd ? `${/^(?:https?|wss?):\/\//i.exec(given)?.[0] ?? ""}[REDACTED]` : scrubbed;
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
