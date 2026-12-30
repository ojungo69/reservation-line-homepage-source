/**
 * Shared PII normalization + pattern constants.
 *
 * Three consumers:
 *  - src/logging.ts: redacts Cloudflare Logs payloads with bare `[REDACTED]` sentinels
 *  - src/sentry-pii-filter.ts: redacts Sentry event payloads with category labels
 *  - src/google/calendar-sync.ts: sanitizes customer names for Google Calendar summaries
 */

// LINE userId (Messaging API user identifier). Letter `U` + 32 hex chars.
export const LINE_USER_ID_PATTERN = /U[0-9a-fA-F]{32}/g;
const LINE_USER_ID_LENGTH = 33;

/** Bound the amount of diagnostic text we redact before adding the truncation marker. */
export const REDACTOR_INPUT_MAX_LEN = 4096;
export const TRUNCATED_MARK = "…(truncated)";

// Non-ASCII dashes: U+2010 HYPHEN..U+2015 HORIZONTAL BAR, U+2212 MINUS,
// U+30FC KATAKANA-HIRAGANA PROLONGED SOUND MARK.
const NON_ASCII_DASHES = /[\u2010-\u2015\u2212\u30FC]/g;

// Phone-separator characters that humans insert: whitespace, parens, period,
// slash, dash/hyphen, plus, zero-width chars (U+200B..U+200F), and invisible
// characters that can split a number: control characters (U+0000..U+001F,
// U+007F), the soft hyphen (U+00AD), the combining grapheme joiner (U+034F),
// the Arabic letter mark (U+061C), the Mongolian vowel separator (U+180E),
// bidi controls (U+202A..U+202E), U+2060..U+206F (word joiner, invisible
// operators, isolates, deprecated format characters) and variation selectors
// (U+FE00..U+FE0F).
export const PHONE_SEPARATORS = /^(?:[\s()./\\\-+\u0000-\u0008\u000E-\u001F\u007F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F]|\u034F)+$/;

// Digits we recognise as a phone number once its separators are gone:
//   - 10-11 digit 0-prefixed domestic (0751234567 Kyoto / 09012345678 mobile / 0312345678 Tokyo)
//   - 11-12 digit 81-prefixed international (+81 stripped of `+`), or 13-14 with the 00 prefix (0081)
const PHONE_DIGITS = /^(?:0\d{9,10}|(?:00)?81\d{9,10})$/;
const PHONE_MAX_DIGITS = 14;

/**
 * Keys whose values are service identifiers (Google Calendar ID, etc.) and
 * should NOT receive PII redaction even when their value happens to be
 * email-shaped (e.g. `someone@gmail.com` for a user's primary calendar).
 *
 * Calendar IDs are structurally identifiers, not free-form content, so they
 * can't legitimately carry customer phones, LINE userIds, or Bearer tokens.
 * Operators rely on the raw ID to correlate sync events.
 */
export const SERVICE_IDENTIFIER_KEY_PATTERN = /^calendar_?id$/i;

/**
 * Extended sensitive context-key blocklist (token/secret + LINE/customer PII
 * fields). Matched case-insensitively after stripping `-` / `_` separators
 * so `set-cookie`, `set_cookie`, and `setCookie` all hit the same entry.
 */
const SENSITIVE_KEYS_NORMALIZED: ReadonlySet<string> = new Set<string>([
  "xdeviceauth",
  "pushtoken",
  "apnskeyjson",
  "accesstoken",
  "idtoken",
  "lineaccesstoken",
  "xlineidtoken",
  "xlineaccesstoken",
  "turnstiletoken",
  "nonce",
  "xlinenonce",
  "xlinesignature",
  "xgoogchanneltoken",
  "cfaccessclientsecret",
  "refreshtoken",
  "synctoken",
  "nextsynctoken",
  "channeltoken",
  "authorization",
  "privatekey",
  "clientsecret",
  "channelsecret",
  "lineminiappjson",
  "lineminiappsecretsjson",
  "liffaccesstoken",
  "lineservicetoken",
  "notificationtoken",
  "lineuserid",
  "recipientuserid",
  "recipientid",
  "recipientlineuserid",
  "lineidentityid",
  "displayname",
  "displaynamekana",
  "customerdisplayname",
  "customername",
  "customerphone",
  "customeremail",
  "phone",
  "phonenormalized",
  "phonehash",
  "email",
  "address",
  "location",
  "payloadjson",
  "consentsignaturehash",
  "providermessageid",
  "cookie",
  "setcookie",
  "cfaccessjwtassertion"
]);

