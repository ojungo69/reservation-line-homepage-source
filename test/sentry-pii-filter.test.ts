/**
 * D1: PII filter unit tests — exercises every redaction pattern in
 * src/sentry-pii-filter.ts to ensure no raw PII leaks to Sentry.
 */
import { describe, expect, it } from "vitest";
import { requestDataIntegration, winterCGRequestToRequestData } from "@sentry/core";

import {
  scrubSentryEvent,
  scrubSentryBreadcrumb,
  _deepScrubForTest as deepScrub,
  _redactStringExtendedForTest as redactStringExtended
} from "../src/sentry-pii-filter";
import type { ErrorEvent, Breadcrumb } from "@sentry/cloudflare";

describe("LINE authentication material", () => {
  it.each(["X-LINE-Signature", "X-Goog-Channel-Token", "CF-Access-Client-Secret"])("scrubs the %s authentication header", (header) => {
    const result = scrubSentryEvent({ type: undefined, request: { headers: { [header]: "syntheticWebhookSecret" } } });
    expect(result?.request?.headers?.[header]).toBe("[REDACTED]");
  });
  it("scrubs aliases in request headers, body, contexts and breadcrumbs while retaining diagnostics", () => {
    const secret = "opaque+/token==";
    const result = scrubSentryEvent({
      type: undefined,
      request: {
        headers: { "X-LINE-IdToken": secret, "x_line_access_token": secret, "X-LINE-Nonce": secret, "content-type": "application/json" },
        data: { idToken: secret, lineAccessToken: secret, turnstileToken: secret }
      },
      extra: { nonce: secret, hasIdToken: true },
      contexts: { auth: { id_token: secret, safe: "failure" } }
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result?.request?.headers?.["content-type"]).toBe("application/json");
    expect(result?.extra?.hasIdToken).toBe(true);
    expect(scrubSentryBreadcrumb({ data: { lineAccessToken: secret, status: 401 } })?.data)
      .toEqual({ lineAccessToken: "[REDACTED]", status: 401 });
  });

  it("removes actual SDK-captured LINE headers before the error event is sent", () => {
    const token = "syntheticOpaque+/token==";
    const event: ErrorEvent = {
      type: undefined,
      sdkProcessingMetadata: {
        normalizedRequest: winterCGRequestToRequestData(new Request("https://example.test/api/public/my-reservations", {
          headers: { "X-LINE-IdToken": token, "X-LINE-AccessToken": token, "cf-ray": "safe-ray" }
        }))
      }
    };
    requestDataIntegration({ include: { data: false, cookies: false } }).processEvent!(event, {}, {
      getDataCollectionOptions: () => ({ cookies: false, httpHeaders: { request: true }, userInfo: false, urlQueryParams: true })
    } as never);
    expect(event.request?.headers?.["x-line-accesstoken"]).toBe(token);
    const result = scrubSentryEvent(event);
    expect(JSON.stringify(result?.request)).not.toContain("syntheticOpaque");
    expect(result?.request?.headers?.["cf-ray"]).toBe("safe-ray");
  });

  it.each([
    'id%54oken=opaque%2B%2Ftoken%3D%3D&idToken=opaqueAgain&safe=booking',
    { id_token: "opaque+/token==", safe: "booking" },
    [["lineAccessToken", "opaque+/token=="], ["safe", "booking"]]
  ])("scrubs separate query representations and preserves safe parameters", (query) => {
    const result = scrubSentryEvent({ request: { query_string: query } } as ErrorEvent);
    const text = JSON.stringify(result);
    expect(text).not.toContain("opaque");
    expect(text).toContain("booking");
  });

  it("scrubs credential aliases in diagnostic JSON, URLs and opaque Bearer values", () => {
    const secret = "opaque+/token==";
    const result = scrubSentryBreadcrumb({
      message: `Bearer ${secret}`,
      data: {
        body: JSON.stringify({ idToken: secret, lineAccessToken: secret, nonce: secret, safe: "booking" }),
        url: `https://example.test/?id_token=${secret}&safe=booking`
      }
    });
    expect(JSON.stringify(result)).not.toContain("opaque");
    expect(JSON.stringify(result)).toContain("booking");
  });

  it("scrubs encoded authentication keys in diagnostic strings", () => {
    const result = scrubSentryBreadcrumb({ message: '{"\\u0069dToken":"opaqueEncodedSecret"} https://example.test/?id%54oken=opaqueEncodedSecret&safe=booking' });
    expect(result?.message).not.toContain("opaqueEncodedSecret");
    expect(result?.message).toContain("booking");
  });

  it("scrubs composite and malformed diagnostic credentials at error and breadcrumb boundaries", () => {
    const message = 'failure [{"\\U0069dToken":{"value":"opaqueSecret"}}] https://example.test/?access%ZZ_token=opaque?Secret&safe=booking';
    const results = [scrubSentryEvent({ type: undefined, message }), scrubSentryBreadcrumb({ message })];
    for (const result of results) {
      expect(result?.message).not.toContain("opaque");
      expect(result?.message).not.toContain("Secret");
      expect(result?.message).toContain("booking");
    }
  });

  it("drops an ambiguous secret suffix at both error and breadcrumb boundaries", () => {
    const message = 'safe=booking {"idToken":"opaqueSecret" \nsyntheticSecretTail}';
    for (const result of [scrubSentryEvent({ type: undefined, message }), scrubSentryBreadcrumb({ message })]) {
      expect(result?.message).toBe('safe=booking {"[REDACTED]":"[REDACTED]"');
    }
  });
});

// ── LINE userId ──────────────────────────────────────────────────────

describe("LINE userId redaction", () => {
  it("redacts a standard LINE userId (uppercase U + 32 lowercase hex)", () => {
    const input = "user Ua1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4 did something";
    expect(redactStringExtended(input)).toBe(
      "user [REDACTED_LINE_USER_ID] did something"
    );
  });

  it("redacts LINE userId with mixed-case hex digits", () => {
    const input = "Ua1B2c3D4e5F6a1B2c3D4e5F6a1B2c3D4";
    expect(redactStringExtended(input)).toBe("[REDACTED_LINE_USER_ID]");
  });

  it("does not redact strings that look like userId but wrong length", () => {
    const input = "Ua1b2c3d4"; // too short
    expect(redactStringExtended(input)).toBe("Ua1b2c3d4");
  });
});

// ── Phone numbers ────────────────────────────────────────────────────

describe("phone number redaction", () => {
  it("redacts Kyoto landline 075-123-4567", () => {
    const result = redactStringExtended("call 075-123-4567 now");
    expect(result).not.toContain("075");
    expect(result).toContain("[REDACTED_PHONE]");
  });

  it.each([
    {
      caseName: "Kyoto landline without dashes 0751234567",
      input: "phone: 0751234567",
      notContain: ["0751234567"]
    },
    {
      caseName: "Kyoto landline with space separator 075 123 4567",
      input: "tel 075 123 4567 end",
      notContain: ["0751234567"]
    },
    {
      caseName: "Tokyo landline 03-1234-5678",
      input: "office 03-1234-5678",
      notContain: ["03"]
    },
    {
      caseName: "mobile 090-1234-5678",
      input: "mobile: 090-1234-5678",
      notContain: ["090"]
    }
  ])("redacts $caseName", ({ input, notContain }) => {
    const result = redactStringExtended(input);
    expect(result).toContain("[REDACTED_PHONE]");
    for (const value of notContain) {
      expect(result).not.toContain(value);
    }
  });

  it("redacts full-width digit phone (NFKC normalization)", () => {
    // ０９０１２３４５６７８ (full-width digits)
    const fullWidth = "０９０１２３４５６７８";
    const result = redactStringExtended(`phone: ${fullWidth}`);
    expect(result).toContain("[REDACTED_PHONE]");
  });

  it("redacts phone with non-ASCII dashes (em-dash)", () => {
    // 075—123—4567 with em-dash U+2014
    const input = "phone: 075—123—4567";
    const result = redactStringExtended(input);
    expect(result).toContain("[REDACTED_PHONE]");
  });

  it("redacts phone with katakana prolonged sound mark as dash", () => {
    // 075ー123ー4567 with U+30FC
    const input = "075ー123ー4567";
    const result = redactStringExtended(input);
    expect(result).toContain("[REDACTED_PHONE]");
  });

  it("does not false-positive on 8-digit non-phone numbers", () => {
    // 8-digit number not starting with 0 should not be redacted as phone
    const input = "order 12345678 confirmed";
    expect(redactStringExtended(input)).toBe("order 12345678 confirmed");
  });

  it("redacts phone numbers that stand next to other digits", () => {
    const result = scrubSentryEvent({
      message: "dup 0901234567 0801234567",
      exception: { values: [{ value: "order 1234 090-1234-5678" }] }
    } as ErrorEvent);
    expect(result?.message).toBe("dup [REDACTED_PHONE] [REDACTED_PHONE]");
    expect(result?.exception?.values?.[0]?.value).toBe("order 1234 [REDACTED_PHONE]");
  });

  it("leaves no digit of a phone number after a zero-led group", () => {
    expect(redactStringExtended("order 0123 090-1234-5678")).toBe("order [REDACTED_PHONE]");
  });

  it.each([
    ["a full-width email address", "mail ｔａｒｏ＠ｅｘａｍｐｌｅ．ｊｐ", "mail [REDACTED_EMAIL]"],
    ["a LINE userId followed by a date", "user Ua1b2c3d4e5f6a7b8c9d0e1f2a3b4cd01 2026-12-04 09:30 booked", "user [REDACTED_LINE_USER_ID] 2026-12-04 09:30 booked"]
  ])("redacts %s", (_name, input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  // JSON values are bounded on the raw text, and addresses and phone numbers are joined where they
  // overlap, under the email label (see logging.test.ts).
  it.each([
    ["a full-width quote in a sensitive JSON value", '{"customer_name":"田中＂,太郎","store_id":"s1"}', '{"[REDACTED]":"[REDACTED]","store_id":"s1"}'],
    ["email addresses whose local part holds a phone number", "user.0901234567@example.com and a090-1234-5678@x.jp", "[REDACTED_EMAIL] and [REDACTED_EMAIL]"],
    ["a phone number that ends at an address's @", "tel 090 1234 5678@x.jp", "tel [REDACTED_EMAIL]"]
  ])("redacts %s", (_name, input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  // The raw-text passes run first here too (see logging.test.ts), and so does the key pattern, before a
  // phone shape can take the dashes of a key's END line.
  it.each([
    ["a full-width quote in a sensitive query value", "https://x.test/cb?access_token=abc＂secret", "https://x.test/cb?access_token=[REDACTED]"],
    ["a JSON value opened by a full-width quote", '{"access_token":＂abc,SECRET＂}', '{"[REDACTED]":"[REDACTED]"'],
    ["a key whose body ends in a phone shape", "-----BEGIN PRIVATE KEY-----\nMIIE09012345678-----END PRIVATE KEY-----", "[REDACTED]"],
    ["a bearer token with full-width characters", "Authorization: Bearer abcｄ＋def end", "Authorization: [REDACTED] end"],
    ["a full-width bearer token in a sensitive query value", "https://x.test/cb?authorization=Ｂearer abcdef&a=1", "https://x.test/cb?authorization=[REDACTED]&a=1"],
    ["a phone number that starts in a bearer token", "Authorization: Bearer 090 1234 5678 end", "Authorization: [REDACTED] end"],
    ["a phone number with brackets and invisible separators that goes on from a bearer token", "bearer abc+81- (90)\u200b1234-5678 end", "[REDACTED] end"],
    ["two phone numbers that start in bearer tokens", "Bearer 090 1234 5678 and bearer 080 1234 5678", "[REDACTED] and [REDACTED]"],
    ["an address that a phone number from a bearer token runs into", "Bearer 090 1234 5678@example.com end", "[REDACTED] end"],
    ["a phone number in full-width digits glued to a bearer token", "Bearer abc1０９０- １２３４ ５６７８ end", "[REDACTED] end"],
    ["a second bearer token that an address runs into", "Bearer taro@example.comBearer SECRET end", "[REDACTED] end"],
    ["two addresses that start in bearer tokens", "Bearer a@example.com and bearer b@example.org", "[REDACTED] and [REDACTED]"],
    ["a second bearer token after a full-width slash", "Bearer abc／Bearer SECRET end", "[REDACTED] end"],
    ["a key in a sensitive query value with a quote after its header", "a?private_key=-----BEGIN RSA PRIVATE KEY-----\"MIIBODY\n-----END RSA PRIVATE KEY-----&b=1", "a?private_key=[REDACTED]&b=1"],
    ["text after a key in a sensitive query value", "a?private_key=-----BEGIN RSA PRIVATE KEY-----\nMIIBODY\n-----END RSA PRIVATE KEY-----SECRET&b=1", "a?private_key=[REDACTED]&b=1"],
    ["a key with a full-width header and a quote in a sensitive query value", "a?access_token=－－－－－ＢＥＧＩＮ ＰＲＩＶＡＴＥ ＫＥＹ－－－－－\"MIIBODY\n－－－－－ＥＮＤ ＰＲＩＶＡＴＥ ＫＥＹ－－－－－&b=1", "a?access_token=[REDACTED]"],
    ["a full-width key in valid JSON", '{"ａｃｃｅｓｓ_token":"abc","status":500}', '{"[REDACTED]":"[REDACTED]","status":500}'],
    ["a UUID with phone-shaped digit groups", "channel a1b2c3d4-0901-2345-6789-0123456789ab", "channel a1b2c3d4-0901-2345-6789-0123456789ab"],
    ["text after a key with a quote inside it in a sensitive query value", "a?access_token=abc-----BEGIN RSA PRIVATE KEY-----\"BODY\n-----END RSA PRIVATE KEY-----TAIL&b=1", "a?access_token=[REDACTED]&b=1"],
    ["an exempt service address with phone-shaped digits", "calendar svc@prj-12-0901234567.iam.gserviceaccount.com end", "calendar svc@prj-12-0901234567.iam.gserviceaccount.com end"],
    ["a phone number in the local part of an exempt address", "090-1234-5678@group.calendar.google.com", "[REDACTED_PHONE]@group.calendar.google.com"],
    ["a full-width bracket inside a sensitive JSON array", '{"address":["a",［"b"],"SECRET"],"x":1}', '{"[REDACTED]":"[REDACTED]","x":1}'],
    ["a full-width quote outside a string in a sensitive JSON array", '{"address":["a",＂b],"SECRET"],"x":1}', '{"[REDACTED]":"[REDACTED]"'],
    ["a push endpoint with an ampersand in a sensitive query value", "a?access_token=abc https://fcm.googleapis.com/fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
    ["a sensitive key in JSON stringified twice", '{"payload":"{\\"access_token\\":\\"abc\\",\\"x\\":1}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\",\\"x\\":1}","status":500}'],
    ["an escaped backslash at the end of a value in JSON stringified twice", '{"payload":"{\\"access_token\\":\\"a\\\\\\\\\\",\\"x\\":1}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\",\\"x\\":1}","status":500}'],
    ["a key in compatibility characters", '{"ⓐccess_token":"abc","status":500}', '{"[REDACTED]":"[REDACTED]","status":500}'],
    ["a host that only holds a push host's name", "https://090-1234-5678.notify.windows.com.example.org/x", "https:[REDACTED_PHONE]notify.windows.com.example.org/x"],
    ["a phone number in a host that ends in a push host's name", "https://0901234567fcm.googleapis.com/x", "https:[REDACTED_PHONE]fcm.googleapis.com/x"],
    ["a push endpoint with a full-width host and an ampersand in a sensitive query value", "a?access_token=abc https://ｆcm.googleapis.com/fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
    ["a phone number in a host that only starts like a push host", "https://0901234567.notify.windows.com_x.example/w", "https:[REDACTED_PHONE]notify.windows.com_x.example/w"],
    ["a push endpoint with a full-width slash and an ampersand in a sensitive query value", "a?access_token=abc https://fcm.googleapis.com／fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
    ["a host that only ends in a push host's name in a sensitive query value", "a?access_token=abc https://api.fcm.googleapis.com/health&status=500", "a?access_token=[REDACTED]&status=500"],
    ["a push endpoint with a full-width port and an ampersand in a sensitive query value", "a?access_token=abc https://fcm.googleapis.com:４４３/fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
    ["a malformed sensitive object in JSON stringified twice", '{"payload":"{\\"address\\":{\\"a\\":"SECRET\\"},\\"x\\":1}"}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\"'],
    ["a sensitive object with strings in JSON stringified twice", '{"payload":"{\\"address\\":{\\"a\\":\\"b\\",\\"c\\":[\\"d\\",\\"e,f\\"]},\\"x\\":1}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\",\\"x\\":1}","status":500}'],
    ["a phone-shaped number in a push endpoint's host", "https://db5-0901234567-123.notify.windows.com/w/?token=SECRET", "https://db5-0901234567-123.notify.windows.com/[REDACTED_PUSH_ENDPOINT]"],
    ["a Web Push endpoint whose port and path run into an address", "https://web.push.apple.com:8190/1234567@x.jp/TOKENSECRET", "https://web.push.apple.com:/[REDACTED_PUSH_ENDPOINT]"],
    ["a UUID with phone-shaped digits before a bracket and a full stop", "id (a1b2c3d4-e5f6-a7b8-c9d0-ab0123456789).", "id (a1b2c3d4-e5f6-a7b8-c9d0-ab0123456789)."],
    ["a Web Push endpoint whose port runs on into the path's digits", "https://web.push.apple.com:8190/1234567TOKENSECRET", "https://web.push.apple.com:/[REDACTED_PUSH_ENDPOINT]"],
    ["a number that runs on from a UUID's last digits", "id a1b2c3d4-e5f6-a7b8-c9d0-abcdef012345 6789 end", "id a1b2c3d4-e5f6-a7b8-c9d0-abcdef[REDACTED_PHONE] end"],
    ["a label in the input before plain text in a value that shows only once normalised", "https://x.test/cb?access_token＝[REDACTED] SECRET&a=1", "https://x.test/cb?access_token=[REDACTED]"],
    ["the character that marks a raw label, in the input", "a?access_token＝\uE000 SECRET&b=1", "a?access_token=[REDACTED]"],
    ["a phone number next to a UUID", "id a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6 tel 090-1234-5678", "id a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6 tel [REDACTED_PHONE]"],
    ["a Web Push path that starts with a phone number and an address", "https://web.push.apple.com/090-1234-5678@x.jp/TOKENSECRET", "https://web.push.apple.com/[REDACTED_PUSH_ENDPOINT]"],
    ["the address of a device of the operators' app that holds a phone-shaped number", "https://api.sandbox.push.apple.com/3/device/ab09012345678cd", "https://api.sandbox.push.apple.com/[REDACTED_PUSH_ENDPOINT]"],
    ["a Web Push endpoint that starts in a bearer token", "Bearer abchttps://fcm.googleapis.com/fcm/send/SECRET end", "[REDACTED] end"],
    ["a LINE userId that an address from a bearer token runs into", "Bearer taro@example.comUabcdef12abcdef34abcdef56abcdef78 end", "[REDACTED] end"],
    ["an address that starts in a bearer token", "Bearer taro@example.com end", "[REDACTED] end"],
    ["numbers after a bearer token that are not part of a phone number", "Authorization: Bearer abc2 403 Forbidden", "Authorization: [REDACTED] 403 Forbidden"],
    ["a full-width key with a full-width quote in its value", '{"ａｃｃｅｓｓｔｏｋｅｎ":"prefix＂,secret"}', '{"[REDACTED]":"[REDACTED]"}'],
    ["a phone number with spaces after a Bearer token that ends in digits", "Bearer abc012 090 1234 5678 end", "[REDACTED] end"],
    ["a complete key and a key with a full-width header and a quote in a sensitive query value", "a?access_token=-----BEGIN RSA PRIVATE KEY-----\nA\n-----END RSA PRIVATE KEY----- －－－－－ＢＥＧＩＮ ＰＲＩＶＡＴＥ ＫＥＹ－－－－－\"BODYSECRET&b=1", "a?access_token=[REDACTED]"],
    ["an empty sensitive query value at the end of a JSON string", '{"url":"https://x.test/?access_token=","status":500}', '{"url":"https://x.test/?access_token=[REDACTED]","status":500}'],
    ["a quote and a comma that open a sensitive query value", 'a?access_token=",SECRET"', "a?access_token=[REDACTED]"],
    ["a backslash before an ampersand at the end of a sensitive query value", "a?access_token=abc\\&b=1", "a?access_token=[REDACTED]&b=1"],
    ["a sensitive query value in JSON stringified twice", '{"payload":"{\\"url\\":\\"https://x.test/?access_token=abc\\",\\"x\\":1}","status":500}', '{"payload":"{\\"url\\":\\"https://x.test/?access_token=[REDACTED]\\",\\"x\\":1}","status":500}'],
    ["an empty sensitive query value in JSON stringified twice", '{"payload":"{\\"url\\":\\"https://x.test/?access_token=\\",\\"x\\":1}","status":500}', '{"payload":"{\\"url\\":\\"https://x.test/?access_token=[REDACTED]\\",\\"x\\":1}","status":500}'],
    ["pretty-printed JSON stringified twice", '{"payload":"{\\n  \\"x\\": 1,\\n  \\"address\\": \\"secret\\"\\n}","status":500}', '{"payload":"{\\n  \\"x\\": 1,\\n  \\"[REDACTED]\\":\\"[REDACTED]\\"\\n}","status":500}'],
    ["an empty sensitive query value before the end of a JSON object", '{"url":"https://x.test/?access_token="}', '{"url":"https://x.test/?access_token=[REDACTED]"}'],
    ["escaped carriage returns and tabs after a value in JSON stringified twice", '{"payload":"{\\"address\\": \\"secret\\"\\r\\n\\t}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\"\\r\\n\\t}","status":500}'],
    ["a push endpoint with a full-width slash before an ampersand in a sensitive query value", "a?access_token=abc https://fcm.googleapis.com／&TOKSECRET end", "a?access_token=[REDACTED]"],
    ["an empty sensitive query value at the end of a JSON array", '["https://x.test/?access_token="]', '["https://x.test/?access_token=[REDACTED]"]'],
    ["a key with a Unicode escape in JSON stringified twice", '{"payload":"{\\"\\\\u0061ccess_token\\":\\"abc\\",\\"x\\":1}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\",\\"x\\":1}","status":500}'],
    ["a quote, a comma and a number that open a sensitive query value", 'a?access_token=",1abc9secret"', "a?access_token=[REDACTED]"]
  ])("redacts %s", (_name, input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  it("keeps a token after a full-width equals sign and a full-width quote out of the event", () => {
    expect(redactStringExtended("https://x.test/cb?access_token＝Bearer abc＂SECRET_SUFFIX&a=1")).not.toContain("SECRET_SUFFIX");
  });

  it("keeps the whole of a phone number with spaces in a sensitive query value out of the event", () => {
    expect(redactStringExtended("https://x.test/cb?phone=090 1234 5678&safe=booking")).not.toMatch(/1234|5678/);
  });

  it("redacts a push endpoint whose path starts with a phone-shaped number", () => {
    expect(redactStringExtended("https://web.push.apple.com/0901234567-abcdef")).not.toContain("abcdef");
  });

  it("scrubs a query value whose key is full-width once decoded", () => {
    const result = scrubSentryEvent({ request: { query_string: "%EF%BD%81ccess_token=abcSECRET&y=1" } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("abcSECRET");
  });

  it("keeps an address that crosses the scan limit inside a long run out of the event", () => {
    expect(redactStringExtended(`${"a".repeat(4080)}@x.co-victim@example.com`)).not.toContain("victim");
  });

  it("keeps an address out of the event when a long number in front of it shrinks", () => {
    expect(redactStringExtended(`090${"-".repeat(4100)}12345678 victim@example.com`)).not.toContain("victim");
  });

  it("keeps an unscanned address out of a long URL path segment", () => {
    const result = scrubSentryEvent({ request: { url: `https://x.test/${"a".repeat(4080)}@x.jp,victim@example.com` } } as ErrorEvent);
    expect(result?.request?.url).not.toContain("victim");
  });
});

// An address takes what its label would otherwise leave without the shape a later pass looks for (glued
// domains, a glued push endpoint), and a JSON value bounded on the raw text ends only where its own syntax ends.
describe("redactions that run into other text", () => {
  it.each([
    ["a second domain glued to an address with a phone number", "0901234567@a.bc@zq.org", "zq.org"],
    ["an address glued to a carrier address", "09012345678@docomo.ne.jptaro@zqsecret.example.org", "zqsecret"],
    ["a second domain glued to an address in a bearer token", "Bearer a@x.taro@example.com", "example"],
    ["a second domain glued to an exempt address with a phone number", "09012345678@group.calendar.google.com@zq.org", "zq.org"],
    ["two domains glued to an address", "09012345678@b.com@c.net@zq.org", "zq.org"],
    ["a domain glued to an address", "taro@b.com@zq.org", "zq.org"],
    ["a push endpoint glued to an address with a phone number", "0312345678@a.bhttps://fcm.googleapis.com/ZQTOKEN", "ZQTOKEN"],
    ["a push endpoint glued to an address after a full stop", "0901234567@a.https://fcm.googleapis.com/ZQTOKEN", "ZQTOKEN"],
    ["a push endpoint glued to a second domain", "0901234567@a.bc@c.comhttps://fcm.googleapis.com/ZQTOKEN", "ZQTOKEN"],
    ["a push endpoint with an upper-case scheme glued to an address", "0312345678@a.bHTTPS://fcm.googleapis.com/ZQTOKEN", "ZQTOKEN"],
    ["a query key glued to a sensitive JSON number", '"phone":1&phone=,SECRETZQX123', "SECRETZQX123"],
    ["a full-width comma after a sensitive JSON number", '"phone":1，"email":",SECRETZQX123', "SECRETZQX123"],
    ["a bracket glued to a sensitive JSON number", '"refreshToken":0015545203[,SECRETZQX123', "SECRETZQX123"],
    ["a string escaped deeper than its sensitive JSON key", '"email":\\" \\",SECRETZQX123', "SECRETZQX123"],
    ["an address escaped deeper than its sensitive JSON key", '{"address":\\"Sunny Heights\\", 1-2-3 ZQXSHIBUYA}', "ZQXSHIBUYA"],
    ["a key that a sensitive JSON value only opens", '"nonce":"-----BEGIN A PRIVATE KEY-----",SECRETZQX123-----END A PRIVATE KEY-----', "SECRETZQX123"]
  ])("keeps %s out of the event", (_name, input, fragment) => {
    expect(redactStringExtended(input)).not.toContain(fragment);
  });
});

// LINE userIds, addresses and phone numbers are found on the same text: a hex run that reads as an ID cannot
// leave the rest of a number whose first digits it takes, and a number right after an ID still goes.
describe("text next to LINE userIds, dates and service accounts", () => {
  it.each([
    ["a phone number glued to a hex run that reads as a LINE userId", `id U${"a".repeat(29)}09012345678 end`, "id [REDACTED_LINE_USER_ID] end"],
    ["a phone number with dashes glued to a hex run that reads as a LINE userId", `id U${"a".repeat(30)}090-1234-5678`, "id [REDACTED_LINE_USER_ID]"],
    ["a full-width phone number glued to a hex run that reads as a LINE userId", "err: SKU94dcfc5b9fa2d1ea501d94844227e０７５ー４９２-７８４４", "err: SK[REDACTED_LINE_USER_ID]"],
    ["a phone number with a word joiner glued to a hex run that reads as a LINE userId", "err: SKU171829a9941ead71e6a8ab8174e57e03 2707⁠5887", "err: SK[REDACTED_LINE_USER_ID]"],
    ["a phone number right after a LINE userId that ends in digits", "U7d2a03E89Bd0717E7CEeABCaeB281707090-7553-7384 end", "[REDACTED_LINE_USER_ID][REDACTED_PHONE] end"],
    ["a LINE userId that ends in digits, then a date", "user Ua1b2c3d4e5f6a7b8c9d0e1f2a3b4cd01 2026-12-04", "user [REDACTED_LINE_USER_ID] 2026-12-04"],
    ["a LINE userId that ends in a digit, then a date and a time", "user U0123456789abcdef0123456789abcdf0 2026-12-04 10:00", "user [REDACTED_LINE_USER_ID] 2026-12-04 10:00"],
    ["an address whose local part is a LINE userId", "Uabcdef12abcdef34abcdef56abcdef78@example.com", "[REDACTED_EMAIL]"]
  ])("redacts %s", (_name, input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  // Two dates, a time and a date, or a time and an IPv4 address, joined by separators are no phone number.
  // A number whose last groups only look like a date still is, and so are a number right after a date and
  // one that starts on the minutes of what looks like a time, as after a label that ends in a digit.
  it.each([
    "sync window 2026-12-01 - 2026-12-31 failed",
    "interval 2026-12-01/2026-12-31",
    "slot 2026-12-01 09:00 - 2026-12-01 10:00",
    "range 2026-01-15 2026-01-20",
    "created 2026-12-04 2026-12-05 2026-12-06",
    "GET /admin/api/x/2026-12-01/2026-12-07 500",
    "2026-12-03 1234 5678",
    "2026-12-03-1234-5678",
    "2026.01.04/9657907",
    "81.127.185.214 2021-05-24",
    "2025-10-09 - 211.95.225.231",
    "2027-02-20T01:34:33+09:00 - 10.207.179.227:55727",
    "2026-12-04T09:00 - 2026-12-01 10:00",
    "+ (10.0.0.1) 2026-12-01 10:00"
  ])("keeps the dates in %s", (input) => {
    expect(redactStringExtended(input)).toBe(input);
  });

  it.each([
    ["tel 090 2012-12-31", "tel [REDACTED_PHONE]"],
    ["03-2026-12-31", "[REDACTED_PHONE]"],
    ["+81-3-2026-12-31", "[REDACTED_PHONE]"],
    ["080-1999-10-05", "[REDACTED_PHONE]"],
    ["10:05 1234 5678", "10:[REDACTED_PHONE]"],
    ["id 5678-01-02 3456 7890", "id 5678-01-[REDACTED_PHONE]"],
    ["2026-13-01 2026 5678", "2026-13-[REDACTED_PHONE]"],
    ["2026-12-00 2026 5678", "2026-12-[REDACTED_PHONE]"],
    ["2026-12/03 2026 5678", "2026-12/[REDACTED_PHONE]"],
    ["tel:03-1234-5678 12", "tel:[REDACTED_PHONE] 12"],
    ["12:81 90 1234 5678 12", "12:[REDACTED_PHONE] 12"],
    ["at 12:0312345678 12", "at 12:[REDACTED_PHONE] 12"],
    ["090.123.123.12 1", "[REDACTED_PHONE] 1"],
    ["81.256.123.123 4 5", "[REDACTED_PHONE] 5"],
    ["81-127-185-214 4 5", "[REDACTED_PHONE] 5"],
    ["電話3:03 7567 5229 22:00", "電話3:[REDACTED_PHONE] 22:00"],
    ["TEL1:03 9233 0664 123", "TEL1:[REDACTED_PHONE] 123"],
    ["No.1:06-1234-5678 22", "No.1:[REDACTED_PHONE] 22"],
    ["12:06 3134 7872 2026-12-04", "12:[REDACTED_PHONE] 2026-12-04"],
    ["12:03 1234 5678 10.1.1.1", "12:[REDACTED_PHONE] 10.1.1.1"],
    ["1:090 2012-12-31 5", "1:[REDACTED_PHONE] 5"],
    ["1:81 3 2012-12-31 55", "1:[REDACTED_PHONE] 55"],
    ["tel:03 2026-12-31 55", "tel:[REDACTED_PHONE] 55"],
    ["id1x03 2026-12-31 55", "id1x[REDACTED_PHONE] 55"],
    ["TEL1:03-2026-12-31", "TEL1:[REDACTED_PHONE]"],
    ["slot 09:00 - 2026-12-01", "slot 09:[REDACTED_PHONE]"],
    ["TEL1:03 1234 2026-12-01", "TEL1:[REDACTED_PHONE]-12-01"],
    ["81.1.2.3.456789 77", "[REDACTED_PHONE] 77"],
    ["9.81.1.2.3 456789 77", "9.[REDACTED_PHONE] 77"],
    ["tel +81.90.123.45.678 99", "tel [REDACTED_PHONE] 99"],
    ["tel +81.90.123.45 678 99", "tel [REDACTED_PHONE] 99"],
    ["TEL1:03-2026-12-31 55", "TEL1:[REDACTED_PHONE] 55"],
    ["No1:06 2026-12-31 77", "No1:[REDACTED_PHONE] 77"],
    ["SLOT1:03-2026-12-31 55", "SLOT1:[REDACTED_PHONE] 55"],
    ["123:03-2026-12-31 55", "123:[REDACTED_PHONE] 55"],
    ["1#03-2026-12-31 55", "1#[REDACTED_PHONE] 55"],
    ["電話3:03 1234 2026-12-01", "電話3:[REDACTED_PHONE]-12-01"],
    ["電話3:03-2026-12-31 55", "電話3:[REDACTED_PHONE] 55"],
    ["TEL1T1:03-2026-12-31 55", "TEL1T1:[REDACTED_PHONE] 55"],
    ["tel + 81.90.123.45 678 99", "tel + [REDACTED_PHONE] 99"],
    ["tel +0.90.123.45 678 99", "tel [REDACTED_PHONE] 99"],
    ["tel +8.1.90.123 45678 9", "tel [REDACTED_PHONE] 9"],
    ["𠀀1:03 2026-12-01 99", "𠀀1:[REDACTED_PHONE] 99"]
  ])("redacts the phone number in %s", (input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  // A service account's domain is one project ID: an address that more domains or digits run into is no
  // service account.
  it.each([
    "zqk3hcx@zqk3hdx.co.jp09088981367.iam.gserviceaccount.com",
    "svc@prj-abc.iam.gserviceaccount.com09022912318.iam.gserviceaccount.com",
    "09012345678@zqk5zix.com09019707688.iam.gserviceaccount.com",
    "svc@abc.iam.gserviceaccount.com"
  ])("redacts %s, which only ends like a service account", (input) => {
    expect(redactStringExtended(input)).toBe("[REDACTED_EMAIL]");
  });

  // Normalising composes a letter and a combining mark after it into one letter, which the token takes, as it
  // takes a mark that composes with nothing.
  it.each([
    ["Bearer abcÉdef", "[REDACTED]"],
    ["Bearer Éabc123 end", "[REDACTED] end"],
    ["Bearer abc\u0483def end", "[REDACTED] end"]
  ])("redacts a token with a composed letter: %j", (input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  // An empty sensitive query value before a number or a literal in a JSON array ends at the quote that closes
  // the array element. A quote and a number in other text still have no end to trust, nor has a quote whose
  // string a string around it has closed.
  it.each([
    ['["https://x.test/?access_token=",403]', '["https://x.test/?access_token=[REDACTED]",403]'],
    ['["a","https://x.test/?access_token=", null, "y"]', '["a","https://x.test/?access_token=[REDACTED]", null, "y"]'],
    ['{"m":"[\\"https://x.test/?access_token=\\",-1.5e3]"}', '{"m":"[\\"https://x.test/?access_token=[REDACTED]\\",-1.5e3]"}'],
    ['"x ?access_token=",403]SECRET"', '"x ?access_token=[REDACTED]'],
    ['a?access_token=",403]SECRET', "a?access_token=[REDACTED]"],
    ['[","] x?access_token=",403]SECRET', '[","] x?access_token=[REDACTED]'],
    ['[\\\\"https://x.test/?access_token=\\\\",403]SECRET', '[\\\\"https://x.test/?access_token=[REDACTED]'],
    ['{"a":"[\\"unfinished","b":"https://x.test/?access_token=\\",403]SECRET"}', '{"a":"[\\"unfinished","b":"https://x.test/?access_token=[REDACTED]'],
    ['{"a":"https://x.test/?access_token=",403}', '{"a":"https://x.test/?access_token=[REDACTED]'],
    ["a?access_token=abc HTTPS://fcm.googleapis.com/fcm/send/TOK&EN end", "a?access_token=[REDACTED]"]
  ])("redacts the empty sensitive query value in %s", (input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  // An ampersand written as an HTML character reference still starts a query parameter.
  it.each([
    ["?a=1&amp;email=SECRET&x=1", "?a=1&amp;email=[REDACTED]&x=1"],
    ["?a=1&#38;customer_name=SECRET&x=1", "?a=1&#38;customer_name=[REDACTED]&x=1"],
    ["?a=1&#x26;phone=SECRET&x=1", "?a=1&#x26;phone=[REDACTED]&x=1"],
    ["?a=1&amp;amp;access_token=SECRET&x=1", "?a=1&amp;amp;access_token=[REDACTED]&x=1"],
    ["GET https://fcm.googleapis.com/fcm/send/abc/ 090 1234 5678&amp;email=SECRET&x=1", "GET https://fcm.googleapis.com/[REDACTED_PUSH_ENDPOINT] [REDACTED_PHONE]&amp;email=[REDACTED]&x=1"]
  ])("redacts the value of a sensitive key after an escaped ampersand in %s", (input, expected) => {
    expect(redactStringExtended(input)).toBe(expected);
  });

  it("scrubs the value of a sensitive key after an escaped ampersand in a query string", () => {
    const result = scrubSentryEvent({ request: { query_string: "a=1&amp;email=SECRETZQX&x=1" } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("SECRETZQX");
  });

  it("reads many empty sensitive query values in JSON arrays in linear time", () => {
    const started = performance.now();
    const result = redactStringExtended('["https://x.test/?access_token=",1]'.repeat(16_000));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.startsWith('["https://x.test/?access_token=[REDACTED]",1]["https://x.test/?access_token=[REDACTED]",1]')).toBe(true);
  });

  it("reads many full-width sensitive query keys in linear time", () => {
    const started = performance.now();
    expect(redactStringExtended("&ｐhone=x".repeat(16_000))).not.toContain("=x");
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// ── Email ────────────────────────────────────────────────────────────

describe("email redaction", () => {
  it("redacts standard email", () => {
    const result = redactStringExtended("contact foo@example.co.jp for info");
    expect(result).toContain("[REDACTED_EMAIL]");
    expect(result).not.toContain("foo@example");
  });

  it("redacts tagged email", () => {
    const result = redactStringExtended("bar+tag@sub.example.com");
    expect(result).toBe("[REDACTED_EMAIL]");
  });
});

// ── SENSITIVE_KEY_PATTERN_EXTENDED ───────────────────────────────────

describe("sensitive key redaction via deepScrub", () => {
  const sensitiveKeys = [
    "line_user_id",
    "line_identity_id",
    "display_name",
    "display_name_kana",
    "customer_display_name",
    "customer_name",
    "customer_phone",
    "customer_email",
    "phone",
    "phone_normalized",
    "phone_hash",
    "email",
    "address",
    "location",
    "payload_json",
    "access_token",
    "refresh_token",
    "private_key",
    "client_secret",
    "consent_signature_hash",
    "provider_message_id",
    "recipient_user_id",
    "recipient_id",
    "recipientLineUserId",
    "notificationToken",
    "lineServiceToken",
    "liffAccessToken",
    "channelSecret",
    "LINE_MINI_APP_JSON",
    "LINE_MINI_APP_SECRETS_JSON"
  ];

  for (const key of sensitiveKeys) {
    it(`redacts value under key "${key}"`, () => {
      const result = deepScrub({ [key]: "sensitive-value" });
      expect(result).toEqual({ [key]: "[REDACTED]" });
    });
  }

  it("is case-insensitive for key matching", () => {
    expect(deepScrub({ LINE_USER_ID: "test" })).toEqual({
      LINE_USER_ID: "[REDACTED]"
    });
  });
});

// ── Nested object/array recursion ────────────────────────────────────

describe("deep recursion", () => {
  it("scrubs PII in nested objects", () => {
    const input = {
      outer: {
        display_name: "secret name",
        safe: "hello"
      }
    };
    const result = deepScrub(input) as Record<string, unknown>;
    expect((result.outer as Record<string, unknown>).display_name).toBe("[REDACTED]");
    expect((result.outer as Record<string, unknown>).safe).toBe("hello");
  });

  it("scrubs PII in arrays", () => {
    const input = ["Ua1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4", "safe string"];
    const result = deepScrub(input) as string[];
    expect(result[0]).toBe("[REDACTED_LINE_USER_ID]");
    expect(result[1]).toBe("safe string");
  });

  it("handles deeply nested mixed structures", () => {
    const input = {
      level1: {
        items: [
          { email: "test@example.com", id: 42 },
          "phone 090-1234-5678"
        ]
      }
    };
    const result = deepScrub(input) as Record<string, unknown>;
    const level1 = result.level1 as Record<string, unknown>;
    const items = level1.items as unknown[];
    expect((items[0] as Record<string, unknown>).email).toBe("[REDACTED]");
    expect((items[0] as Record<string, unknown>).id).toBe(42);
    expect(items[1]).toContain("[REDACTED_PHONE]");
  });

  it("passes through non-string non-object primitives", () => {
    expect(deepScrub(42)).toBe(42);
    expect(deepScrub(true)).toBe(true);
    expect(deepScrub(null)).toBeNull();
    expect(deepScrub(undefined)).toBeUndefined();
  });
});

// ── scrubSentryEvent ─────────────────────────────────────────────────

describe("scrubSentryEvent", () => {
  it("scrubs PII from event.message", () => {
    const event = {
      type: undefined,
      message: "Error for user Ua1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"
    };
    const result = scrubSentryEvent(event);
    expect(result?.message).toContain("[REDACTED_LINE_USER_ID]");
  });

  it("scrubs PII from exception values", () => {
    const event = {
      type: undefined,
      exception: {
        values: [
          { type: "Error", value: "phone 075-123-4567 invalid" }
        ]
      }
    };
    const result = scrubSentryEvent(event);
    expect(result?.exception?.values?.[0]?.value).toContain("[REDACTED_PHONE]");
    expect(result?.exception?.values?.[0]?.value).not.toContain("075");
  });

  it("scrubs PII from event.extra", () => {
    const event = {
      type: undefined,
      extra: {
        line_user_id: "Ua1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4",
        debug: "safe"
      }
    };
    const result = scrubSentryEvent(event);
    expect(result?.extra?.line_user_id).toBe("[REDACTED]");
    expect(result?.extra?.debug).toBe("safe");
  });

  it("scrubs PII from event.contexts", () => {
    const event = {
      type: undefined,
      contexts: {
        reservation: {
          display_name: "Secret Name",
          id: "res_123"
        }
      }
    };
    const result = scrubSentryEvent(event);
    const ctx = result?.contexts?.reservation as Record<string, unknown>;
    expect(ctx.display_name).toBe("[REDACTED]");
    expect(ctx.id).toBe("res_123");
  });

  it("scrubs PII from request URL", () => {
    const event = {
      type: undefined,
      request: {
        url: "https://example.com?email=foo@example.com"
      }
    };
    const result = scrubSentryEvent(event);
    expect(new URL(result!.request!.url!).searchParams.get("email")).toBe("[REDACTED]");
    expect(result?.request?.url).not.toContain("foo");
  });

  it.each(["store%40gmail.com", "store%40gmail.com%ZZ"])("scrubs an encoded account path %s from errors", (segment) => {
    const result = scrubSentryEvent({ type: undefined, request: { url: `https://example.test/calendars/${segment}/events` } });
    expect(result?.request?.url).not.toContain("gmail.com");
    expect(decodeURIComponent(result!.request!.url!)).toContain("[REDACTED");
  });

  it("scrubs PII from request headers", () => {
    const event = {
      type: undefined,
      request: {
        headers: {
          authorization: "Bearer secret_token_here"
        }
      }
    };
    const result = scrubSentryEvent(event);
    expect(result?.request?.headers?.authorization).toBe("[REDACTED]");
  });

  it("scrubs PII from request body data (object form)", () => {
    const event = {
      type: undefined,
      request: {
        data: {
          customerName: "山田太郎",
          phone: "09012345678",
          email: "foo@example.com"
        }
      }
    };
    const result = scrubSentryEvent(event);
    const serialized = JSON.stringify(result?.request?.data);
    // Object bodies are redacted by sensitive key (phone/email/name) → [REDACTED].
    expect(serialized).toContain("[REDACTED]");
    expect(serialized).not.toContain("09012345678");
    expect(serialized).not.toContain("foo@example.com");
    expect(serialized).not.toContain("山田太郎");
  });

  it("scrubs PII from request body data (string form)", () => {
    const event = {
      type: undefined,
      request: { data: "email=foo@example.com tel 09012345678" }
    };
    const result = scrubSentryEvent(event);
    expect(String(result?.request?.data)).toContain("[REDACTED_EMAIL]");
    expect(String(result?.request?.data)).not.toContain("foo@example.com");
  });

  it("returns event (not null) for valid events", () => {
    const event = {
      type: undefined, message: "test" };
    expect(scrubSentryEvent(event)).not.toBeNull();
  });
});

// ── scrubSentryBreadcrumb ────────────────────────────────────────────

describe("scrubSentryBreadcrumb", () => {
  it("scrubs the encoded Calendar account URL collected by the default Fetch integration", () => {
    const result = scrubSentryBreadcrumb({
      category: "fetch", type: "http",
      data: {
        method: "GET", status_code: 200,
        url: "https://www.googleapis.com/calendar/v3/calendars/store%40gmail.com/events?syncToken=syntheticSecret&maxResults=250"
      }
    });
    expect(JSON.stringify(result)).not.toContain("gmail.com");
    expect(JSON.stringify(result)).not.toContain("syntheticSecret");
    expect(decodeURIComponent(result!.data!.url as string)).toBe(
      "https://www.googleapis.com/calendar/v3/calendars/[REDACTED_EMAIL]/events?syncToken=[REDACTED]&maxResults=250"
    );
    expect(result?.data?.method).toBe("GET");
    expect(result?.data?.status_code).toBe(200);
  });

  it("scrubs PII from breadcrumb message", () => {
    const bc: Breadcrumb = {
      message: "User Ua1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4 clicked"
    };
    const result = scrubSentryBreadcrumb(bc);
    expect(result?.message).toContain("[REDACTED_LINE_USER_ID]");
  });

  it("scrubs PII from breadcrumb data", () => {
    const bc: Breadcrumb = {
      message: "action",
      data: {
        phone: "090-1234-5678",
        action: "submit"
      }
    };
    const result = scrubSentryBreadcrumb(bc);
    expect(result?.data?.phone).toBe("[REDACTED]");
    expect(result?.data?.action).toBe("submit");
  });
});

// ── URL parts read once decoded ──────────────────────────────────────

// A path segment, a query key and the fragment are read once decoded, like a
// query value: percent-encoding glues a quote's %22 to a number, and hides a
// full-width number, an address's "@" and a push endpoint's slashes.
describe("URL parts read once decoded", () => {
  const urlOf = (url: string) => scrubSentryEvent({ type: undefined, request: { url } })?.request?.url ?? "";
  const shown = (url: string) => decodeURIComponent(url).normalize("NFKC");

  it.each([
    ["a quoted phone number in a path segment", 'https://x.test/c/"09012345678"/r', "12345678"],
    ["a full-width phone number in a path segment", "https://x.test/c/\uff10\uff19\uff10\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18/r", "12345678"],
    ["an encoded push endpoint in a path segment", `https://x.test/r/${encodeURIComponent("https://fcm.googleapis.com/fcm/send/TOKSECRET")}`, "TOKSECRET"],
    ["a phone number in a JSON query key", 'https://x.test/p?a=1&{"t":"09012345678"}', "12345678"],
    ["an address in a query key", "https://x.test/p?a=1&taro@example.com", "taro"],
    ["a push endpoint in a query key", "https://x.test/p?a=1&https://fcm.googleapis.com/fcm/send/TOKSECRET", "TOKSECRET"],
    ["the value of a sensitive query key after a question mark", "https://x.test/p?a=1&?id_token=TOKSECRET", "TOKSECRET"],
    ["the value of a first sensitive query key after a question mark", "https://x.test/p??id_token=TOKSECRET", "TOKSECRET"],
    ["a quoted phone number in the fragment", 'https://x.test/p#"09012345678"', "12345678"],
    ["a full-width phone number in the fragment", "https://x.test/p#\uff10\uff19\uff10\uff11\uff12\uff13\uff14\uff15\uff16\uff17\uff18", "12345678"]
  ])("keeps %s out of the event", (_name, url, secret) => {
    expect(shown(urlOf(url))).not.toContain(secret);
  });

  it.each([
    ["an encoded quote in the value of a sensitive key in the fragment", "https://x.test/p#/?customer_name=O%27Connor", "Connor"],
    ["an encoded ampersand in the value of a sensitive key in the fragment", "https://x.test/p#/?customer_name=Tom%26Jerry", "Jerry"],
    ["an encoded quote in the value of a sensitive key in a path segment", "https://x.test/c/x&customer_name=O%27Connor/r", "Connor"],
    ["the value of a sensitive key first in the fragment", "https://x.test/cb#access_token=TOKSECRET&state=x", "TOKSECRET"],
    ["a phone number that runs over a slash into another one", "https://x.test/090-1234-56/07-1234-5678", "123456"]
  ])("keeps %s out of the event", (_name, url, secret) => {
    expect(shown(urlOf(url)).replace(/[-/]/g, "")).not.toContain(secret);
  });

  it("keeps the escapes of the segments that hold nothing to redact next to one that does", () => {
    const result = urlOf('https://x.test/%E3%82%B5%E3%83%BC%E3%83%90%E3%83%BC/x+y/c/"09012345678"');
    expect(result).toContain("/%E3%82%B5%E3%83%BC%E3%83%90%E3%83%BC/x+y/c/");
    expect(shown(result)).not.toContain("12345678");
  });

  it("keeps the escapes of the segments between two that hold something to redact", () => {
    expect(urlOf('https://x.test/c/"09012345678"/x+y/a%2Fb/https:/"08012345678"/r')).toBe(
      "https://x.test/c/[REDACTED]/x+y/a%2Fb/https:/[REDACTED]/r"
    );
  });

  it("reads an encoded slash in a path segment as the slash it stands for", () => {
    expect(shown(urlOf("https://x.test/c/090%2F1234%2F5678/r"))).not.toContain("5678");
  });

  it("reads the escapes in a fragment around one that cannot be decoded", () => {
    expect(urlOf("https://x.test/p#%2209012345678%22%")).toBe("https://x.test/p#[REDACTED]");
    expect(urlOf("https://x.test/p#%22%E0%A409012345678%22")).toBe("https://x.test/p#[REDACTED]");
  });

  it("keeps a fragment with an escape that cannot be decoded and nothing to redact", () => {
    expect(urlOf("https://x.test/p#%E0%A4%A")).toBe("https://x.test/p#%E0%A4%A");
  });

  it.each([
    ["after an encoded quote in a path", "https://x.test/c/https://fcm.googleapis.com/fcm/send/TOK%27SECRET"],
    ["after an encoded backslash in a path", "https://x.test/c/https://fcm.googleapis.com/fcm/send/TOK%5CSECRET"],
    ["after an encoded quote in the fragment", "https://x.test/p#x=https://fcm.googleapis.com/fcm/send/TOK%27SECRET"],
    ["next to a segment with a quoted phone number", "https://x.test/c/%2209012345678%22/https://fcm.googleapis.com/fcm/send/TOK%22SECRET"]
  ])("keeps the token of a push endpoint %s out of the event", (_name, url) => {
    expect(urlOf(url)).not.toMatch(/SECRET|12345678/);
  });

  it("gives the same URL when it scrubs a scrubbed one", () => {
    const once = urlOf('https://x.test/c/"09012345678"/r?a=100%25&b=1#a=100%25&b="09012345678"');
    expect(once).not.toContain("12345678");
    expect(urlOf(once)).toBe(once);
  });

  it.each([
    ["an encoded slash", "https://x.test/090%2F1234/5678"],
    ["an encoded full-width number", "https://x.test/c/%EF%BC%90%EF%BC%99%EF%BC%90/1234/5678"],
    ["an encoded slash in a relative URL with no leading slash", "090%2F1234/5678"]
  ])("keeps a phone number that runs over a slash and %s out of the event", (_name, url) => {
    expect(shown(urlOf(url)).replace(/[-/]/g, "")).not.toContain("12345678");
  });

  it.each([
    ["a path segment", `https://x.test/${"a".repeat(228)}/%2209012345678%22/z`, "0901234"],
    ["a query key", `https://x.test/p?${"a".repeat(222)}=1&taro%40example.com`, "taro"],
    ["a fragment", `https://x.test/${"a".repeat(225)}#090%2F1234/5678/more-stuff`, "090%2F1234"]
  ])("takes out %s that a long URL is cut in", (_name, url, secret) => {
    const result = urlOf(url);
    expect(result.endsWith("[REDACTED]…(truncated)")).toBe(true);
    expect(result).not.toContain(secret);
  });

  it.each([
    ["a token after a zero-width no-break space", `https://x.test/c/${["Bea", "rer"].join("")}%EF%BB%BFabcdef123456/r`, "abcdef123456"],
    ["an address with a zero-width no-break space in it", "https://x.test/c/taro%EF%BB%BF%40example.com/r", "taro"],
    ["a token after zero-width no-break spaces, one inside its scheme", "https://x.test/c/Bea%EF%BB%BFre%72%EF%BB%BFabcdef123456/r", "abcdef123456"]
  ])("reads %s in a path segment", (_name, url, secret) => {
    expect(urlOf(url)).not.toContain(secret);
  });

  it.each([
    ["a relative URL", "/api/c/%2209012345678%22/r"],
    ["a URL whose slashes the pass over it took", "https://09012345678@x.test/c/%2209012345678%22"]
  ])("reads the path of %s decoded", (_name, url) => {
    expect(shown(urlOf(url))).not.toContain("12345678");
  });

  it.each([
    ["the user of an absolute URL", "https://alice%40example.com:pw@x.test/"],
    ["the first segment of a relative URL", "alice%40example.com/profile"],
    ["a URL with no path", "mailto:alice%40example.com"],
    ["a query value of a relative URL", "/?contact=alice%40example.com"],
    ["a query value of a URL that cannot be parsed", "https://x.test:bad/?contact=alice%40example.com"],
    ["a relative URL before an absolute one in its query", "/x?contact=alice%40example.com&next=https://host/"],
    ["a relative URL before an absolute one in its fragment", "/x?contact=alice%40example.com#https://host/"],
    ["a URL with no path before an absolute one in its fragment", "mailto:alice%40example.com#https://x.test/"]
  ])("reads an address in %s decoded", (_name, url) => {
    expect(shown(urlOf(url))).not.toContain("alice");
  });

  it.each([
    ["a key whose equals sign is escaped", "/?access_token%3DTOKSECRET"],
    ["a key whose equals sign is escaped in an absolute URL", "https://x.test/?access_token%3DTOKSECRET"],
    ["a query value that is a sensitive key and its value", "https://x.test/?state=access_token%3DTOKSECRET"],
    ["a query value of a relative URL that is a sensitive key and its value", "/?state=access_token%3DTOKSECRET"]
  ])("keeps the value of %s out of the event", (_name, url) => {
    expect(urlOf(url)).not.toContain("TOKSECRET");
  });

  it("keeps a sensitive value written as a query string key or value out of the event", () => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string: "access_token%3DTOKSECRET&state=id_token%3DTOKSECRET" } });
    expect(JSON.stringify(result)).not.toContain("TOKSECRET");
  });

  it.each([
    ["a string", `${"a".repeat(300)},alice@example.com`],
    ["ordered pairs", [[`${"a".repeat(300)},alice@example.com`, ""]]],
    ["an object", { [`${"a".repeat(300)},alice@example.com`]: "" }]
  ])("reads the whole of a long query string key given as %s", (_name, query_string) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("alice");
  });

  it.each([
    ["path segment", `/${"%EF%B7%BA".repeat(15)},alice%40example.com`],
    ["fragment", `/x#${"%EF%B7%BA".repeat(15)},alice%40example.com`]
  ])("reads the whole of a %s whose decoded text is too long to log whole", (_name, url) => {
    expect(urlOf(url)).not.toContain("alice");
  });

  it("keeps the path of a URL cut short after a slash", () => {
    expect(urlOf(`https://x.test/api/a%2Fb/${"a".repeat(230)}/tail`)).toBe(`https://x.test/api/a%2Fb/${"a".repeat(230)}/[REDACTED]…(truncated)`);
  });

  it("reads a query string value given as a list whole", () => {
    const query_string = { ids: ["a".repeat(300), 819012345678] };
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as unknown as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("819012345678");
  });

  it("keeps a long harmless query string value, cut to the log's length", () => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string: `state=${"a".repeat(300)}` } });
    expect(result?.request?.query_string).toMatch(/^state=a{200,}/);
  });

  it.each([
    ["a path segment", "https://x.test/c/access_token=TOKSECRET/r"],
    ["a query value", "https://x.test/p?state=access_token=TOKSECRET"],
    ["a query value of a relative URL", "/p?state=access_token=TOKSECRET"]
  ])("keeps a sensitive key and its value written in %s out of the event", (_name, url) => {
    expect(urlOf(url)).not.toContain("TOKSECRET");
  });

  it.each([
    ["a path segment", "https://x.test/u/alice%2540example.com"],
    ["a query value", "https://x.test/p?next=%2Fu%2Falice%2540example.com"]
  ])("reads an address escaped twice in %s", (_name, url) => {
    expect(urlOf(url)).not.toContain("alice");
  });

  it.each([
    ["ordered pairs", [["access_token%3DTOKSECRET", ""]]],
    ["an object", { "access_token%3DTOKSECRET": "" }]
  ])("reads a query string key given as %s decoded", (_name, query_string) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("TOKSECRET");
  });

  it("takes out the whole query parameter a long URL is cut in", () => {
    const result = urlOf(`/p?${"a".repeat(235)}=1&x=090%2F1234/5678`);
    expect(result.endsWith("&[REDACTED]…(truncated)")).toBe(true);
    expect(result).not.toContain("090%2F1234");
  });

  it.each([
    ["a push endpoint", "/c/access_token=https:/%2Ffcm.googleapis.com/fcm/send/SYNTHETIC_TOKEN", "SYNTHETIC_TOKEN"],
    ["a push endpoint in an absolute URL", "https://x.test/c/access_token=https:/%2Ffcm.googleapis.com/fcm/send/SYNTHETIC_TOKEN", "SYNTHETIC_TOKEN"],
    ["a token", "/c/access_token=tok.part/TAILSECRET/r", "TAILSECRET"]
  ])("keeps %s that runs over a slash after a sensitive key in the path out of the event", (_name, url, secret) => {
    expect(urlOf(url)).not.toContain(secret);
  });

  it.each([
    ["ordered pairs", [["%61ccess_token", "SECRETVAL"]]],
    ["an object", { "%EF%BD%81ccess_token": "SECRETVAL" }],
    ["a string", "%2561ccess_token=SECRETVAL"]
  ])("hides the value of a query string key given as %s that is sensitive once decoded", (_name, query_string) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("SECRETVAL");
  });

  it.each([["https://x.test/p?%2561ccess_token=SECRETVAL"], ["/p?%2561ccess_token=SECRETVAL"]])(
    "hides the value of a URL query key that is sensitive once decoded twice: %s",
    (url) => {
      expect(urlOf(url)).not.toContain("SECRETVAL");
    }
  );

  it.each([[""], ["https://x.test"]])("reads a number over a slash in a path cut short with no query (%s)", (origin) => {
    expect(urlOf(`${origin}/${"a".repeat(220)}/090%2F1234/5678&${"b".repeat(60)}`)).not.toContain("090%2F1234");
  });

  it("keeps a harmless relative path that just fits the log", () => {
    expect(urlOf(`/${"a".repeat(255)}`)).toBe(`/${"a".repeat(255)}`);
  });

  it.each([
    ["a relative path", "/prefix%2Faccess_token=SECRETX/tail"],
    ["a path", "https://x.test/c/x%2Faccess_token=tok.part/TAILSECRETX/r"],
    ["a path segment holding a URL", "https://x.test/r/https%3A%2F%2Fapp.test%2Fcb%23access_token%3DSECRETX"],
    ["a query value", "https://x.test/p?next=x%2Faccess_token%3DSECRETX"],
    ["a query value holding a URL", "https://x.test/p?next=https%3A%2F%2Fapp.test%2Fcb%23access_token%3DSECRETX"],
    ["a fragment", "https://x.test/p#x%2Faccess_token=SECRETX"],
    ["a fragment holding a URL", "https://x.test/p#https://app.test/cb#access_token=SECRETX"]
  ])("keeps the value of a sensitive key after a slash or a hash in %s out of the event", (_name, url) => {
    expect(urlOf(url)).not.toContain("SECRETX");
  });

  it.each([
    ["a string", "next=x%2Faccess_token%3DSECRETX"],
    ["ordered pairs", [["next", "https://app.test/cb#access_token=SECRETX"]]]
  ])("keeps the value of a sensitive key after a slash or a hash in a query string given as %s out", (_name, query_string) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("SECRETX");
  });

  it.each([
    ["a string with an escaped ampersand", "x%26access_token=SECRETVAL"],
    ["a string with an escaped slash", "x%2Faccess_token=SECRETVAL"],
    ["ordered pairs", [["x&access_token", "SECRETVAL"]]],
    ["ordered pairs after a slash", [["next/access_token", "SECRETVAL"]]],
    ["an object", { "x#access_token": "SECRETVAL" }],
    ["an object with an escaped ampersand", { "x%26access_token": "SECRETVAL" }]
  ])("hides the value of a query string key given as %s that ends in a sensitive key after a separator", (_name, query_string) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("SECRETVAL");
  });

  it("keeps a query string key that ends in a harmless key after a separator, and its value", () => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string: "x%26page=1&y%2Fsort=asc" } } as ErrorEvent);
    expect(result?.request?.query_string).toBe("x%26page=1&y%2Fsort=asc");
  });

  it.each([["https://x.test/p?x%26access_token=SECRETVAL"], ["https://x.test/p?x%2Faccess_token=SECRETVAL"]])(
    "hides the value of a URL query key that ends in a sensitive key after a separator: %s",
    (url) => {
      expect(urlOf(url)).not.toContain("SECRETVAL");
    }
  );

  it("hides the value of a query key in a message that cannot be decoded whole, though an escaped ampersand splits it", () => {
    const result = scrubSentryEvent({ type: undefined, message: "GET /p?access_token%ZZ%26page=SECRETVAL&x=1 failed" } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("SECRETVAL");
  });

  it.each([
    ["a URL", { url: "https://x.test/p?access_token%ZZ%26page=SECRETVAL&x=KEEPVAL" }],
    ["a query string", { query_string: "access_token%ZZ%26page=SECRETVAL&x=KEEPVAL" }],
    ["a query string with empty parameters", { query_string: "?&&bad%ZZ=SECRETVAL&&x=KEEPVAL" }],
    ["ordered pairs", { query_string: [["access_token%ZZ%26page", "SECRETVAL"], ["x", "KEEPVAL"]] }],
    ["an object", { query_string: { "access_token%ZZ%26page": "SECRETVAL", x: "KEEPVAL" } }]
  ])("hides the value of a query key in %s that cannot be decoded as given", (_name, request) => {
    const result = JSON.stringify(scrubSentryEvent({ type: undefined, request } as ErrorEvent));
    expect(result).not.toContain("SECRETVAL");
    expect(result).toContain("KEEPVAL");
  });

  it.each([
    ["an object", { state: `${"%EF%B7%BA".repeat(15)},alice%40example.com` }, [["state", "[REDACTED]"]]],
    ["ordered pairs", [["state", `${"%EF%B7%BA".repeat(15)},alice%40example.com`]], [["state", "[REDACTED]"]]],
    ["a string", `state=${"%25EF%25B7%25BA".repeat(15)},alice%2540example.com`, "state=%5BREDACTED%5D"]
  ])("reads a query string value given as %s that normalising makes longer than the log keeps", (_name, query_string, expected) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(result?.request?.query_string).toEqual(expected);
  });

  it.each([
    ["a URL", "https://x.test/c/%22090-1234/5678%22090-1234-5678%22", "https://x.test/[REDACTED]"],
    ["a URL, the other way round", "https://x.test/c/%22090-1234-5678%22-090/1234%2D5678", "https://x.test/[REDACTED]"],
    ["a relative URL", "/c/%22090-1234/5678%22090-1234-5678%22", "/[REDACTED]"],
    ["a URL with a doubled slash", "https://x.test/c/%22090-1234//5678%22090-1234-5678%22", "https://x.test/[REDACTED]"],
    ["a URL with a doubled slash, the other way round", "https://x.test/c/%22090-1234-5678%22-090//1234%2D5678", "https://x.test/[REDACTED]"]
  ])("takes out the whole path of %s when a number runs over a slash into a segment taken out for another", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  it("keeps the other segments of a path whose number lies in one segment", () => {
    expect(urlOf("https://x.test/lookup/090%2D0000%2D0000/details")).toBe("https://x.test/lookup/[REDACTED]/details");
  });

  it("keeps the path of a URL cut short in a part that holds PII but continues no number", () => {
    expect(urlOf(`https://x.test/api/${"a".repeat(200)}/x%2209012345678%22${"b".repeat(100)}`)).toBe(
      `https://x.test/api/${"a".repeat(200)}/[REDACTED]…(truncated)`
    );
  });

  it.each([["/?%25off=10"], ["https://x.test/p?discount%25=10&b=2"]])("keeps a value after a key with a percent sign: %s", (url) => {
    expect(urlOf(url)).toBe(url);
  });

  it.each([
    ["a slash", "https://app.test/cb?x%25%2Faccess_token=SECRETA"],
    ["a slash, with an escaped equals sign", "https://app.test/cb?x%25%2Faccess_token%3D=SECRETB"],
    ["a hash", "/cb?x%25%23access_token=SECRETC"],
    ["an ampersand", "/cb?x%25%26access_token%3D=SECRETD"],
    ["an ampersand escaped in JSON", "/cb?x%25%5Cu0026access_token%3D=SECRETE"]
  ])("hides the value of a sensitive key after a percent sign and %s in a query key", (_name, url) => {
    expect(urlOf(url)).not.toMatch(/SECRET[A-E]/);
  });

  it.each([["https://app.test/x&%2338;access_token%3DSECRET/tail"], ["https://app.test/x%26%2338%3Baccess_token%3DSECRET/tail"]])(
    "takes the rest of the path after a sensitive key behind an HTML reference for its ampersand: %s",
    (url) => {
      expect(urlOf(url)).not.toMatch(/SECRET|tail/);
    }
  );

  it("reads a space in a query value of a URL it cannot parse, which the query writes as a plus", () => {
    expect(urlOf(`/?auth=${["Bea", "rer"].join("")}+abcdef123456`)).not.toContain("abcdef123456");
  });

  it("keeps the keys of a query given as an object apart, with addresses out of the event", () => {
    const query_string = { "a@example.com": "first", "b@example.org": "second", ok: "x" };
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(result?.request?.query_string).toEqual([
      ["[REDACTED]", "first"],
      ["[REDACTED]", "second"],
      ["ok", "x"]
    ]);
  });

  it("reads a space in a query key, which the query writes as a plus", () => {
    const scheme = ["Bea", "rer"].join("");
    expect(urlOf(`https://x.test/p?a=1&${scheme} FAKE.TOKEN.PLACEHOLDER`)).not.toContain("PLACEHOLDER");
  });

  it("keeps a phone number in a query key given as ordered pairs out of the event", () => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string: [['{"t":"09012345678"}', ""]] } } as ErrorEvent);
    expect(JSON.stringify(result)).not.toContain("12345678");
  });

  it("keeps the value of a sensitive query key after a question mark out of the query string", () => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string: "a=1&?id_token=TOKSECRET" } });
    expect(JSON.stringify(result)).not.toContain("TOKSECRET");
  });

  it("keeps the escapes of a path, a query and a fragment with nothing to redact", () => {
    const url = "https://x.test/a%2Fb/%E3%82%B5%E3%83%BC%E3%83%90%E3%83%BC/2026-12-04?x=1&z=2#/top";
    expect(urlOf(url)).toBe(url);
  });

  // A value hidden with no raw end (after an escaped ampersand, or with a key escaped again) takes the query value it
  // is in with it: the text before its key went too while the rest of the value, left in, held PII.
  it.each([
    ["ordered pairs", [["a", "MK1%26email=&#email="]], [["a", "[REDACTED]"]]],
    ["ordered pairs, after an ampersand encoded twice", [["a", "MK1%2526email="]], [["a", "[REDACTED]"]]],
    ["ordered pairs, with a key escaped again", [["a", "MK1&%2565mail="]], [["a", "[REDACTED]"]]],
    ["a string", "a=MK1%2526email%3D%26%23email%3D", "a=%5BREDACTED%5D"],
    ["an object", { a: "MK1%26email=&a%40b.co" }, [["a", "[REDACTED]"]]],
    ["ordered pairs, with JSON whose end is not trusted", [["a", 'MK1{"email":"x"tail']], [["a", "[REDACTED]"]]],
    ["ordered pairs, with a JSON string left open", [["a", 'MK1{"email":"x']], [["a", "[REDACTED]"]]]
  ])("takes out a query string value given as %s that hides a value with no raw end", (_name, query_string, expected) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(result?.request?.query_string).toEqual(expected);
  });

  // In a URL, such a value, found by the pre-scrub of its query, the pass over the whole URL or a re-read of a part,
  // leaves only a web scheme before "//": a hide can merge parts, and any part could hold what took it out before.
  it.each([
    ["its fragment", "https://x.test/p#MK1%26email=&a%40b.co", "https://[REDACTED]"],
    ["its authority", "https://MK7:MK1%26email=&a%40b.co", "https://[REDACTED]"],
    ["its path", "https://x.t/MK1/%25252526email=&/090%2F1234/5678", "https://[REDACTED]"],
    ["its query", "https://x.test/p?q=MK101%26%252565mail%3Dx%26%2525%3D", "https://[REDACTED]"],
    ["a relative URL, before a combining mark", "?MK1%2526email=\u0338a%40b.co", "[REDACTED]"],
    ["a relative URL with JSON in its fragment", '/p#MK1{"?phone":"x","n":"MK2"}', "[REDACTED]"],
    ["its path, cut short", `https://x.test/MK1/${"a".repeat(250)}/x%26email=y&/0901234/5678`, "https://[REDACTED]"],
    ["its query, found by the pre-scrub", "http://x?a=%2526email%3D%26#38;#38;email=MK1", "http://[REDACTED]"],
    [
      "its query, found by the pre-scrub, with an escaped reference",
      "http://x?a=%2526email%3D%26#38;%2338%3Bemail=MK1",
      "http://[REDACTED]"
    ],
    ["an opaque URL's query, found by the pre-scrub", "s:?=%2526email=%26#0000000038;email=MK1", "[REDACTED]"],
    ["its authority, which a host key ran on into", "ws://h&email=?a&MK1&k=%26%252565mail=", "ws://[REDACTED]"],
    ["a relative URL, in a segment's re-read", "MK1%/%2525252561=", "[REDACTED]"],
    ["a segment's re-read", "https://x.test/MK1%25ZZ/%2525252561=", "https://[REDACTED]"],
    [
      "a segment's re-read without its zero-width no-break space",
      "https://x.test/a%2540b.co%25EF%25BC%2586%25EF%25BD%2585%25EF%25BB%25BFmail%25EF%25BC%259D/MK1/MK2",
      "https://[REDACTED]"
    ],
    [
      "its query, read across its fragment",
      "https://x.test/p?a=1%2526%252570rivate_key=%22MK1%22%26#38;nonce=MK2",
      "https://[REDACTED]"
    ],
    ["a relative URL, read across its fragment", "/p?q=1%26#38;nonce=\u0338MK1", "[REDACTED]"],
    ["a scheme with digits", "tel+090-1234-5678:x%26email=y", "[REDACTED]"],
    ["a word before a colon", "alice:x%26email=y", "[REDACTED]"],
    ["a word before a colon and slashes", "yamada://x%26email=y", "[REDACTED]"],
    ["its fragment, with JSON whose end is not trusted", 'https://x.test/p#MK1{"email":"x"tail', "https://[REDACTED]"],
    ["its query, with a JSON string left open", 'https://x.test/p?q=MK1{"email":"x', "https://[REDACTED]"]
  ])("keeps only the web scheme of a URL that hides a value with no raw end in %s", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  // A part is read four layers deep, as a log reads a query key, and one that still decodes after the fourth goes.
  it.each([
    [
      "a fragment key after a reference, escaped four times",
      "https://e.com/p?x&#38;%25252561ccess_token=MK1&z=1",
      "https://e.com/p?x=#[REDACTED]"
    ],
    [
      "a fragment key after a reference, escaped five times",
      "https://e.com/p?x&#38;%2525252561ccess_token=MK1&z=1",
      "https://[REDACTED]"
    ],
    ["a path segment escaped five times", "https://e.com/p/MK1%2525252541/r", "https://e.com/p/[REDACTED]/r"],
    ["a query value escaped five times", "https://e.com/p?a=MK1%2525252541&b=2", "https://e.com/p?a=[REDACTED]&b=2"],
    ["a number over a slash, escaped four times", "https://e.com/c/090%2525252D1234/5678/r", "https://e.com/[REDACTED]"]
  ])("reads a URL part four layers deep and takes out one escaped deeper: %s", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  // A segment that sets a sensitive key is read anyway: another reading of it can hide a value with no raw end.
  it.each([
    ["a relative URL", "MK1/5%26%25252565mail%3D", "[REDACTED]"],
    ["an absolute URL", "https://x.test/MK1/5%26%25252565mail%3D", "https://[REDACTED]"],
    ["an absolute URL, after a slash", "https://x.test/MK1/%2F%25252565mail=&%25=", "https://x.test/[REDACTED]"]
  ])("hears every reading of a segment that sets a sensitive key four layers deep in %s", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  // Earlier releases show these URLs whole.
  it.each([
    [
      "a path key found at the fifth layer, and what follows it",
      "https://e.com/a/p/access_token%252525253D/MK1/end",
      "https://e.com/a/p/[REDACTED]"
    ],
    [
      "the value of a query key escaped too deep",
      "https://e.com/p?b=2&%25%2525252F%2525252561ccess_token=MK1&c=3",
      "https://e.com/p?b=2&[REDACTED]=[REDACTED]&c=3"
    ]
  ])("takes out %s", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  it("keeps a URL part escaped four times that holds nothing", () => {
    const url = "https://e.com/p/MK1%25252541/r?a=MK2%25252541&b=2#MK3%25252541";
    expect(urlOf(url)).toBe(url);
  });

  // Earlier releases show these paths whole: they read no deeper than this one.
  it.each([
    ["the segment before", "https://e.com/v2/2start%2525252541/details", "https://e.com/v2/[REDACTED]/details"],
    ["both segments beside it", "https://e.com/v2/2start%2525252541/3end", "https://e.com/v2/[REDACTED]/3end"]
  ])("takes out only the segment escaped deeper, though a number could run into it from %s", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  it.each([
    ["a key escaped four times", [["%25252561ccess_token", "MK1"]], [["%25252561ccess_token", "[REDACTED]"]]],
    ["a key escaped five times", [["%2525252561ccess_token", "MK1"]], [["[REDACTED]", "[REDACTED]"]]],
    ["a value escaped five times", [["a", "MK1%2525252541"]], [["a", "[REDACTED]"]]]
  ])("reads a query string four layers deep and takes out one escaped deeper: %s", (_name, query_string, expected) => {
    const result = scrubSentryEvent({ type: undefined, request: { query_string } } as ErrorEvent);
    expect(result?.request?.query_string).toEqual(expected);
  });

  it.each([
    ["a query string value", { query_string: [["a", "/cb?access_token=abc"]] }, { query_string: [["a", "/cb?access_token=[REDACTED]"]] }],
    ["a URL", { url: "https://x.test/cb?access_token=abc&page=2" }, { url: "https://x.test/cb?access_token=[REDACTED]&page=2" }],
    [
      "a URL in a query value",
      { url: "https://x.test/cb?next=%2Fcb%3Faccess_token%3Dabc&page=2" },
      { url: "https://x.test/cb?next=%2Fcb%3Faccess_token%3D%5BREDACTED%5D&page=2" }
    ]
  ])("keeps the rest of %s whose sensitive value ends where its key was read before", (_name, request, expected) => {
    expect(scrubSentryEvent({ type: undefined, request } as ErrorEvent)?.request).toEqual(expected);
  });

  it.each([
    ["ordered pairs", { query_string: [["a", 'MK1{"?phone":"x","n":"MK2"}']] }, { query_string: [["a", "[REDACTED]"]] }]
  ])("takes out the part of %s that hides a JSON value with no raw end", (_name, request, expected) => {
    expect(scrubSentryEvent({ type: undefined, request } as ErrorEvent)?.request).toEqual(expected);
  });

  // An escape that only normalising makes ("%２６", "%㉖", "%＼u0026") is read on the second run of the passes,
  // which hides the value after it to the end of the string: that run tells the filter too.
  it.each([
    ["ordered pairs", { query_string: [["a", "MK1?%㉖email=&/email="]] }, { query_string: [["a", "[REDACTED]"]] }],
    ["ordered pairs, with a key escaped again", { query_string: [["a", "MK1&%２５252561ccess_token=x'b%40c.de"]] }, { query_string: [["a", "[REDACTED]"]] }],
    ["a URL it cannot parse", { url: "MK0&%２６%ZZ=&a%40b.co" }, { url: "[REDACTED]" }],
    ["the authority of a URL", { url: "https://MK0&%２６email=&a%40b.co" }, { url: "https://[REDACTED]" }],
    ["ordered pairs, with a full-width backslash", { query_string: [["a", "MK1?%＼u0026email=&/email="]] }, { query_string: [["a", "[REDACTED]"]] }]
  ])("takes out %s that hides a value to the end on the second run of the passes", (_name, request, expected) => {
    expect(scrubSentryEvent({ type: undefined, request } as ErrorEvent)?.request).toEqual(expected);
  });

  it.each([
    ["a full-width equals sign", "http://x/p?q=1%26#38;nonce＝MK1", "http://x/p?q=1%26#[REDACTED]"],
    ["an escaped full-width equals sign", "http://x/p?a=1%26#38;nonce%EF%BC%9DMK1", "http://x/p?a=1%26#[REDACTED]"],
    ["an escaped equals sign a combining mark joins", "http://x/p?q=1%26#38;nonce%3D%CC%B8MK1", "http://x/p?q=1%26#[REDACTED]"]
  ])("takes out a fragment whose key starts at its hash, after %s", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  it("keeps a long harmless fragment of a relative URL", () => {
    const url = `#${"a".repeat(255)}`;
    expect(urlOf(url)).toBe(url);
  });

  it.each([
    ["an ampersand", "https://x.test/p?a=1#x26;nonce=MK2", "https://x.test/p?a=1#[REDACTED]"]
  ])("takes out a fragment that sets a sensitive key once read after %s: %s", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  it.each([
    ["a relative URL", "0.1.2.3/456789/0.123.123.123/MK1", "[REDACTED]"],
    ["a URL", "https://x.test/0.1.2.3/456789/0.123.123.123/MK1", "https://x.test/[REDACTED]"]
  ])("takes out the whole path of %s when a number runs up to a segment taken out for another", (_name, url, expected) => {
    expect(urlOf(url)).toBe(expected);
  });

  it("redacts an international number with the 00 prefix", () => {
    expect(redactStringExtended("tel 0081-90-1234-5678 end")).toBe("tel [REDACTED_PHONE] end");
  });

  it("keeps the minutes of a time before an IPv4 address that starts with 81", () => {
    expect(redactStringExtended("+09:00 - 81.127.185.214:55727")).toBe("+09:00 - 81.127.185.214:55727");
  });
});

// ── Security regression tests (iter 1 fixes) ─────────────────────────

describe("redactStringExtended — secret / +81 / cookie regression (iter 1 fixes)", () => {
  it("redacts +81 mobile (+81 90 1234 5678)", () => {
    const result = redactStringExtended("error: phone +81 90 1234 5678 invalid");
    expect(result).toContain("[REDACTED_PHONE]");
    expect(result).not.toContain("8190");
    expect(result).not.toContain("12345678");
  });

  it("redacts +81 hyphen landline (+81-75-123-4567)", () => {
    const result = redactStringExtended("contact +81-75-123-4567");
    expect(result).toContain("[REDACTED_PHONE]");
    expect(result).not.toContain("75-123-4567");
  });

  it("redacts +81 compact (+819012345678)", () => {
    const result = redactStringExtended("call +819012345678 now");
    expect(result).toContain("[REDACTED_PHONE]");
    expect(result).not.toContain("819012345678");
  });

  it("redacts Bearer tokens via sanitizeValue delegation", () => {
    const fakeToken = "FAKE.JWT.PLACEHOLDER-NOT-A-REAL-TOKEN";
    const result = redactStringExtended(`Authorization: Bearer ${fakeToken}`);
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain(fakeToken);
  });

  // Use a placeholder body that does not match real key heuristics, and
  // assemble the PEM armor / token fixtures at runtime, so GitGuardian and
  // Semgrep secret scanners don't flag this fixture in source. The redactor
  // receives the exact same strings — it matches structure, not key validity.
  const fakePemBody = "FAKE-PEM-PLACEHOLDER-NOT-A-REAL-KEY-FOR-REDACTION-TEST";
  const pemArmor = (kind: "BEGIN" | "END") => ["-----" + kind, "RSA", "PRIVATE", "KEY-----"].join(" ");
  const fakeSyncToken = ["CPDAlvWDx7QC", "EPDAlvWDx"].join("");

  it.each([
    {
      caseName: "?access_token= query param",
      input: "https://api.example.com/v1?access_token=abc123def456&foo=bar",
      notContain: "abc123def456"
    },
    {
      caseName: "?syncToken= query param",
      input: `https://api.example.com/calendar?syncToken=${fakeSyncToken}`,
      notContain: fakeSyncToken
    },
    {
      caseName: "?channelToken= query param",
      input: "watch url ?channelToken=channel-secret-1234567890",
      notContain: "channel-secret-1234567890"
    },
    {
      caseName: "PEM private key blocks",
      input: `prefix ${pemArmor("BEGIN")}\n${fakePemBody}\n${pemArmor("END")} suffix`,
      notContain: fakePemBody
    }
  ])("redacts $caseName", ({ input, notContain }) => {
    const result = redactStringExtended(input);
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain(notContain);
  });

  it("redacts inline JSON secret values", () => {
    const result = redactStringExtended('{"access_token":"AKIAEXAMPLE12345","other":"safe"}');
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain("AKIAEXAMPLE12345");
  });
});

describe("scrubSentryEvent — request.headers cookie/auth regression (iter 1 fixes)", () => {
  it("redacts request.headers.cookie", () => {
    const event = {
      type: undefined,
      request: {
        headers: {
          cookie: "session=abc123def456; user=jane"
        }
      }
    };
    const result = scrubSentryEvent(event as never);
    expect((result?.request?.headers as Record<string, string>)?.cookie).toBe("[REDACTED]");
  });

  it("redacts request.headers.set-cookie", () => {
    const event = {
      type: undefined,
      request: {
        headers: {
          "set-cookie": "session=xyz789; HttpOnly"
        }
      }
    };
    const result = scrubSentryEvent(event as never);
    expect((result?.request?.headers as Record<string, string>)?.["set-cookie"]).toBe("[REDACTED]");
  });

  it("redacts request.headers.cf-access-jwt-assertion", () => {
    const event = {
      type: undefined,
      request: {
        headers: {
          "cf-access-jwt-assertion": "FAKE.JWT.PLACEHOLDER-NOT-A-REAL-TOKEN"
        }
      }
    };
    const result = scrubSentryEvent(event as never);
    expect(
      (result?.request?.headers as Record<string, string>)?.["cf-access-jwt-assertion"]
    ).toBe("[REDACTED]");
  });
});

// ── calendar_id in Sentry deepScrub (no special bypass) ──────────────
//
// Sentry deepScrub deliberately does NOT honor SERVICE_IDENTIFIER_KEY_PATTERN
// because the captured-context shape is untyped — a nested `calendar_id` key
// holding a customer email would otherwise leak. Google service-domain
// calendar IDs still flow through because EMAIL_PATTERN's exempt domains
// match them; Gmail-shaped primary calendar IDs get redacted to
// [REDACTED_EMAIL] in Sentry events. The typed src/logging.ts flow retains
// the Gmail passthrough — see test/logging.test.ts.
describe("calendar_id under Sentry deepScrub", () => {
  it("preserves Google service-domain calendar IDs via EMAIL_PATTERN exempt list", () => {
    const result = deepScrub("abc123-uuid@group.calendar.google.com", "calendar_id");
    expect(result).toBe("abc123-uuid@group.calendar.google.com");
  });

  it("redacts Gmail-shaped primary calendar IDs to label (no key-based bypass)", () => {
    const result = deepScrub("store.tokyo@gmail.com", "calendar_id");
    expect(result).toBe("[REDACTED_EMAIL]");
  });

  it("redacts Bearer / phone noise inside calendar_id value", () => {
    const result = deepScrub(
      "Bearer eyFake token and phone 0901234567 mixed in",
      "calendar_id"
    );
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain("eyFake");
    expect(result).not.toContain("0901234567");
  });

  it("redacts a customer email put under a nested calendar_id key (PoC fix)", () => {
    // Adversarial scenario: misuse-aware operator places a customer email
    // inside contexts.foo.calendar_id. The Sentry path must redact it.
    const result = deepScrub(
      { nested: { calendar_id: "victim.customer@gmail.com" } },
      "extra"
    ) as { nested: { calendar_id: string } };
    expect(result.nested.calendar_id).toBe("[REDACTED_EMAIL]");
  });
});

// ── ReDoS guard via REDACTOR_INPUT_MAX_LEN ───────────────────────────

describe("ReDoS guard in shared helpers", () => {
  it("redacts long strings within linear-bounded CPU budget", () => {
    const long = "a@" + ".".repeat(50_000) + "1 and 0901234567 trailing";
    const start = Date.now();
    const result = redactStringExtended(long);
    const elapsed = Date.now() - start;
    // Phase 1 slice/recurse bounds regex CPU to first 4096 chars per shared
    // helper. Phase 2 sanitizeValue then truncates the result to 256 chars
    // (downstream MAX_STRING_LENGTH contract). We assert the helper itself
    // doesn't blow up CPU on long pathological input.
    expect(result.length).toBeLessThan(400);
    // Generous wall-clock bound: an exponential regex on 50k chars takes seconds,
    // while parallel-suite scheduling jitter has pushed a linear run past 100ms
    // (observed 106ms/265ms). 500ms still fails on any real ReDoS regression.
    expect(elapsed).toBeLessThan(500);
  });

  it("redacts phone inside the head slice when input exceeds the cap", () => {
    const long = "called 0901234567 back " + "x".repeat(50_000);
    const result = redactStringExtended(long);
    // The phone appears in the first 4096 chars, so it must be redacted.
    expect(result).toContain("[REDACTED_PHONE]");
    expect(result).not.toContain("0901234567");
  });
});
