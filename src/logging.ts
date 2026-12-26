type GoogleEventType =
  | "channel_watch_register"
  | "channel_watch_renew"
  | "channel_watch_no_webhook_url"
  | "channel_watch_token_mismatch"
  | "webhook_received"
  | "webhook_unauthenticated"
  | "webhook_duplicate"
  | "webhook_unknown_channel"
  | "import_sync_token_invalid"
  | "import_conflict_detected"
  | "import_external_block_created"
  | "import_freed_memo_failed"
  | "import_outbound_revert"
  | "import_reservation_marker_mismatch_suppressed"
  | "outbound_write_success"
  | "outbound_write_failure"
  | "outbound_write_superseded"
  | "google_drift_alert"
  | "google_drift_check_failed"
  | "google_drift_alert_no_recipients"
  | "google_drift_alert_enqueue_failed"
  | "google_orphan_swept"
  | "google_orphan_sweep_failed"
  | "google_orphan_sweep_skipped"
  | "google_conflict_burst_alert"
  | "google_conflict_burst_check_failed"
  | "google_conflict_burst_alert_no_recipients"
  | "google_conflict_burst_alert_enqueue_failed";

type GoogleEventOutcome = "success" | "failure" | "noop" | "retry";

export type GoogleErrorClass =
  | "google_auth_failure"
  | "google_quota_exceeded"
  | "google_api_unavailable"
  | "sync_token_invalid"
  | "sync_token_missing"
  | "channel_token_mismatch"
  | "conflict_detected"
  | "fingerprint_mismatch"
  | "webhook_unauthenticated"
  | "unexpected";

export interface LogGoogleEventInput {
  event_type: GoogleEventType;
  outcome: GoogleEventOutcome;
  calendar_id?: string;
  store_id?: string;
  dedupe_key?: string;
  conflict_type?: string;
  error_class?: GoogleErrorClass;
  google_tracked_count?: number;
  d1_tracked_count?: number;
  drift?: number;
  swept_count?: number;
  grace_seconds?: number;
  conflict_count?: number;
  threshold?: number;
  window_minutes?: number;
  // Free-form error message (only used by *_failed events). Passed through
  // the same redactor as other strings so tokens / phone numbers / keys
  // are stripped before the line lands in Cloudflare Logs.
  error_message?: string;
}

const acceptCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;

import {
  isCalendarIdShape,
  isSensitiveContextKey,
  joinedPiiSpans,
  normalizeForPii,
  phoneEndAfter,
  pushEndpointEnd,
  redactEmailsAndPhones,
  redactPushEndpoints,
  SERVICE_IDENTIFIER_KEY_PATTERN
} from "./pii-normalize";
import { readErrorMessage } from "./outbound-timeout";

// Every "Bearer" starts a token, one at the end of the token before it too: normalising turns a full-width
// separator such as "／" into a token character, so "Bearer a／Bearer b" reads as one token followed by "b".
// Normalising also composes a letter and a combining mark after it into one letter ("E" and U+0301 become
// "É"), which the token takes, with any mark that composes with nothing (U+0483).
const BEARER_PATTERN =
  /(?=(Bearer\s+[A-Z0-9._~+/\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF\p{M}-]+=*))/giu;