export function isSensitiveContextKey(key: string): boolean {
  if (!key) return false;
  // A combining mark stays in a key once normalised, alone or in the letter it composes with, and no sensitive key
  // holds one. Such a key is not normalised: a long run of marks out of order takes time that grows with its square.
  if (/\p{M}/u.test(key)) return false;
  // Normalised, so a full-width or other compatibility form of a key (`ａccess_token`) is found too. An ampersand
  // written as an HTML character reference in front of it ("&amp;email=", "&#38;email=") is not part of it, nor is
  // a question mark that a URL's query kept at the start of a key ("??id_token=", "&?id_token=").
  const name = normalizeForPii(key).toLowerCase().replace(/^(?:\?|(?:amp|#0*38|#x0*26);)+/, "");
  return SENSITIVE_KEYS_NORMALIZED.has(name.replace(/[-_]/g, ""));
}

/** Normalize for PII matching: NFKC + dash normalization. */
export function normalizeForPii(value: string): string {
  // NFKC leaves ASCII as it is, and the dashes are not ASCII: the passes call this on many short slices.
  if (!/[^\x00-\x7F]/.test(value)) return value;
  return value.normalize("NFKC").replace(NON_ASCII_DASHES, "-");
}

const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";

/**
 * Moves a redaction edge over the punctuation that belongs to the number,
 * such as "(" or "+". It stops at whitespace, keeps punctuation that joins
 * the number to more digits, and never moves back before `floor` (text
 * already written out).
 */
function widenEdge(text: string, edge: number, step: -1 | 1, floor: number): number {
  let at = edge;
  for (;;) {
    const i = step < 0 ? at - 1 : at;
    if (i < 0 || i >= text.length) return at;
    const ch = text[i];
    if (/\s/.test(ch)) return at;
    if (!PHONE_SEPARATORS.test(ch)) return isDigit(ch) ? edge : at;
    if (i < floor) return edge;
    at += step;
  }
}

/** A stretch of text: `start` is in it, `end` is not. */
interface Range {
  start: number;
  end: number;
}

/** A maximal run of digits inside a run of digits and phone separators. */
interface DigitGroup {
  start: number;
  end: number;
  /** Capped at PHONE_MAX_DIGITS + 1: a longer group cannot be part of a phone number. */
  digits: string;
}

/** A stretch of normalised text to replace with `label`. */
interface Span {
  start: number;
  end: number;
  label: string;
}

/**
 * Replaces each span of `text` by its label. A span that overlaps the one
 * before it joins it; the joined span takes `prefer` if any part has it,
 * otherwise the first label.
 */
function replaceSpans(text: string, spans: readonly Span[], prefer?: string): string {
  let out = "";
  let copied = 0;
  let current: Span | null = null;
  const write = () => {
    if (current === null) return;
    out += text.slice(copied, current.start) + current.label;
    copied = current.end;
  };
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (current !== null && span.start < current.end) {
      current.end = Math.max(current.end, span.end);
      if (span.label === prefer) current.label = prefer;
      continue;
    }
    write();
    current = { ...span };
  }
  write();
  return out + text.slice(copied);
}

// The separators the redactor before this one joined digit groups with. It read only whole runs of digits and
// these as numbers.
const WHOLE_RUN_SEPARATOR = /[\s()./\\\-+\u200B-\u200F\u2060]/;

/**
 * Whether no digits stand next to groups[first..last], across WHOLE_RUN_SEPARATOR characters: the stretch is a
 * whole run, which the redactor before this one read as a number when its digits had a phone shape.
 */
function isWholeRun(text: string, groups: readonly DigitGroup[], first: number, last: number): boolean {
  let before = groups[first].start - 1;
  while (before >= 0 && WHOLE_RUN_SEPARATOR.test(text[before])) before--;
  let after = groups[last].end;
  while (after < text.length && WHOLE_RUN_SEPARATOR.test(text[after])) after++;
  return !isDigit(text[before] ?? "") && !isDigit(text[after] ?? "");
}

const isYear = (group: DigitGroup | undefined): boolean =>
  group?.digits.length === 4 && (group.digits.startsWith("19") || group.digits.startsWith("20"));

/** Whether groups k, k+1 and k+2 are a date: a year, a month and a day joined twice by the same "-", "/" or ".". */
function isDate(text: string, groups: readonly DigitGroup[], k: number): boolean {
  const [year, month, day] = [groups[k], groups[k + 1], groups[k + 2]];
  const separator = text.slice(year.end, month.start);
  if (!isYear(year) || separator.length !== 1 || !"-/.".includes(separator) || text.slice(month.end, day.start) !== separator) {
    return false;
  }
  if (month.digits.length > 2 || day.digits.length > 2) return false;
  const monthNumber = Number(month.digits);
  const dayNumber = Number(day.digits);
  return monthNumber >= 1 && monthNumber <= 12 && dayNumber >= 1 && dayNumber <= 31;
}

// A part of an IPv4 address: 0 to 255, with no leading zero.
const OCTET = /^(?:0|[1-9]\d{0,2})$/;

/**
 * Whether groups k to k+3 are an IPv4 address: four octets joined by "." ("81.127.185.214"), and no more. After
 * "+", across spaces or "(", digits that start a phone number (0 or 81) are no address ("+81.90.123.45 678",
 * "+ 8.1.90.123 45678").
 */
function isIpv4(text: string, groups: readonly DigitGroup[], k: number): boolean {
  const joined = (i: number): boolean => i > 0 && i < groups.length && text.slice(groups[i - 1].end, groups[i].start) === ".";
  if (joined(k) || joined(k + 4)) return false;
  if (/^(?:0|81)/.test(groups[k].digits + groups[k + 1].digits)) {
    let lead = groups[k].start - 1;
    while (lead >= 0 && /[\s(]/.test(text[lead])) lead--;
    if (text[lead] === "+") return false;
  }
  for (let i = k; i < k + 4; i++) {
    if (!OCTET.test(groups[i].digits) || Number(groups[i].digits) > 255) return false;
    if (i > k && !joined(i)) return false;
  }
  return true;
}

/**
 * Whether the digits before the ":" at `colon` read as an hour: one or two digits after no letter, or after the
 * "T" that follows an ISO 8601 date ("2026-12-04T10:00"). After another letter they number a label ("TEL1:03 …",
 * "電話3:03 …", "TEL1T1:03 …").
 */
function isHour(text: string, colon: number): boolean {
  let start = colon;
  while (start > 0 && isDigit(text[start - 1])) start--;
  if (colon - start < 1 || colon - start > 2) return false;
  // The character before them, a surrogate pair whole.
  const before = text.slice(Math.max(0, start - 2), start);
  return !/\p{L}$/u.test(before) || /\d{4}-\d{2}-\d{2}T$/.test(text.slice(Math.max(0, start - 11), start));
}

/**
 * Where a phone number may start in a run. One that starts on a `held` group counts only when it takes the
 * whole run, as the redactor before this one read it, and has no date in it: the month or day of a date
 * ("2026-12-01 - 2026-12-31"), a part of an IPv4 address ("2026-12-01 81.127.185.214") and a group that starts
 * inside a LINE userId ("U…cd01 2026-12-04"), whose digits are the ID's. One that starts on the minutes or
 * seconds of a time, which ":" splits from its hour (isHour; `time`), counts when it takes the whole run, or no month
 * or day of a date and no part of an IPv4 address: a label that ends in a digit can come before a phone number
 * ("TEL1:03 1234 5678 2"), and only a time before more digits is kept ("09:00 - 2026-12-01 10:00",
 * "+09:00 - 10.207.179.227:443"). `dates` marks the year of each date.
 */
function heldStarts(
  text: string,
  groups: readonly DigitGroup[],
  insideLineId: (at: number) => boolean
): { held: boolean[]; dates: boolean[]; time: boolean } {
  const held = groups.map((group) => insideLineId(group.start));
  const dates = groups.map(() => false);
  const first = groups[0];
  const time = first?.digits.length === 2 && first.digits <= "59" && text[first.start - 1] === ":" && isHour(text, first.start - 1);
  for (let k = 0; k + 2 < groups.length; k++) {
    if (isDate(text, groups, k)) dates[k] = held[k + 1] = held[k + 2] = true;
    if (k + 3 < groups.length && isIpv4(text, groups, k)) held.fill(true, k, k + 4);
  }
  return { held, dates, time };
}

/**
 * The phone numbers in normalised `text`, in order and apart, each widened
 * over its own punctuation. A phone number is a stretch of whole digit
 * groups, joined only by separators, whose digits have a phone shape. Every
 * such stretch is found, overlapping ones together, so other digits next to a
 * number ("order 0123 090-1234-5678", "0901234567 0801234567") neither hide
 * it nor keep part of it; a group that is part of a longer digit string is
 * never split. A stretch that starts on a held group or on a time's minutes
 * counts only as heldStarts says. `lineIds` are the LINE userIds in `text`, in order.
 * The scan is linear.
 */
function phoneSpans(text: string, lineIds: readonly Range[] = []): Range[] {
  const spans: Range[] = [];
  let groups: DigitGroup[] = [];
  let line = 0;
  const insideLineId = (at: number): boolean => {
    while (line < lineIds.length && lineIds[line].end <= at) line++;
    return line < lineIds.length && lineIds[line].start < at;
  };

  const redactRun = () => {
    if (groups.length === 0) return;
    const { held, dates, time } = heldStarts(text, groups, insideLineId);
    let spanFirst = -1;
    let spanLast = -1;
    const flush = () => {
      if (spanFirst < 0) return;
      const floor = spans.at(-1)?.end ?? 0;
      spans.push({
        start: widenEdge(text, groups[spanFirst].start, -1, floor),
        end: widenEdge(text, groups[spanLast].end, 1, floor)
      });
      spanFirst = -1;
    };
    // Each stretch of groups whose digits form a phone number joins the span it overlaps.
    for (let first = 0; first < groups.length; first++) {
      let joined = "";
      for (let last = first; last < groups.length && joined.length <= PHONE_MAX_DIGITS; last++) {
        joined += groups[last].digits;
        if (!PHONE_DIGITS.test(joined)) continue;
        if (held[first] && (!isWholeRun(text, groups, first, last) || dates.slice(first, last - 1).includes(true))) continue;
        if (first === 0 && time && !isWholeRun(text, groups, first, last) && held.slice(1, last + 1).includes(true)) continue;
        // Nor are a time's minutes the 00 prefix of an international number ("+09:00 - 81.127.185.214:55727").
        if (first === 0 && time && /^0081\d{9,10}$/.test(joined)) continue;
        if (spanFirst >= 0 && first > spanLast) flush();
        if (spanFirst < 0) {
          spanFirst = first;
          spanLast = last;
        } else {
          spanLast = Math.max(spanLast, last);
        }
      }
    }
    flush();
    groups = [];
  };

  let group: DigitGroup | null = null;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index];
    if (isDigit(ch)) {
      if (group === null) {
        group = { start: index, end: index + 1, digits: ch };
        groups.push(group);
      } else {
        group.end = index + 1;
        if (group.digits.length <= PHONE_MAX_DIGITS) group.digits += ch;
      }
      continue;
    }
    group = null;
    if (!PHONE_SEPARATORS.test(ch)) redactRun();
  }
  redactRun();
  return spans;
}

/**
 * Where a phone number that starts in the digits just before `at` (the last
 * digit groups of a token) and goes on after `at` ends, or `at` when there is
 * none. The number may start inside a digit group: normalising glues a number
 * written in full-width digits to the digits in front of it
 * ("abc1０９０ １２３４ ５６７８" becomes "abc1090 1234 5678").
 */
export function phoneEndAfter(text: string, at: number): number {
  let before = "";
  for (let i = at - 1; i >= 0 && before.length <= PHONE_MAX_DIGITS; i--) {
    if (isDigit(text[i])) before = text[i] + before;
    else if (!PHONE_SEPARATORS.test(text[i])) break;
  }
  let end = at;
  let after = "";
  let i = at;
  while (before !== "" && after.length <= PHONE_MAX_DIGITS) {
    let j = i;
    while (j < text.length && PHONE_SEPARATORS.test(text[j])) j++;
    if (j === text.length || !isDigit(text[j])) break;
    i = j;
    while (i < text.length && isDigit(text[i])) i++;
    after += text.slice(j, i);
    for (let s = 0; s < before.length; s++) if (PHONE_DIGITS.test(before.slice(s) + after)) end = i;
  }
  return end;
}

// Email-like strings whose domain we treat as non-PII service identifiers
// (Google Calendar shared/import/resource calendars, iam service accounts).
// Calendar IDs commonly take the form `xxx@group.calendar.google.com` and
// should pass through redactors so operators can correlate sync events.
const EMAIL_EXEMPT_DOMAINS: ReadonlySet<string> = new Set([
  "group.calendar.google.com",
  "import.calendar.google.com",
  "resource.calendar.google.com",
  "calendar.google.com"
]);

/**
 * Replace customer-shaped email addresses with `label`, preserving
 * Google Calendar service-domain identifiers and iam service-account
 * addresses (non-PII).
 */
export function redactEmailsInString(value: string, label: string): string {
  const cut = scanLimit(value);
  const head = value.slice(0, cut);
  const spans: Span[] = [];
  for (const { start, end, exempt } of emailMatches(head, false)) {
    if (!exempt) spans.push({ start, end, label });
  }
  const redacted = replaceSpans(head, spans);
  return cut < value.length ? redacted + TRUNCATED_MARK : redacted;
}

const ADDRESS_CHAR = /[A-Za-z0-9._%+@-]/;

/**
 * Where to stop looking for addresses: REDACTOR_INPUT_MAX_LEN, moved back to
 * the start of an address-character run that crosses it and holds an "@" (an
 * address lies inside one run and needs one), so no address is cut in two,
 * and off the middle of a surrogate pair.
 */
function scanLimit(text: string): number {
  if (text.length <= REDACTOR_INPUT_MAX_LEN) return text.length;
  let cut = REDACTOR_INPUT_MAX_LEN;
  if (ADDRESS_CHAR.test(text[cut])) {
    let start = cut;
    while (start > 0 && ADDRESS_CHAR.test(text[start - 1])) start--;
    let end = cut;
    while (end < text.length && ADDRESS_CHAR.test(text[end])) end++;
    if (text.slice(start, end).includes("@")) cut = start;
  }
  const before = text.codePointAt(cut - 1) ?? 0;
  if (before >= 0x10000 || (before >= 0xd800 && before <= 0xdbff)) cut--;
  return cut;
}

// A service account's domain is its project ID, one label of 6 to 30 characters. An address that more
// domains or digits run into ("…@x.co.jp09012345678.iam.gserviceaccount.com") is no service account.
const SERVICE_ACCOUNT_DOMAIN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;

// Each label is visited once. Keep the last alphabetic suffix the original email grammar permits.
function emailDomainEnd(text: string, start: number): number {
  const label = /[A-Za-z0-9-]+/y;
  label.lastIndex = start;
  if (!label.exec(text)) return start;

  let end = start;
  while (text[label.lastIndex] === ".") {
    const labelStart = label.lastIndex + 1;
    label.lastIndex = labelStart;
    const match = label.exec(text);
    if (!match) break;
    const suffix = /^[A-Za-z]{2,}/.exec(match[0]);
    if (suffix) end = labelStart + suffix[0].length;
  }
  return end;
}

// Try each complete local part once. Retrying its suffixes would find the same @ and domain.
function* emailMatches(text: string, extendDomain: boolean) {
  const localParts = /[A-Za-z0-9._%+-]+/g;
  for (let local = localParts.exec(text); local; local = localParts.exec(text)) {
    if (text[localParts.lastIndex] !== "@") continue;
    const domainStart = localParts.lastIndex + 1;
    const matchedEnd = emailDomainEnd(text, domainStart);
    if (matchedEnd === domainStart) continue;

    const end = extendDomain ? addressEnd(text, matchedEnd) : matchedEnd;
    const name = text.slice(domainStart, matchedEnd).toLowerCase();
    const exempt = end === matchedEnd && (EMAIL_EXEMPT_DOMAINS.has(name) || SERVICE_ACCOUNT_DOMAIN.test(name));
    localParts.lastIndex = end;
    yield { start: local.index, end, domainStart, exempt };
  }
}

/**
 * Replace email addresses, phone numbers and LINE userIds together. The text
 * is NFKC- and dash-normalised first and
 * comes back that way: full-width digits, circled numbers and non-ASCII
 * dashes then match, and full-width addresses read as ASCII. All are found on
 * the same text and the ones that overlap join: a number in an address's
 * local part takes the whole address, an address cannot leave the first digit
 * groups of a number that ends at its "@" ("tel 090 1234 5678@x.jp"), and a
 * LINE userId cannot leave the rest of a number whose first digits it ends in
 * ("U…a090" "12345678"). Addresses are looked for up to scanLimit; everything
 * after it is dropped behind TRUNCATED_MARK, and a phone number or LINE userId
 * that crosses it is replaced up to it.
 */
export function redactEmailsAndPhones(value: string, emailLabel: string, phoneLabel: string, lineLabel: string): string {
  const text = normalizeForPii(value);
  const cut = scanLimit(text);
  // One that crosses `cut` is replaced up to it; one after it goes with the rest.
  const spans = emailAndPhoneSpans(text, cut, emailLabel, phoneLabel, lineLabel).filter((span) => span.start < cut);
  // A number joined to an address is part of the address.
  const redacted = replaceSpans(text.slice(0, cut), spans, emailLabel);
  return cut < text.length ? redacted + TRUNCATED_MARK : redacted;
}

// A UUID, such as a Google Calendar channel id, is an identifier, never a phone number, though its digit
// groups can have a phone shape; so are the domain of an exempt service address, which holds a project id,
// and the origin of a push endpoint. A number that runs on past one is still redacted, its digits included.
const UUID_PATTERN = /(?<![0-9a-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-z])/gi;

/**
 * The addresses before `cut` and the phone numbers in normalised `text` up to
 * `cut`, the one that crosses it included, but none inside a UUID, the
 * domain of an exempt address or the origin of a push endpoint; and the LINE
 * userIds that start before `cut`.
 *
 * A LINE userId's last characters can be digits, so phone numbers are read
 * twice: on `text`, where a number can start in the ID's digits but only as a
 * whole run (heldStarts), and with the IDs blanked out, where a number right
 * after an ID starts afresh.
 */
function emailAndPhoneSpans(text: string, cut: number, emailLabel: string, phoneLabel: string, lineLabel: string): Span[] {
  const spans: Span[] = [];
  const ids: Array<{ start: number; end: number }> = [];
  const head = text.slice(0, cut);
  for (const { start, end, domainStart, exempt } of emailMatches(head, true)) {
    if (exempt) ids.push({ start: domainStart, end });
    else spans.push({ start, end, label: emailLabel });
  }
  const scanned = text.slice(0, phoneScanEnd(text, cut));
  for (const match of scanned.matchAll(UUID_PATTERN)) ids.push({ start: match.index, end: match.index + match[0].length });
  ids.push(...pushOrigins(scanned));
  // An ID that starts before `cut` ends within LINE_USER_ID_LENGTH - 1 characters after it.
  const lineIds = Array.from(text.slice(0, cut + LINE_USER_ID_LENGTH - 1).matchAll(new RegExp(LINE_USER_ID_PATTERN)), (match) => ({
    start: match.index,
    end: match.index + match[0].length
  }));
  const phones = phoneSpans(scanned, lineIds);
  if (lineIds.length > 0) phones.push(...phoneSpans(blankRanges(scanned, lineIds)));
  for (const span of phones) {
    // Its digits decide, not the punctuation it was widened over (a ")" or "." after an id).
    let first = span.start;
    while (!isDigit(scanned[first])) first++;
    let last = span.end;
    while (!isDigit(scanned[last - 1])) last--;
    if (!ids.some((id) => id.start <= first && last <= id.end)) spans.push({ ...span, label: phoneLabel });
  }
  for (const id of lineIds) spans.push({ ...id, label: lineLabel });
  return spans;
}

/** `text` with the characters of `ranges` (in order, apart) replaced by "_", which no number takes as its own. */
function blankRanges(text: string, ranges: readonly Range[]): string {
  let out = "";
  let copied = 0;
  for (const range of ranges) {
    if (range.start >= text.length) break;
    const end = Math.min(range.end, text.length);
    out += text.slice(copied, range.start) + "_".repeat(end - range.start);
    copied = end;
  }
  return out + text.slice(copied);
}

/**
 * Where an address matched up to `end` ends, once it takes what its label would otherwise
 * leave behind without the shape the later passes look for: more domains glued to it
 * ("09012345678@b.com@zq.org"), then a push endpoint whose scheme its last label ran into
 * ("…@x.comhttps://fcm…"). An address that takes either is no service identifier.
 */
function addressEnd(text: string, end: number): number {
  let at = end;
  while (text[at] === "@") {
    const next = emailDomainEnd(text, at + 1);
    if (next === at + 1) break;
    at = next;
  }
  if (text.slice(at - "https".length, at).toLowerCase() === "https") {
    const endpoint = new RegExp(PUSH_ENDPOINT_PATTERN.source, "iy");
    endpoint.lastIndex = at - "https".length;
    if (endpoint.exec(text) !== null) at = endpoint.lastIndex;
  }
  return at;
}

/**
 * Where to stop looking for phone numbers: `cut`, moved on over the rest of a
 * number that crosses it, which has at most PHONE_MAX_DIGITS digits. A group
 * cut short there already has more digits than a number can. The text after
 * it is dropped, so its digit groups need not be read.
 */
function phoneScanEnd(text: string, cut: number): number {
  let end = cut;
  for (let digits = 0; end < text.length && digits <= PHONE_MAX_DIGITS; end++) {
    if (isDigit(text[end])) digits++;
    else if (!PHONE_SEPARATORS.test(text[end])) break;
  }
  return end;
}

/**
 * The addresses, phone numbers, LINE userIds and Web Push endpoints in
 * normalised `text` that the later passes redact, in order, with the ones
 * that overlap joined. Another redaction that ends inside one of them takes
 * the rest of it, so it cannot leave a remainder those passes miss.
 */
export function joinedPiiSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = emailAndPhoneSpans(text, scanLimit(text), "", "", "");
  for (const pattern of [LINE_USER_ID_PATTERN, PUSH_ENDPOINT_PATTERN]) {
    for (const match of text.matchAll(pattern)) spans.push({ start: match.index, end: match.index + match[0].length });
  }
  const joined: Array<{ start: number; end: number }> = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = joined.at(-1);
    if (last !== undefined && span.start < last.end) last.end = Math.max(last.end, span.end);
    else joined.push({ start: span.start, end: span.end });
  }
  return joined;
}

/**
 * Web Push service hosts. Shared by two callers that must agree:
 * src/notifications/admin-push.ts (the allow-list of hosts this Worker will
 * POST a push to) and the Sentry redaction below.
 */
export const PUSH_SERVICE_HOSTS: readonly string[] = [
  "web.push.apple.com", // Safari / iOS
  "fcm.googleapis.com", // Chrome
  "updates.push.services.mozilla.com" // Firefox
];

/** Edge/Windows shards the host per region (wns2-*.notify.windows.com). */
export const PUSH_SERVICE_HOST_SUFFIX = ".notify.windows.com";

export const isPushServiceHost = (hostname: string): boolean =>
  PUSH_SERVICE_HOSTS.includes(hostname) || hostname.endsWith(PUSH_SERVICE_HOST_SUFFIX);

/** Apple's hosts for the operators' app, by build. Not in the list above, which also says what a browser may register. */
export const APP_PUSH_HOSTS = { production: "api.push.apple.com", sandbox: "api.sandbox.push.apple.com" } as const;

/** Every host whose URLs carry a device's address. For redaction only. */
export const isAnyPushHost = (hostname: string): boolean =>
  isPushServiceHost(hostname) || Object.values<string>(APP_PUSH_HOSTS).includes(hostname);

/**
 * A push endpoint is a CAPABILITY URL: its path carries a per-device token, and
 * anyone holding the whole URL can deliver a notification to that device. The
 * Sentry SDK attaches the full URL of every outbound fetch to its spans and
 * breadcrumbs, so without this the token would ship on the first push failure.
 * The origin is kept — knowing a request went to Apple's push service is what
 * makes the trace useful, and it is not the secret part.
 */