// A key also follows an ampersand escaped in JSON ("\u0026", at any escape depth) or in a URL ("%26"), which
// must not hide it; so a key holds neither "%26" nor a run of backslashes before "u0026". Other escapes stay in it
// ("%EF%BD%81ccess_token"), and so does any other run of backslashes, as before: a key that then cannot be decoded
// ("access_token\%") has its value hidden. An escape run is read only from its first backslash, and taken whole
// inside a key, so a long run is not retried from each one.
const QUERY_TOKEN_PATTERN = /([?&]|(?<!\\)\\+u0026|%26)((?:[^?=&\s"'\\%]|%(?!26)|(?=(\\+))\3(?!u0026))+)=/g;
// A key is also read whole, from a "?" or "&" to "=", escapes included, as it was before escaped ampersands were
// read: a key that cannot be decoded whole ("access_token%ZZ%26page") keeps its value hidden, though
// QUERY_TOKEN_PATTERN reads only "page" after its "%26".
const WHOLE_QUERY_KEY_PATTERN = /([?&])([^?=&\s"']+)=/g;
// An ampersand encoded twice or more ("%2526", "%252526") separates a key as well. It is a third reading, so the
// two above still read every key they read: a key holding such a run there still has its value hidden when it
// cannot be decoded.
const DEEP_QUERY_TOKEN_PATTERN = /(%(?:25)+26)((?:[^?=&\s"'\\%]|%(?!(?:25)*26)|(?=(\\+))\3(?!u0026))+)=/g;
// The algorithm word is optional: PKCS#8 keys, such as Google service-account keys, say only
// `BEGIN PRIVATE KEY`. A key with no END line takes the rest of the string: its first lines can
// hold the whole secret, and no header is read to the end of the string more than once.
const KEY_HEADER_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const KEY_FOOTER_PATTERN = /-----END [A-Z ]*PRIVATE KEY-----/;
const KEY_HEADERS = new RegExp(KEY_HEADER_PATTERN.source, "g");
const PRIVATE_KEY_PATTERN = new RegExp(String.raw`${KEY_HEADER_PATTERN.source}(?:[\s\S]*?${KEY_FOOTER_PATTERN.source}|[\s\S]*)`, "g");
// A key escaped inside a JSON string (JSON stringified twice) matches too. An escape run is read only
// from its first backslash, so a long run of backslashes is not retried from each one. A key can hold
// any character but a quote, a backslash or a space, so one that only normalising makes sensitive
// ("ａccess_token", "ⓐccess_token") has its value bounded here too: keys are compared once normalised.
// A Unicode escape in a key is read at any escape depth ("\\u0061" once stringified again).
const INLINE_JSON_KEY_PATTERN = /(?<!\\)\\*"((?:[^"\\\s]|\\+u[\da-f]{4}){1,64})\\*"\s*:\s*/gi;
const JSON_VALUE_CLOSERS: Readonly<Record<string, string>> = { "{": "}", "[": "]" };

// Stands for the label of a value the raw query pass redacted until the normalised pass has run, so that a
// "[REDACTED]" in the input cannot pass for one. One in the input is replaced first.
const RAW_QUERY_LABEL = "\uE000";

/**
 * Whether a key is sensitive as keys were read before a question mark at their start was dropped: "？email" and
 * "amp;﹖phone" were no keys then, and the value of one that is sensitive only without it has no raw end to trust.
 */
function sensitiveAsBefore(key: string): boolean {
  return isSensitiveContextKey(key) && !/^(?:(?:amp|#0*38|#x0*26);)*\?/i.test(normalizeForPii(key));
}

/** Whether one decoding hides a query key's value: it cannot be decoded, or is sensitive as before once decoded. */
function hidesQueryValueOnce(key: string): boolean {
  try {
    return sensitiveAsBefore(decodeURIComponent(key));
  } catch {
    return true;
  }
}

/**
 * Whether the value of a query key is hidden: the key cannot be decoded, or is sensitive once decoded. A key escaped
 * again ("%2561ccess_token") is read up to four layers deep and hidden if it still changes after the fourth; a "%"
 * that only an earlier layer decoded ("discount%25" reads "discount%") ends the reading.
 */
function hidesQueryValue(key: string): boolean {
  let text: string;
  try {
    text = decodeURIComponent(key);
  } catch {
    return true;
  }
  for (let layer = 1; ; layer += 1) {
    if (isSensitiveContextKey(text)) return true;
    let next: string;
    try {
      next = decodeURIComponent(text);
    } catch {
      return false;
    }
    if (next === text) return false;
    if (layer === 4) return true;
    text = next;
  }
}

/**
 * Where a sensitive query value that starts at `start` ends on the raw text. It runs to the next ampersand
 * or quote, not to a space: a phone number, a name, a key or a token can hold spaces. One that opens with a
 * quote or a bracket has no end to trust, unless the bracket opens a label an earlier pass wrote.
 */
function rawQueryValueEnd(value: string, start: number, strings: JsonStrings): number {
  // An empty value right before the closing quote of the JSON string around it ('?access_token=","x":1')
  // ends there: the quote is followed by the next key or a closing bracket.
  const head = value.slice(start, start + 64);
  if (/^\\*"\s*(?:,\s*\\*"|[}\]])/.test(head)) return start;
  // So does one before the next element of an array, a number or a literal ('["…?access_token=",403]'), when
  // the quote closes a string that opened after "[" or ",": an array element, or a quoted phrase after a comma
  // in other text, whose value ends there too. A quote and a number with no such string have no end to trust.
  const literal = /^(\\*)"\s*,\s*(?:-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null)\s*[,\]]/.exec(head);
  if (literal !== null && strings.closesArrayElement(start + literal[1].length, literal[1].length)) return start;
  let first = start;
  while (value[first] === "\\") first += 1;
  if (!value.startsWith("[REDACTED", first) && /^["'{[]/.test(normalizeForPii(value[first] ?? ""))) return value.length;
  const delimiter = /[&"']/g;
  delimiter.lastIndex = start;
  let end = delimiter.exec(value)?.index ?? value.length;
  // A key or a push endpoint that goes on past that end (a quote can stand between a key's header and its
  // lines, and an endpoint's path can hold an ampersand) is taken whole, and the value then runs on to the
  // next delimiter after it.
  for (let from = start; end < value.length; ) {
    from = Math.max(keyEnd(value, from, end), pushEndpointEnd(value, from, end));
    if (from <= end) break;
    delimiter.lastIndex = from;
    end = delimiter.exec(value)?.index ?? value.length;
  }
  if (value[end] === '"') {
    // Backslashes right before the quote escape it in the JSON string around the value: they are not the value.
    // The value follows an equals sign, so they never run back past its start.
    while (value[end - 1] === "\\") end -= 1;
  }
  return end;
}

/**
 * Where the last key in value[from, end) ends when it goes on past `end`, otherwise `end`. A key whose
 * header only normalising shows has no raw end to trust and takes the rest of the string.
 */
function keyEnd(value: string, from: number, end: number): number {
  const text = normalizeForPii(value.slice(from, end));
  if (!text.includes("-----")) return end;
  const last = [...text.matchAll(KEY_HEADERS)].at(-1);
  if (last === undefined || KEY_FOOTER_PATTERN.test(text.slice(last.index))) return end;
  const raw = [...value.slice(from, end).matchAll(KEY_HEADERS)].at(-1);
  if (raw === undefined) return value.length;
  const key = new RegExp(PRIVATE_KEY_PATTERN.source, "y");
  key.lastIndex = from + raw.index;
  key.exec(value);
  // A raw key that ends inside the value is not the one normalising shows open: that one has no raw end.
  return key.lastIndex > end ? key.lastIndex : value.length;
}

// The deepest escape a JSON string is followed to: its quotes have 15 backslashes (JSON stringified five times).
const MAX_STRING_ESCAPES = 15;

interface JsonStrings {
  closesArrayElement(quote: number, escapes: number): boolean;
}

/**
 * Reads the quotes of `value` once, left to right, to tell which JSON strings are open. A string escaped
 * inside a JSON string (stringified twice or more) opens and closes at quotes behind as many backslashes as
 * its first one, `escapes`, more twice as many again for each backslash in it: a quote whose run r has
 * r % (2 * escapes + 2) === escapes. A quote is read at the shallowest depth it fits, and the strings escaped
 * deeper, which lie inside the one it opens or closes, end there. Positions must be asked for in order.
 */
function jsonStrings(value: string): JsonStrings {
  // Where the string open at each escape depth opened, or -1.
  const opened = new Array<number>(MAX_STRING_ESCAPES + 1).fill(-1);
  let read = 0;
  return {
    /** Whether the quote at `quote`, behind `escapes` backslashes, closes a string that opened after "[" or ",". */
    closesArrayElement(quote: number, escapes: number): boolean {
      if (escapes > MAX_STRING_ESCAPES) return false;
      for (; read < quote; read += 1) {
        if (value[read] !== '"') continue;
        let run = 0;
        while (value[read - 1 - run] === "\\") run += 1;
        for (let depth = 0; depth <= MAX_STRING_ESCAPES; depth += 1) {
          if (run % (2 * depth + 2) !== depth) continue;
          opened[depth] = opened[depth] < 0 ? read : -1;
          opened.fill(-1, depth + 1);
          break;
        }
      }
      if (opened[escapes] < 0) return false;
      let before = opened[escapes] - 1;
      while (before >= 0 && value[before] === "\\") before -= 1;
      while (before >= 0 && /\s/.test(value[before])) before -= 1;
      return value[before] === "[" || value[before] === ",";
    }
  };
}

/**
 * The values of sensitive query keys that `pattern` reads in `value`, as [start, end) ranges in order. On the raw text,
 * a value keeps the end rawQueryValueEnd finds only when its key follows a raw "?" or "&" and is sensitive as before
 * once decoded (hidesQueryValueOnce): such values were read so before keys were also read after "%26", "\u0026" and
 * "%2526", escaped again, or with a question mark before them. Any other value runs to the end of the string, an empty
 * one too: an end there would take away text the later passes read once normalised, such as a key that only
 * normalising shows ('＆email＝'), whose value runs to the end of the string. `toEnd` hears of each such value.
 */
function sensitiveQueryValues(
  pattern: RegExp,
  value: string,
  normalised: boolean,
  toEnd?: () => void
): [number, number][] {
  const queries = new RegExp(pattern);
  const strings = jsonStrings(value);
  const ranges: [number, number][] = [];
  let match: RegExpExecArray | null;
  while ((match = queries.exec(value)) !== null) {
    if (!hidesQueryValue(match[2])) continue;
    const start = queries.lastIndex;
    // On the raw text, a value read as before ends at its raw end. In the normalised text, a value the raw pass
    // redacted is its label, which is skipped. Any other value has no raw end to trust and runs to the end.
    const bounded = !normalised && (match[1] === "?" || match[1] === "&") && hidesQueryValueOnce(match[2]);
    let end: number;
    if (bounded) end = rawQueryValueEnd(value, start, strings);
    else if (normalised && value.startsWith(RAW_QUERY_LABEL, start)) end = start + RAW_QUERY_LABEL.length;
    else {
      end = value.length;
      toEnd?.();
    }
    ranges.push([start, end]);
    queries.lastIndex = end;
  }
  return ranges;
}

/**
 * `value` with the values of sensitive query keys replaced by a label. A key is read whole from a "?" or "&"
 * (WHOLE_QUERY_KEY_PATTERN), after an escaped ampersand (QUERY_TOKEN_PATTERN) and after one encoded again
 * (DEEP_QUERY_TOKEN_PATTERN), each over the same text, and a value any reading hides is hidden: none takes away text
 * another reads.
 */
function redactQueryParameters(value: string, normalised = false, toEnd?: () => void): string {
  const label = normalised ? "[REDACTED]" : RAW_QUERY_LABEL;
  // With no escaped ampersand in the text, the other two readings find only keys the whole one reads.
  const patterns = [WHOLE_QUERY_KEY_PATTERN];
  if (value.includes("%26") || value.includes("u0026")) patterns.push(QUERY_TOKEN_PATTERN);
  if (/%(?:25)+26/.test(value)) patterns.push(DEEP_QUERY_TOKEN_PATTERN);
  const ranges = patterns
    .flatMap((pattern) => sensitiveQueryValues(pattern, value, normalised, toEnd))
    .sort((a, b) => a[0] - b[0]);
  const parts: string[] = [];
  let copiedUntil = 0;
  for (const [start, end] of ranges) {
    // A value that starts inside, or right after, one already hidden goes with it under the same label.
    if (parts.length > 0 && start <= copiedUntil) {
      copiedUntil = Math.max(copiedUntil, end);
      continue;
    }
    parts.push(value.slice(copiedUntil, start), label);
    copiedUntil = end;
  }
  parts.push(value.slice(copiedUntil));
  return parts.join("");
}

function jsonStringEnd(value: string, start: number): number {
  for (let index = start + 1; index < value.length; index += 1) {
    if (value[index] === "\\") index += 1;
    else if (value[index] === '"') return index + 1;
  }
  return value.length;
}

function jsonValueEnd(value: string, start: number, escapes: number): number {
  // A full-width quote or bracket opens the value only once normalised, so its end cannot be found here.
  const opener = normalizeForPii(value[start] ?? "");
  if (opener !== (value[start] ?? "") && /^["{[]/.test(opener)) return value.length;
  if (value[start] === '"') return jsonStringEnd(value, start);
  let quote = start;
  while (value[quote] === "\\") quote += 1;
  // An escaped string is escaped as deep as its key; one escaped to another depth is malformed.
  if (quote > start && value[quote] === '"' && quote - start === escapes) return escapedJsonStringEnd(value, quote, escapes);
  if (JSON_VALUE_CLOSERS[value[start]]) return jsonContainerEnd(value, start, escapes);
  // A bare value is a number or a literal, read to its last character: what follows must end it. Any other
  // is malformed and has no end to trust.
  const bare = /-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null/y;
  bare.lastIndex = start;
  return bare.exec(value) === null ? value.length : bare.lastIndex;
}

/**
 * Where a string escaped inside a JSON string (JSON stringified twice or more), opened by the quote at
 * `quote` behind `escapes` backslashes, closes: at the next quote behind as many, more twice as many again
 * for each backslash in the string. A quote in the string has one more escape and is skipped.
 */
function escapedJsonStringEnd(value: string, quote: number, escapes: number): number {
  for (let index = quote + 1; index < value.length; index += 1) {
    if (value[index] !== '"') continue;
    let run = 0;
    while (value[index - 1 - run] === "\\") run += 1;
    if (run % (2 * escapes + 2) === escapes) return index + 1;
  }
  return value.length;
}

/**
 * Where the JSON object or array that opens at `start` closes; the end of the string when that cannot be
 * told. In JSON escaped `escapes` deep (stringified that many more times), a string opens at a quote behind
 * that many backslashes; any other quote outside a string means the value is malformed.
 */
function jsonContainerEnd(value: string, start: number, escapes: number): number {
  const closers: string[] = [];
  let index = start;
  while (index < value.length) {
    if (value[index] === "\\" || value[index] === '"') {
      let quote = index;
      while (value[quote] === "\\") quote += 1;
      if (value[quote] !== '"') {
        index = quote;
        continue;
      }
      if (quote - index !== escapes) return value.length;
      index = (escapes === 0 ? jsonStringEnd(value, quote) : escapedJsonStringEnd(value, quote, escapes));
      continue;
    }
    // A full-width bracket outside a string is read as the bracket it becomes once normalised. A full-width
    // quote would open a string whose raw end cannot be found.
    const char = value[index] > "~" ? normalizeForPii(value[index]) : value[index];
    if (char === '"') return value.length;
    if (JSON_VALUE_CLOSERS[char]) closers.push(JSON_VALUE_CLOSERS[char]);
    else if (char === "}" || char === "]") {
      if (closers.pop() !== char) return value.length;
      if (closers.length === 0) return index + 1;
    }
    index += 1;
  }
  // A truncated/malformed sensitive value must not expose its remaining text.
  return value.length;
}

function skipJsonWhitespace(value: string, next: number, escaped: boolean): number {
  while (next < value.length) {
    if (/\s/u.test(value[next])) {
      next += 1;
      continue;
    }
    if (!escaped || value[next] !== "\\") break;
    let marker = next + 1;
    while (value[marker] === "\\") marker += 1;
    if (!/[nrt]/.test(value.charAt(marker))) break;
    next = marker + 1;
  }
  return next;
}

function redactJsonFields(value: string, untilEnd = false, toEnd?: () => void): string {
  const fields = new RegExp(INLINE_JSON_KEY_PATTERN);
  const parts: string[] = [];
  let copiedUntil = 0;
  let match: RegExpExecArray | null;
  while ((match = fields.exec(value)) !== null) {
    const key = match[1].replace(/\\+u([\da-f]{4})/gi, (_escape, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)));
    if (!isSensitiveContextKey(key)) continue;
    // A key escaped inside a JSON string has its value and its label escaped the same way. The value of a key read
    // only once normalised, or sensitive only without a question mark before it, has no raw end to trust.
    const escape = /^\\*/.exec(match[0])?.[0] ?? "";
    const bounded = !untilEnd && sensitiveAsBefore(key);
    let end = bounded ? jsonValueEnd(value, fields.lastIndex, escape.length) : value.length;
    // A key whose header is in the value and whose END line is not goes on past it.
    if (end < value.length) end = Math.max(end, keyEnd(value, fields.lastIndex, end));
    // What follows the value must end it (a comma or a closing bracket), past spaces and, in escaped JSON,
    // escaped line breaks and tabs: an ambiguous suffix can still belong to the secret in malformed diagnostics.
    const next = skipJsonWhitespace(value, end, escape.length > 0);
    if (next < value.length && !",]}".includes(value[next])) end = value.length;
    if (end === value.length) toEnd?.();
    parts.push(value.slice(copiedUntil, match.index), `${escape}"[REDACTED]${escape}":${escape}"[REDACTED]${escape}"`);
    copiedUntil = end;
    // Skip the complete value once, including nested containers and strings.
    fields.lastIndex = end;
  }
  parts.push(value.slice(copiedUntil));
  return parts.join("");
}

export const MAX_STRING_LENGTH = 256;

const VALID_ERROR_CLASSES: ReadonlySet<string> = new Set<GoogleErrorClass>([
  "google_auth_failure",
  "google_quota_exceeded",
  "google_api_unavailable",
  "sync_token_invalid",
  "sync_token_missing",
  "channel_token_mismatch",
  "conflict_detected",
  "fingerprint_mismatch",
  "webhook_unauthenticated",
  "unexpected"
]);

/**
 * Redacts bearer tokens. A token that ends inside a phone number, an address,
 * a LINE userId or a Web Push endpoint ("Bearer 090 1234 5678") takes the
 * rest of it: what is left would no longer look like one to the later passes.
 */
function redactBearerTokens(text: string): string {
  let spans: Array<{ start: number; end: number }> | undefined;
  let next = 0;
  let out = "";
  let copied = 0;
  for (const match of text.matchAll(BEARER_PATTERN)) {
    const tokenEnd = match.index + match[1].length;
    let end = phoneEndAfter(text, tokenEnd);
    // Only a phone number the token ran into (it can overlap another), an address character or the ":" of a
    // URL carries one of the others on past the token.
    if (end > tokenEnd || /[A-Za-z0-9._%+@:-]/.test(text[end] ?? "")) {
      spans ??= joinedPiiSpans(text);
      while (next < spans.length && spans[next].end <= end) next++;
      if (next < spans.length && spans[next].start < end) end = spans[next].end;
    }
    // A token that starts inside the text just redacted joins it.
    if (match.index >= copied) out += `${text.slice(copied, match.index)}[REDACTED]`;
    copied = Math.max(copied, end);
  }
  return out + text.slice(copied);
}

const redactSecretPatterns = (value: string): string =>
  redactBearerTokens(value.replace(PRIVATE_KEY_PATTERN, "[REDACTED]"));

/**
 * JSON and query values are bounded on the raw text first: normalising can turn a full-width quote,
 * ampersand or bracket inside a value into an ASCII delimiter. Keys are compared once normalised.
 * Then the text is NFKC- and dash-normalised. A query or JSON value that only the normalised text shows has
 * no raw end to trust, so it takes the rest of the string; the query pass runs before the key and token
 * patterns, which a raw-text match could only take part of, so a token they shorten cannot bound the
 * value either. Shared with the Sentry filter: `toEnd` hears of each query value these passes run to the end of the
 * string because it has no raw end to trust (not of one whose raw end the string's end happens to be), and of each
 * JSON value they hide to the end of the string: its end not trusted, not found, or the string's own.
 */
export function redactSecretsAndNormalise(value: string, toEnd?: () => void): string {
  const raw = redactJsonFields(value.replaceAll(RAW_QUERY_LABEL, "\uFFFD"), false, toEnd);
  const text = normalizeForPii(redactQueryParameters(raw, false, toEnd));
  const clean = redactJsonFields(redactSecretPatterns(redactQueryParameters(text, true, toEnd)), true, toEnd);
  return clean.replaceAll(RAW_QUERY_LABEL, "[REDACTED]");
}

function redactString(value: string, toEnd?: () => void): string {
  // LINE userIds, addresses and phone numbers are found together, so a number in an address takes the
  // whole address, and neither an address nor a LINE userId can leave part of a number.
  let result = redactEmailsAndPhones(redactSecretsAndNormalise(value, toEnd), "[REDACTED]", "[REDACTED]", "[REDACTED]");
  // A Web Push endpoint is a capability URL (see redactPushEndpoints): its origin stays, its token goes. Run after
  // the numbers and addresses, in the Sentry filter's order, whose second pass calls this again harmlessly.
  result = redactPushEndpoints(result);
  // Code-point aware truncate so surrogate pairs (emoji / CJK Extension B+)
  // aren't split mid-character — preserves valid Unicode in Cloudflare Logs.
  const codePoints = Array.from(result);
  if (codePoints.length > MAX_STRING_LENGTH) {
    result = codePoints.slice(0, MAX_STRING_LENGTH).join("") + "…(truncated)";
  }
  return result;
}

/**
 * `value` with secrets and PII redacted under `key`. `toEnd` hears of a value hidden with no raw end (see
 * redactSecretsAndNormalise).
 */
export function sanitizeValue(key: string, value: unknown, toEnd?: () => void): unknown {
  if (isSensitiveContextKey(key)) {
    return "[REDACTED]";
  }
  if (typeof value === "string") {
    if (
      SERVICE_IDENTIFIER_KEY_PATTERN.test(key) &&
      isCalendarIdShape(value)
    ) {
      // Well-formed service identifier (calendar_id). Skip PII pattern
      // redaction so Gmail-shaped primary-calendar IDs (e.g. `store@gmail.com`)
      // stay intact for operator correlation. Anything failing the shape
      // check (whitespace, Bearer noise, PEM body) falls through to full
      // redactString below. Code-point aware truncate to preserve surrogate
      // pairs in long identifiers (unlikely but cheap to handle).
      const valueCodePoints = Array.from(value);
      return valueCodePoints.length > MAX_STRING_LENGTH
        ? valueCodePoints.slice(0, MAX_STRING_LENGTH).join("") + "…(truncated)"
        : value;
    }
    return redactString(value, toEnd);
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => sanitizeValue(String(index), item, toEnd));
  }
  if (typeof value === "object" && value !== null) {
    const sanitized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      sanitized[k] = sanitizeValue(k, v, toEnd);
    }
    return sanitized;
  }
  return value;
}

/**
 * An error's message for a log line, with secrets and PII hidden as in a Sentry event's exception: a console call is
 * not passed through the log pass on its own. It reads an error as the console call read it before, so no more and no
 * less of it shows than did: `message` (the default) as an Error's message and anything else as String() reads it
 * ("[object Object]" for a plain object), `plain` as readErrorMessage reads it (a plain object's message too), and
 * `string` as String(error) (an Error with its type name, "TypeError: …"). Like every logged string, it is cut at
 * MAX_STRING_LENGTH.
 */
export function errorText(
  error: unknown,
  { read = "message" }: { read?: "message" | "plain" | "string" } = {}
): string {
  try {
    // Made a string first: a message that is an object would otherwise keep its own toString past the log pass.
    let text: string;
    if (read === "plain") text = String(readErrorMessage(error));
    else if (read === "string") text = String(error);
    else text = error instanceof Error ? String(error.message) : String(error);
    return String(sanitizeValue("error_message", text));
  } catch {
    // A message that cannot be read as a string (no prototype, a throwing getter) must not turn a logged failure
    // into a thrown one.
    return "[unreadable error]";
  }
}

function addStrField(out: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value !== undefined) out[key] = sanitizeValue(key, value);
}

function addCountField(out: Record<string, unknown>, key: string, raw: number | undefined): void {
  const v = acceptCount(raw);
  if (v !== undefined) out[key] = v;
}

export function sanitize(input: LogGoogleEventInput): Record<string, unknown> {
  const result: Record<string, unknown> = {
    event_type: input.event_type,
    outcome: input.outcome
  };
  addStrField(result, "calendar_id", input.calendar_id);
  addStrField(result, "store_id", input.store_id);
  addStrField(result, "dedupe_key", input.dedupe_key);
  addStrField(result, "conflict_type", input.conflict_type);
  if (input.error_class !== undefined) {
    result.error_class = VALID_ERROR_CLASSES.has(input.error_class)
      ? input.error_class
      : "unexpected";
  }
  addCountField(result, "google_tracked_count", input.google_tracked_count);
  addCountField(result, "d1_tracked_count", input.d1_tracked_count);
  addCountField(result, "drift", input.drift);
  addCountField(result, "swept_count", input.swept_count);
  addCountField(result, "grace_seconds", input.grace_seconds);
  addCountField(result, "conflict_count", input.conflict_count);
  addCountField(result, "threshold", input.threshold);
  addCountField(result, "window_minutes", input.window_minutes);
  addStrField(result, "error_message", input.error_message);
  return result;
}

export function logGoogleEvent(input: LogGoogleEventInput): void {
  const payload = {
    ...sanitize(input),
    ts: new Date().toISOString()
  };
  console.log(JSON.stringify(payload));
}