// A push endpoint's origin. Built from the host lists above, not a second
// hand-written copy of it: a push service added to the allow-list but missed
// in the regex would ship that provider's capability URLs to Sentry. Its host
// is an identifier, so a phone-shaped number in it is not redacted, which
// would leave the endpoint unrecognised.
const PUSH_ORIGIN_PATTERN = new RegExp(
  `https://[a-z0-9.-]*(?:${[...PUSH_SERVICE_HOSTS, ...Object.values(APP_PUSH_HOSTS), PUSH_SERVICE_HOST_SUFFIX.slice(1)]
    .map((host) => host.replaceAll(".", String.raw`\.`))
    .join("|")})`,
  "gi"
);

const PUSH_ENDPOINT_PATTERN = new RegExp(
  // The optional port matters: normalizePushEndpoint accepts one, so a regex
  // that only knows `host/path` would let that spelling through unredacted.
  // A label right after the host stands for a path that starts with a
  // phone-shaped number or an address: the pass that runs first took the
  // slash too, and a port whose digits run on into the path's took the port
  // as well.
  String.raw`(${PUSH_ORIGIN_PATTERN.source}(?::\d+|:(?=\[REDACTED))?)(?:/|(?=\[REDACTED))[^\s"'\\]+`,
  "gi"
);

export function redactPushEndpoints(value: string): string {
  PUSH_ENDPOINT_PATTERN.lastIndex = 0;
  return value.replace(PUSH_ENDPOINT_PATTERN, "$1/[REDACTED_PUSH_ENDPOINT]");
}

/**
 * The push origins in `text` whose whole host is on a list above. The whole
 * host decides, not the part the pattern read: "fcm.googleapis.com_x.example"
 * and "api.fcm.googleapis.com" are other hosts.
 */
function pushOrigins(text: string): Array<{ start: number; end: number }> {
  const origins: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(PUSH_ORIGIN_PATTERN)) {
    const host = /[^/:?#\s"'\\]*/y;
    host.lastIndex = match.index + "https://".length;
    host.exec(text);
    const end = match.index + match[0].length;
    if (host.lastIndex === end && isAnyPushHost(text.slice(match.index + "https://".length, end).toLowerCase())) {
      origins.push({ start: match.index, end });
    }
  }
  return origins;
}

/** The push endpoints whose origins start in text[start, end), each read once: one inside another is its path. */
function pushEndpointEnds(text: string, start: number, end: number): number[] {
  const ends: number[] = [];
  for (const origin of pushOrigins(text.slice(start, end))) {
    if (start + origin.start < (ends.at(-1) ?? 0)) continue;
    const endpoint = new RegExp(PUSH_ENDPOINT_PATTERN.source, "iy");
    endpoint.lastIndex = start + origin.start;
    if (endpoint.exec(text) !== null) ends.push(endpoint.lastIndex);
  }
  return ends;
}

/**
 * Where the push endpoints that start in text[start, end) end, or `end` when
 * none goes on past it: an endpoint's path can hold an ampersand, which
 * another pass would take for the end of a value.
 */
export function pushEndpointEnd(text: string, start: number, end: number): number {
  // The character at `end` is read too: an endpoint's path can start with the ampersand there.
  const normalised = normalizeForPii(text.slice(start, end + 1));
  // An endpoint's scheme stays "https:" once normalised, so text without one holds none.
  if (!/https:/i.test(normalised)) return end;
  const ends = pushEndpointEnds(text, start, end);
  // One that only normalising shows (a full-width letter, "／" or "：") has no raw end to trust.
  if (pushEndpointEnds(normalised, 0, normalised.length).length > ends.length) return text.length;
  return ends.reduce((last, endpointEnd) => Math.max(last, endpointEnd), end);
}

/**
 * Detect whether a value is a Google Calendar / IAM / Gmail-shaped service
 * identifier safe to passthrough redactors. Calendar IDs are well-formed
 * `<local-part>@<domain>` strings without whitespace or Bearer/PEM noise,
 * so anything failing this shape check must fall back to full PII redaction.
 *
 * Used to gate SERVICE_IDENTIFIER_KEY_PATTERN bypasses in src/logging.ts
 * sanitizeValue and src/sentry-pii-filter.ts deepScrub.
 */
const CALENDAR_ID_SHAPE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export function isCalendarIdShape(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  return CALENDAR_ID_SHAPE.test(value);
}

// Calendar-summary PII sanitization (Phase E consolidation from calendar-sync.ts)

/** Simple `@` presence check — any `@` in a normalised name is email-like PII. */
export const EMAIL_LIKE_PATTERN = /@/;

/**
 * Control characters to strip from display names before any PII check.
 *
 * Covers:
 * - C0 controls (U+0000..U+001F) + DEL (U+007F)
 * - Line / paragraph separators (U+2028..U+2029)
 * - Arabic Letter Mark (U+061C) — Bidi_Control
 * - LRM / RLM (U+200E..U+200F) — directional marks (already in the
 *   phone separator set, listed here too so any callsite that uses
 *   CONTROL_CHARS_PATTERN alone gets full Bidi_Control coverage)
 * - Bidi format controls U+202A..U+202E (LRE / RLE / PDF / LRO / RLO)
 * - Bidi isolates U+2066..U+2069 (LRI / RLI / FSI / PDI)
 * - BOM / zero-width no-break space (U+FEFF)
 *
 * Bidi controls must be stripped here (not only via the phone separator
 * pattern) because they can be injected anywhere in a display name to
 * split visible digits or dates apart and bypass PHONE_LIKE_DIGIT_RUN or
 * DATE_ANY_PATTERN.
 */
export const CONTROL_CHARS_PATTERN =
  /[\x00-\x1F\x7F\u061C\u200E-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** 8+ contiguous digits after separator removal — phone-like PII. */
export const PHONE_LIKE_DIGIT_RUN = /\d{8,}/;

/**
 * Phone-separator characters removed before digit-run detection in calendar
 * summary sanitization. Whitespace, parens, `.` `/` `-` `+`, and zero-width
 * chars (U+200B..U+200F, U+2060).
 *
 * Note: This intentionally does NOT include backslash (`\`), matching the
 * original calendar-sync.ts semantics. The pii-normalize.ts `PHONE_SEPARATORS`
 * constant (used by phoneSpans) additionally strips `\` because
 * Cloudflare Logs and Sentry payloads may contain escaped paths. Calendar
 * summary input (customer display_name) never contains literal backslashes
 * in phone separators, so the two pattern sets are functionally equivalent
 * for their respective callers.
 */
export const CALENDAR_PHONE_SEPARATOR_PATTERN = /[\s()./\-+​-‏⁠]/g;

/**
 * Date-like patterns: `YYYY-MM-DD` / `YYYY/MM/DD` / `YYYY.MM.DD` and
 * Japanese `YYYY年M月D日`.
 */
export const DATE_ANY_PATTERN = /\d{4}([/.-]|年)\d{1,2}([/.-]|月)\d{1,2}日?/;

/**
 * Sanitize a customer display_name for Google Calendar event summary.
 *
 * Phone-like / date-like / email-like / control-char content is stripped to
 * prevent PII leakage into the Calendar summary (SPEC.md invariant L872).
 * When PII is detected the generic fallback "ご予約" is returned.
 * The DB-side value is never modified.
 *
 * @param raw `customers.display_name` — may be null.
 */
export const sanitizeCustomerNameForCalendarSummary = (raw: string | null): string => {
  if (!raw) return "氏名未登録";
  // 表示用は元の文字を保つ (全角名前は全角のまま)、PII 判定だけ ASCII に寄せる。
  const display = raw.replace(CONTROL_CHARS_PATTERN, "").trim();
  if (!display) return "氏名未登録";
  const probe = normalizeForPii(display);
  // 1) email-like → 確定的に PII
  if (EMAIL_LIKE_PATTERN.test(probe)) return "ご予約";
  // 2) date-like (ASCII / 全角 / 年月日) → 生年月日扱い
  if (DATE_ANY_PATTERN.test(probe)) return "ご予約";
  // 3) phone-like: separator (空白 / 括弧 / `.` `/` `-` `+` / ゼロ幅) を除去後、
  //    8 桁以上の連続数字があれば phone 扱い。括弧区切り (`090(1234)5678`) や
  //    スラッシュ区切り (`075/123/4567`) を捕捉する。
  const stripped = probe.replace(CALENDAR_PHONE_SEPARATOR_PATTERN, "");
  if (PHONE_LIKE_DIGIT_RUN.test(stripped)) return "ご予約";
  return display;
};
