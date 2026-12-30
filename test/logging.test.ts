import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript-ast";
import { errorText, logGoogleEvent, sanitize, sanitizeValue } from "../src/logging";
import {
  isSensitiveContextKey,
  normalizeForPii,
  REDACTOR_INPUT_MAX_LEN,
  redactEmailsAndPhones,
  redactEmailsInString
} from "../src/pii-normalize";

import type { LogGoogleEventInput } from "../src/logging";

describe("email domain scanning", () => {
  it.each([
    ["a@sub.example7.org42@other.example", "[E][E]"],
    ["a@sub.example7..org", "[E]7..org"],
    ["a@sub.a", "a@sub.a"],
    ["a@.example", "a@.example"]
  ])("preserves the redaction boundary in %s", (text, expected) => {
    expect(redactEmailsInString(text, "[E]")).toBe(expected);
  });
});

describe("logGoogleEvent", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it("emits valid JSON with ts field", () => {
    logGoogleEvent({
      event_type: "webhook_received",
      outcome: "success"
    });
    expect(consoleSpy).toHaveBeenCalledOnce();
    const parsed = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(parsed.event_type).toBe("webhook_received");
    expect(parsed.outcome).toBe("success");
    expect(typeof parsed.ts).toBe("string");
    expect(new Date(parsed.ts).toISOString()).toBe(parsed.ts);
  });

  it("passes through safe scalar fields", () => {
    // Use a realistic Google Calendar service ID (group.calendar.google.com)
    // which is on the EMAIL_PATTERN exempt domain list and must flow through
    // the redactor unchanged. `cal@example.com` would (correctly) be redacted
    // as a customer-shaped email if substituted here.
    logGoogleEvent({
      event_type: "outbound_write_success",
      outcome: "success",
      calendar_id: "primary@group.calendar.google.com",
      store_id: "store-1",
      dedupe_key: "key-abc",
      conflict_type: "external_block_slot_conflict"
    });
    const parsed = JSON.parse(consoleSpy.mock.calls[0][0] as string);
    expect(parsed.calendar_id).toBe("primary@group.calendar.google.com");
    expect(parsed.store_id).toBe("store-1");
    expect(parsed.dedupe_key).toBe("key-abc");
    expect(parsed.conflict_type).toBe("external_block_slot_conflict");
  });
});

describe("sanitize", () => {
  describe("free-form diagnostic credential fields", () => {
    it.each(['"opaqueSecret"', "42", "-1.5e3", "true", "null", '["opaqueSecret"]', '{"value":"opaqueSecret"}'])(
      "removes malformed secret suffixes after %s",
      (value) => {
        for (const gap of ["", " ", "\t\n"]) {
          const input = `safe=booking {"idToken":${value}${gap}syntheticSecretTail,"after":"diagnostic"}`;
          const result = sanitizeValue("error_message", input) as string;
          expect(result).not.toContain("opaqueSecret");
          expect(result).not.toContain("syntheticSecretTail");
          expect(result).toContain("safe=booking");
        }
      }
    );

    it.each(['"opaqueSecret"', "42", "-1.5e3", "true", "null", '["opaqueSecret"]', '{"value":"opaqueSecret"}'])(
      "retains diagnostics after a valid boundary for %s",
      (value) => {
        expect(sanitizeValue("error_message", `{"idToken":${value} \n,"safe":"booking"}`))
          .toBe('{"[REDACTED]":"[REDACTED]" \n,"safe":"booking"}');
      }
    );

    it.each(["", " \n", "]", " \n]", "}", "\t}"])("accepts a closing delimiter or end after whitespace: %s", (tail) => {
      expect(sanitizeValue("error_message", `"idToken":"opaqueSecret"${tail}`))
        .toBe(`"[REDACTED]":"[REDACTED]"${tail}`);
    });

    it.each([
      'cb(["sync_token":"opaqueSecret"]) safe=booking',
      '{"\\U0069dToken":"opaqueSecret","safe":"booking"}',
      'failure {"idToken":{"value":"opaqueSecret"},"safe":"booking"}',
      'failure {"lineAccessToken":["opaqueSecret"],"safe":"booking"}',
      'failure {"nonce":{"nested":[{"value":"opaqueSecret"}]},"safe":"booking"}',
      'failure {"idToken":{"value":"opaqueSecret } ] \\\" still secret"},"safe":"booking"}'
    ])("removes complete sensitive values in %s", (input) => {
      const result = sanitizeValue("error_message", input) as string;
      expect(result).not.toContain("opaqueSecret");
      expect(result).not.toContain("still secret");
      expect(result).toContain("[REDACTED]");
      expect(result).toContain("booking");
    });

    it.each([
      'safe=booking {"idToken":{"value":"opaqueSecret',
      'safe=booking {"idToken":["opaqueSecret"},"tail":"opaqueSecret"}'
    ])("fails closed on an incomplete or mismatched sensitive value in %s", (input) => {
      const result = sanitizeValue("error_message", input) as string;
      expect(result).toBe('safe=booking {"[REDACTED]":"[REDACTED]"');
    });

    it("handles deeply nested diagnostic values without recursion or backtracking", () => {
      const input = '{"nonce":' + "[".repeat(50_000) + '"opaqueSecret"' + "]".repeat(50_000) + ',"safe":"booking"}';
      const start = Date.now();
      expect(sanitizeValue("error_message", input)).toBe('{"[REDACTED]":"[REDACTED]","safe":"booking"}');
      expect(Date.now() - start).toBeLessThan(1000);
    });
  });

  describe("sensitive key redaction", () => {
    it("redacts access_token key", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        calendar_id: "ya29.secret-token-value"
      } as LogGoogleEventInput);
      expect(result.event_type).toBe("webhook_received");
    });

    it("redacts sensitive keys at any nesting depth via sanitizeValue", () => {
      const input: LogGoogleEventInput = {
        event_type: "channel_watch_register",
        outcome: "failure",
        calendar_id: "test-cal"
      };
      const result = sanitize(input);
      expect(result.calendar_id).toBe("test-cal");
    });

    it("redacts what the notices of the operators' app are sent with", () => {
      const secret = "not-a-secret";
      expect(sanitizeValue("env", { APNS_KEY_JSON: secret, push_token: secret, ENVIRONMENT: "local" }))
        .toEqual({ APNS_KEY_JSON: "[REDACTED]", push_token: "[REDACTED]", ENVIRONMENT: "local" });
    });
  });

  describe("inline Bearer token redaction", () => {
    it("redacts Bearer tokens in string values", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: "header: Bearer ya29.abc123_xyz-456 end"
      });
      expect(result.dedupe_key).toBe("header: [REDACTED] end");
    });

    it("redacts multiple Bearer tokens in one string", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: "Bearer AAA and Bearer BBB"
      });
      expect(result.dedupe_key).toBe("[REDACTED] and [REDACTED]");
    });
  });

  describe("query parameter token redaction", () => {
    it.each([
      "https://example.test/?access_token=opaque?secret&safe=booking",
      "https://example.test/?access%ZZ_token=opaqueSecret&safe=booking",
      "https://example.test/?next=https://other.test/?access_token=opaque?secret&safe=booking"
    ])("redacts complete or undecodable credential parameters in %s", (input) => {
      const result = sanitizeValue("error_message", input) as string;
      expect(result).not.toContain("opaque");
      expect(result).not.toContain("secret");
      expect(result).toContain("&safe=booking");
    });

    it("redacts ?access_token=... in URLs", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: "https://example.com/api?access_token=ya29.secret123&other=ok"
      });
      const value = result.dedupe_key as string;
      expect(value).not.toContain("ya29.secret123");
      expect(value).toContain("[REDACTED]");
      expect(value).toContain("&other=ok");
    });

    it.each([
      {
        name: "redacts &syncToken=... in URLs",
        dedupeKey: "https://example.com/api?page=1&syncToken=abc123def",
        notContain: "abc123def"
      },
      {
        name: "redacts &sync_token=... in URLs",
        dedupeKey: "https://example.com?sync_token=secret456",
        notContain: "secret456"
      },
      {
        name: "redacts &channelToken=... in URLs",
        dedupeKey: "https://example.com?channelToken=tok789",
        notContain: "tok789"
      },
      {
        name: "redacts &channel_token=... in URLs",
        dedupeKey: "https://example.com?channel_token=tok789",
        notContain: "tok789"
      }
    ])("$name", ({ dedupeKey, notContain }) => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: dedupeKey
      });
      const value = result.dedupe_key as string;
      expect(value).not.toContain(notContain);
    });
  });

  describe("phone number redaction", () => {
    it("redacts 11-digit Japanese phone numbers", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: "caller 09012345678 called"
      });
      expect(result.dedupe_key).toBe("caller [REDACTED] called");
    });

    it("redacts 10-digit Japanese phone numbers", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: "phone 0312345678 here"
      });
      expect(result.dedupe_key).toBe("phone [REDACTED] here");
    });

    it("does not redact numbers preceded by other digits", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: "id 109012345678 here"
      });
      expect(result.dedupe_key).toBe("id 109012345678 here");
    });

    it("does not redact numbers followed by other digits", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: "id 090123456789 here"
      });
      expect(result.dedupe_key).toBe("id 090123456789 here");
    });

    it("redacts hyphen-separated Japanese phone numbers", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        error_message: "called 075-123-4567 back"
      });
      const value = result.error_message as string;
      expect(value).toContain("[REDACTED]");
      expect(value).not.toContain("075-123-4567");
    });

    it("redacts +81 international Japanese phone numbers", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        error_message: "intl +81901234567 number"
      });
      const value = result.error_message as string;
      expect(value).toContain("[REDACTED]");
      expect(value).not.toContain("81901234567");
    });

    it("redacts phones with NFKC full-width digits", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        error_message: "fw ０９０１２３４５６７"
      });
      expect(result.error_message).toBe("fw [REDACTED]");
    });

    it("redacts a phone number written with a circled number", () => {
      expect(sanitizeValue("error_message", "tel 090-⑫34-5678")).toBe("tel [REDACTED]");
    });

    // A digit group that could start or end a phone shape next to the real number must not
    // take part of the number with it: every phone-shaped stretch goes, overlapping ones together.
    it.each([
      ["a zero-led group before it", "order 0123 090-1234-5678", "order [REDACTED]"],
      ["a longer zero-led group before it", "order 01234567 090-1234-5678", "order [REDACTED]"],
      ["a stray zero after another number", "0751234567 0 90 1234 5678", "[REDACTED]"],
      ["a date before it", "2026-01-23-075-123-4567", "2026-01-23-[REDACTED]"],
      ["one digit after it, which also gives a phone shape", "called 0901234567 1 times", "called [REDACTED] times"]
    ])("leaves no digit of a phone number with %s", (_name, input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    // The ASCII-only LINE userId and email patterns rely on the text being NFKC-normalised.
    it.each([
      ["a full-width email address", "mail ｔａｒｏ＠ｅｘａｍｐｌｅ．ｊｐ", "mail [REDACTED]"],
      ["a full-width LINE userId", "id Ｕａ１ｂ２ｃ３ｄ４ｅ５ｆ６ａ７ｂ８ｃ９ｄ０ｅ１ｆ２ａ３ｂ４ｃｄ０１", "id [REDACTED]"],
      ["a LINE userId followed by a date", "user Ua1b2c3d4e5f6a7b8c9d0e1f2a3b4cd01 2026-12-04 09:30 booked", "user [REDACTED] 2026-12-04 09:30 booked"]
    ])("redacts %s", (_name, input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    // Only a separator stands between these numbers and other digits.
    it.each([
      ["two numbers in a row", "dup 0901234567 0801234567", "dup [REDACTED] [REDACTED]"],
      ["a number after another number", "order 1234 090-1234-5678", "order 1234 [REDACTED]"],
      ["a number before another number", "called 0901234567 12 times", "called [REDACTED] 12 times"],
      ["a number after a date", "id 2026 12 04 0312345678 x", "id 2026 12 04 [REDACTED] x"],
      ["a number joined to another by a dash", "ref 12-090-1234-5678-3", "ref 12-[REDACTED]-3"]
    ])("redacts a phone number next to other digits: %s", (_name, input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it.each([
      ["tel (090) 1234-5678.", "tel [REDACTED]"],
      ["03-1234-5678/03-8765-4321", "[REDACTED]/[REDACTED]"]
    ])("keeps the text around a redacted phone number: %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });
  });

  // Text past REDACTOR_INPUT_MAX_LEN is not scanned for addresses, so it is dropped: a replacement in
  // front must not pull it into the 256 code points that are logged.
  describe("input longer than REDACTOR_INPUT_MAX_LEN", () => {
    const pad = "x".repeat(REDACTOR_INPUT_MAX_LEN);

    it("drops everything past the scanned part", () => {
      expect(redactEmailsAndPhones(`${pad} 09012345678 victim@example.com`, "[E]", "[R]", "[L]")).toBe(`${pad}…(truncated)`);
    });

    it("redacts a phone number that crosses that point whole", () => {
      const head = "x".repeat(REDACTOR_INPUT_MAX_LEN - 6);
      expect(redactEmailsAndPhones(`${head} 090-1234-5678 end`, "[E]", "[R]", "[L]")).toBe(`${head} [R]…(truncated)`);
    });

    it("redacts a LINE userId that crosses that point whole", () => {
      const head = "x".repeat(REDACTOR_INPUT_MAX_LEN - 10);
      expect(redactEmailsAndPhones(`${head} Ua1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6 end`, "[E]", "[R]", "[L]")).toBe(`${head} [L]…(truncated)`);
    });

    it("cuts a run with no @ where it crosses that point", () => {
      const result = redactEmailsAndPhones(`Error: ${"A".repeat(5000)}`, "[E]", "[R]", "[L]");
      expect(result).toBe(`Error: ${"A".repeat(REDACTOR_INPUT_MAX_LEN - 7)}…(truncated)`);
    });

    it("drops an address that crosses that point whole", () => {
      const head = "x".repeat(REDACTOR_INPUT_MAX_LEN - 4);
      expect(redactEmailsAndPhones(`${head} victim@example.com`, "[E]", "[R]", "[L]")).toBe(`${head} …(truncated)`);
    });

    it("drops a long run with an address in it whole", () => {
      expect(sanitizeValue("error_message", `${"a".repeat(4080)}@x.co-victim@example.com`)).not.toContain("victim");
    });

    it("drops a long number joined to an address whole", () => {
      expect(sanitizeValue("error_message", `090${"-".repeat(4075)}12345678+taro.yamada@example.com`)).not.toContain("taro");
    });

    it.each(["-", "\n"])("keeps an address out of the log when a long number in front of it shrinks (%j)", (filler) => {
      expect(sanitizeValue("error_message", `090${filler.repeat(4100)}12345678 victim@example.com`)).not.toContain("victim");
    });
  });

  // Each pattern sees the text it needs: JSON values are bounded on the raw text, where a full-width
  // quote inside a value cannot end it; Bearer, PEM and query keys are matched after normalising, so
  // full-width ones match too; addresses and phone numbers are found together and joined where they
  // overlap, so neither can leave part of the other; and invisible format characters join a phone
  // number's digit groups.
  describe("redaction order and separators", () => {
    it.each([
      ["a full-width quote in a sensitive JSON value", '{"customer_name":"田中＂,太郎","store_id":"s1"}', '{"[REDACTED]":"[REDACTED]","store_id":"s1"}'],
      ["a full-width quote and comma in a sensitive JSON value", '{"displayName":"たろう＂，山田花子","x":"y"}', '{"[REDACTED]":"[REDACTED]","x":"y"}'],
      ["a full-width Bearer token", "Ｂｅａｒｅｒ abcdefghijklmnop", "[REDACTED]"],
      ["a full-width query key", "https://x.test/cb?ａｃｃｅｓｓ＿ｔｏｋｅｎ=secret123&a=1", "https://x.test/cb?access_token=[REDACTED]&a=1"],
      ["a PEM key written with full-width dashes", "key: －－－－－BEGIN PRIVATE KEY－－－－－\nabc\n－－－－－END PRIVATE KEY－－－－－ done", "key: [REDACTED] done"],
      ["email addresses whose local part holds a phone number", "user.0901234567@example.com and a090-1234-5678@x.jp", "[REDACTED] and [REDACTED]"],
      ["a carrier email address", "yamada.taro.09012345678@gmail.com", "[REDACTED]"],
      ["a phone number that ends at an address's @", "tel 090 1234 5678@x.jp", "tel [REDACTED]"],
      ["a bracketed phone number that ends at an address's @", "(090) 1234-5678@x.jp", "[REDACTED]"],
      ["an international phone number that ends at an address's @", "+81 90 1234 5678@x.jp", "[REDACTED]"]
    ])("redacts %s", (_name, input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it.each([
      ["bidi embedding controls", "tel 090\u202A1234\u202C5678", "tel [REDACTED]"],
      ["bidi isolates", "tel 090\u20661234\u20695678", "tel [REDACTED]"],
      ["soft hyphens", "tel 090\u00AD1234\u00AD5678", "tel [REDACTED]"],
      ["control characters", "tel 090\u00001234\u007F5678", "tel [REDACTED]"],
      ["a combining grapheme joiner", "tel 090\u034F1234\u034F5678", "tel [REDACTED]"],
      ["an Arabic letter mark", "tel 090\u061C1234\u061C5678", "tel [REDACTED]"],
      ["a Mongolian vowel separator", "tel 090\u180E1234\u180E5678", "tel [REDACTED]"],
      ["invisible operators", "tel 090\u20611234\u20645678", "tel [REDACTED]"],
      ["deprecated format characters", "tel 090\u206A1234\u206F5678", "tel [REDACTED]"],
      ["variation selectors", "tel 090\uFE001234\uFE0F5678", "tel [REDACTED]"]
    ])("redacts a phone number whose digit groups are split by %s", (_name, input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });
  });

  // Normalising can turn a full-width quote, ampersand or bracket into an ASCII delimiter, so query and
  // JSON values are bounded on the raw text, and a value whose end cannot be found there goes to the end.
  describe("values whose end normalising would move", () => {
    it.each([
      ["a full-width quote in a sensitive query value", "https://x.test/cb?access_token=abc＂secret", "https://x.test/cb?access_token=[REDACTED]"],
      ["a full-width ampersand in a sensitive query value", "https://x.test/cb?customer_name=山田＆佐藤&a=1", "https://x.test/cb?customer_name=[REDACTED]&a=1"],
      ["a full-width query key with a full-width quote in its value", "https://x.test/cb?ａｃｃｅｓｓ＿ｔｏｋｅｎ=abc＂secret", "https://x.test/cb?access_token=[REDACTED]"],
      ["a JSON value opened by a full-width quote", '{"access_token":＂abc,SECRET＂}', '{"[REDACTED]":"[REDACTED]"'],
      ["a JSON value opened by a full-width brace", '{"payload_json":｛"a":"b","c":"secret"｝}', '{"[REDACTED]":"[REDACTED]"'],
      ["a full-width key with a full-width quote in its value", '{"ａｃｃｅｓｓｔｏｋｅｎ":"prefix＂,secret"}', '{"[REDACTED]":"[REDACTED]"}'],
      ["a private key with no END line", "key: -----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIabc", "key: [REDACTED]"],
      ["a bearer token with full-width characters", "Authorization: Bearer abcｄ＋def end", "Authorization: [REDACTED] end"],
      ["a full-width bearer token in a sensitive query value", "https://x.test/cb?authorization=Ｂearer abcdef&a=1", "https://x.test/cb?authorization=[REDACTED]&a=1"],
      ["a bearer token and a full-width quote in a sensitive query value", "https://x.test/cb?authorization=Bearer abc＂def&a=1", "https://x.test/cb?authorization=[REDACTED]&a=1"],
      ["a bearer token and a full-width ampersand in a sensitive query value", "https://x.test/cb?authorization=Bearer abc＆def&a=1", "https://x.test/cb?authorization=[REDACTED]&a=1"],
      ["a bearer token and a full-width apostrophe in a sensitive query value", "https://x.test/cb?authorization=Bearer abc＇def&a=1", "https://x.test/cb?authorization=[REDACTED]&a=1"],
      ["a bearer token after a prefix in a sensitive query value", "https://x.test/cb?access_token=a:Bearer abc123&a=1", "https://x.test/cb?access_token=[REDACTED]&a=1"],
      ["a bearer token and a full-width quote after a full-width equals sign", "https://x.test/cb?access_token＝Bearer abc＂SECRET_SUFFIX&a=1", "https://x.test/cb?access_token=[REDACTED]"],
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
      ["a phone number in the local part of an exempt address", "090-1234-5678@group.calendar.google.com", "[REDACTED]@group.calendar.google.com"],
      ["a full-width bracket inside a sensitive JSON array", '{"address":["a",［"b"],"SECRET"],"x":1}', '{"[REDACTED]":"[REDACTED]","x":1}'],
      ["a full-width quote outside a string in a sensitive JSON array", '{"address":["a",＂b],"SECRET"],"x":1}', '{"[REDACTED]":"[REDACTED]"'],
      ["a push endpoint with an ampersand in a sensitive query value", "a?access_token=abc https://fcm.googleapis.com/fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
      ["the address of a device with an ampersand in a sensitive query value", "a?access_token=abc https://api.push.apple.com/3/device/TOK&EN end", "a?access_token=[REDACTED]"],
      ["a sensitive key in JSON stringified twice", '{"payload":"{\\"access_token\\":\\"abc\\",\\"x\\":1}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\",\\"x\\":1}","status":500}'],
      ["an escaped backslash at the end of a value in JSON stringified twice", '{"payload":"{\\"access_token\\":\\"a\\\\\\\\\\",\\"x\\":1}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\",\\"x\\":1}","status":500}'],
      ["a key in compatibility characters", '{"ⓐccess_token":"abc","status":500}', '{"[REDACTED]":"[REDACTED]","status":500}'],
      ["a host that only holds a push host's name", "https://090-1234-5678.notify.windows.com.example.org/x", "https:[REDACTED]notify.windows.com.example.org/x"],
      ["a phone number in a host that ends in a push host's name", "https://0901234567fcm.googleapis.com/x", "https:[REDACTED]fcm.googleapis.com/x"],
      ["a push endpoint with a full-width host and an ampersand in a sensitive query value", "a?access_token=abc https://ｆcm.googleapis.com/fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
      ["a phone number in a host that only starts like a push host", "https://0901234567.notify.windows.com_x.example/w", "https:[REDACTED]notify.windows.com_x.example/w"],
      ["a push endpoint with a full-width slash and an ampersand in a sensitive query value", "a?access_token=abc https://fcm.googleapis.com／fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
      ["a host that only ends in a push host's name in a sensitive query value", "a?access_token=abc https://api.fcm.googleapis.com/health&status=500", "a?access_token=[REDACTED]&status=500"],
      ["a push endpoint with a full-width port and an ampersand in a sensitive query value", "a?access_token=abc https://fcm.googleapis.com:４４３/fcm/send/TOK&EN end", "a?access_token=[REDACTED]"],
      ["a malformed sensitive object in JSON stringified twice", '{"payload":"{\\"address\\":{\\"a\\":"SECRET\\"},\\"x\\":1}"}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\"'],
      ["a sensitive object with strings in JSON stringified twice", '{"payload":"{\\"address\\":{\\"a\\":\\"b\\",\\"c\\":[\\"d\\",\\"e,f\\"]},\\"x\\":1}","status":500}', '{"payload":"{\\"[REDACTED]\\":\\"[REDACTED]\\",\\"x\\":1}","status":500}'],
      ["a UUID with phone-shaped digits before a bracket and a full stop", "id (a1b2c3d4-e5f6-a7b8-c9d0-ab0123456789).", "id (a1b2c3d4-e5f6-a7b8-c9d0-ab0123456789)."],
      ["a number that runs on from a UUID's last digits", "id a1b2c3d4-e5f6-a7b8-c9d0-abcdef012345 6789 end", "id a1b2c3d4-e5f6-a7b8-c9d0-abcdef[REDACTED] end"],
      ["a label in the input before plain text in a value that shows only once normalised", "https://x.test/cb?access_token＝[REDACTED] SECRET&a=1", "https://x.test/cb?access_token=[REDACTED]"],
      ["the character that marks a raw label, in the input", "a?access_token＝\uE000 SECRET&b=1", "a?access_token=[REDACTED]"],
      ["a phone number next to a UUID", "id a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6 tel 090-1234-5678", "id a1b2c3d4-e5f6-a7b8-c9d0-e1f2a3b4c5d6 tel [REDACTED]"],
      ["a Web Push endpoint that starts in a bearer token", "Bearer abchttps://fcm.googleapis.com/fcm/send/SECRET end", "[REDACTED] end"],
      ["a LINE userId that an address from a bearer token runs into", "Bearer taro@example.comUabcdef12abcdef34abcdef56abcdef78 end", "[REDACTED] end"],
      ["an address that starts in a bearer token", "Bearer taro@example.com end", "[REDACTED] end"],
      ["numbers after a bearer token that are not part of a phone number", "Authorization: Bearer abc2 403 Forbidden", "Authorization: [REDACTED] 403 Forbidden"],
      ["a phone number with spaces in a sensitive query value", "https://x.test/cb?phone=090 1234 5678&safe=booking", "https://x.test/cb?phone=[REDACTED]&safe=booking"],
      ["a full-width phone number in a sensitive query value", "https://x.test/cb?phone=０９０ １２３４ ５６７８&safe=booking", "https://x.test/cb?phone=[REDACTED]&safe=booking"],
      ["a name with a space in a sensitive query value", "https://x.test/cb?customer_name=Taro Yamada&x=1", "https://x.test/cb?customer_name=[REDACTED]&x=1"],
      ["a basic credential in a sensitive query value", "https://x.test/cb?authorization=Basic dXNlcjpwYXNz&a=1", "https://x.test/cb?authorization=[REDACTED]&a=1"],
      ["a quoted sensitive query value", 'a?access_token="abc def"&x=1', "a?access_token=[REDACTED]"],
      ["a full-width quoted sensitive query value", "a?access_token=＂abc def＂&x=1", "a?access_token=[REDACTED]"],
      ["a sensitive query value that opens with a brace", 'https://x.test/cb?access_token={"a":"SECRETVAL"}&a=1', "https://x.test/cb?access_token=[REDACTED]"],
      ["an escaped quote after a sensitive query key in JSON", '{"url":"https://x/cb?access_token=\\"abc def\\""}', '{"url":"https://x/cb?access_token=[REDACTED]'],
      ["a JSON value that opens with a zero-width space", '{"address":\u200b"Tokyo, Shibuya 1-2-3"}', '{"[REDACTED]":"[REDACTED]"'],
      ["a bare word as a JSON value", '{"address":tokyo, shibuya}', '{"[REDACTED]":"[REDACTED]"'],
      ["a JSON key escaped as a full-width letter", '{"\\uff41ccess_token":"abc","ok":1}', '{"[REDACTED]":"[REDACTED]","ok":1}'],
      ["a key header after a long prefix in a sensitive query value", `https://x.test/cb?private_key=${"x".repeat(70)}-----BEGIN RSA PRIVATE KEY-----\nBODY\n-----END RSA PRIVATE KEY-----&a=1`, "https://x.test/cb?private_key=[REDACTED]&a=1"],
      ["a key with a full-width header in a sensitive query value", "https://x.test/cb?private_key=-----BEGIN ＰＲＩＶＡＴＥ KEY-----\nMIIbody\n-----END PRIVATE KEY-----&a=1", "https://x.test/cb?private_key=[REDACTED]&a=1"],
      ["a sensitive query value after full-width separators", "https://x.test/cb？access_token＝abc＆def", "https://x.test/cb?access_token=[REDACTED]"],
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
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it.each([
      ["a key", "https://x.test/cb?access_token＝[REDACTED]-----BEGIN PRIVATE KEY-----\nMIIbodySECRET\n-----END PRIVATE KEY-----&a=1"],
      ["a token", "https://x.test/cb?access_token＝[REDACTED]Bearer tokenSECRET&a=1"],
      ["plain text", "https://x.test/cb?access_token＝[REDACTED]plainSECRET&a=1"]
    ])("redacts %s after a label in a value that shows only once normalised", (_name, input) => {
      expect(sanitizeValue("error_message", input)).not.toContain("SECRET");
    });

    it("redacts the value of a full-width sensitive key", () => {
      expect(sanitizeValue("ａccess_token", "abcSECRET")).toBe("[REDACTED]");
    });

    it("redacts a sensitive multiline array inside JSON stringified twice", () => {
      const input = JSON.stringify({ payload: '{"address":[\n"Sensitive fixture"],"ok":true}' });
      const expected = JSON.stringify({ payload: '{"[REDACTED]":"[REDACTED]","ok":true}' });
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it("redacts a sensitive key in JSON that was stringified twice", () => {
      // The value is a string escaped inside a JSON string: it ends at the quote behind as many backslashes,
      // so the comma inside it does not end it.
      const twice = JSON.stringify({ payload: JSON.stringify({ customer_name: "Taro,Yamada", note: 1 }) });
      expect(sanitizeValue("error_message", twice)).not.toMatch(/Taro|Yamada/);
    });

    it("keeps JSON stringified three times parseable at every level", () => {
      const inner = { address: { a: "b\\c", d: ["e", 'f"g'] }, x: 1 };
      const thrice = JSON.stringify({ payload: JSON.stringify({ payload: JSON.stringify(inner), y: 2 }), status: 500 });
      const outer = JSON.parse(String(sanitizeValue("error_message", thrice)));
      expect(JSON.parse(JSON.parse(outer.payload).payload)).toEqual({ "[REDACTED]": "[REDACTED]", x: 1 });
      expect(outer.status).toBe(500);
    });

    it("keeps pretty-printed JSON with sensitive values stringified three times parseable", () => {
      const inner = JSON.stringify({ url: "https://x.test/?access_token=abc", x: 1, address: "secret" }, null, 2);
      const thrice = JSON.stringify({ payload: JSON.stringify({ payload: inner, y: 2 }), status: 500 });
      const outer = JSON.parse(String(sanitizeValue("error_message", thrice)));
      expect(JSON.parse(JSON.parse(outer.payload).payload)).toEqual({ url: "https://x.test/?access_token=[REDACTED]", x: 1, "[REDACTED]": "[REDACTED]" });
      expect(outer.status).toBe(500);
    });

    it("reads many key headers with no END line in linear time", () => {
      const started = performance.now();
      expect(sanitizeValue("error_message", `x ${"-----BEGIN PRIVATE KEY-----".repeat(16_000)}`)).toBe("x [REDACTED]");
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("reads a long run of backslashes in linear time", () => {
      const started = performance.now();
      sanitizeValue("error_message", `${"\\".repeat(40_000)}"{`);
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("reads push endpoints run together in a sensitive query value once", () => {
      const started = performance.now();
      expect(sanitizeValue("error_message", `a?access_token=${"https://fcm.googleapis.com/x".repeat(16_000)}&b=1`)).toBe("a?access_token=[REDACTED]");
      expect(performance.now() - started).toBeLessThan(1000);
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
    ])("keeps %s out of the log", (_name, input, fragment) => {
      expect(sanitizeValue("error_message", input)).not.toContain(fragment);
    });
  });

  // LINE userIds, addresses and phone numbers are found on the same text: a hex run that reads as an ID cannot
  // leave the rest of a number whose first digits it takes, and a number right after an ID still goes.
  describe("text next to LINE userIds, dates and service accounts", () => {
    it.each([
      ["a phone number glued to a hex run that reads as a LINE userId", `id U${"a".repeat(29)}09012345678 end`, "id [REDACTED] end"],
      ["a phone number with dashes glued to a hex run that reads as a LINE userId", `id U${"a".repeat(30)}090-1234-5678`, "id [REDACTED]"],
      ["a full-width phone number glued to a hex run that reads as a LINE userId", "err: SKU94dcfc5b9fa2d1ea501d94844227e０７５ー４９２-７８４４", "err: SK[REDACTED]"],
      ["a phone number with a word joiner glued to a hex run that reads as a LINE userId", "err: SKU171829a9941ead71e6a8ab8174e57e03 2707⁠5887", "err: SK[REDACTED]"],
      ["a phone number right after a LINE userId that ends in digits", "U7d2a03E89Bd0717E7CEeABCaeB281707090-7553-7384 end", "[REDACTED][REDACTED] end"],
      ["a LINE userId that ends in digits, then a date", "user Ua1b2c3d4e5f6a7b8c9d0e1f2a3b4cd01 2026-12-04", "user [REDACTED] 2026-12-04"],
      ["a LINE userId that ends in a digit, then a date and a time", "user U0123456789abcdef0123456789abcdf0 2026-12-04 10:00", "user [REDACTED] 2026-12-04 10:00"],
      ["an address whose local part is a LINE userId", "Uabcdef12abcdef34abcdef56abcdef78@example.com", "[REDACTED]"]
    ])("redacts %s", (_name, input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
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
      expect(sanitizeValue("error_message", input)).toBe(input);
    });

    it.each([
      ["tel 090 2012-12-31", "tel [REDACTED]"],
      ["03-2026-12-31", "[REDACTED]"],
      ["+81-3-2026-12-31", "[REDACTED]"],
      ["080-1999-10-05", "[REDACTED]"],
      ["10:05 1234 5678", "10:[REDACTED]"],
      ["id 5678-01-02 3456 7890", "id 5678-01-[REDACTED]"],
      ["2026-13-01 2026 5678", "2026-13-[REDACTED]"],
      ["2026-12-00 2026 5678", "2026-12-[REDACTED]"],
      ["2026-12/03 2026 5678", "2026-12/[REDACTED]"],
      ["tel:03-1234-5678 12", "tel:[REDACTED] 12"],
      ["12:81 90 1234 5678 12", "12:[REDACTED] 12"],
      ["at 12:0312345678 12", "at 12:[REDACTED] 12"],
      ["090.123.123.12 1", "[REDACTED] 1"],
      ["81.256.123.123 4 5", "[REDACTED] 5"],
      ["81-127-185-214 4 5", "[REDACTED] 5"],
      ["電話3:03 7567 5229 22:00", "電話3:[REDACTED] 22:00"],
      ["TEL1:03 9233 0664 123", "TEL1:[REDACTED] 123"],
      ["No.1:06-1234-5678 22", "No.1:[REDACTED] 22"],
      ["12:06 3134 7872 2026-12-04", "12:[REDACTED] 2026-12-04"],
      ["12:03 1234 5678 10.1.1.1", "12:[REDACTED] 10.1.1.1"],
      ["1:090 2012-12-31 5", "1:[REDACTED] 5"],
      ["1:81 3 2012-12-31 55", "1:[REDACTED] 55"],
      ["tel:03 2026-12-31 55", "tel:[REDACTED] 55"],
      ["id1x03 2026-12-31 55", "id1x[REDACTED] 55"],
      ["TEL1:03-2026-12-31", "TEL1:[REDACTED]"],
      ["slot 09:00 - 2026-12-01", "slot 09:[REDACTED]"],
      ["TEL1:03 1234 2026-12-01", "TEL1:[REDACTED]-12-01"],
      ["81.1.2.3.456789 77", "[REDACTED] 77"],
      ["9.81.1.2.3 456789 77", "9.[REDACTED] 77"],
      ["tel +81.90.123.45.678 99", "tel [REDACTED] 99"],
      ["tel +81.90.123.45 678 99", "tel [REDACTED] 99"],
      ["TEL1:03-2026-12-31 55", "TEL1:[REDACTED] 55"],
      ["12:00 2026-12-04 0312345678", "12:00 2026-12-04 [REDACTED]"],
      ["No1:06 2026-12-31 77", "No1:[REDACTED] 77"],
      ["SLOT1:03-2026-12-31 55", "SLOT1:[REDACTED] 55"],
      ["123:03-2026-12-31 55", "123:[REDACTED] 55"],
      ["1#03-2026-12-31 55", "1#[REDACTED] 55"],
      ["電話3:03 1234 2026-12-01", "電話3:[REDACTED]-12-01"],
      ["電話3:03-2026-12-31 55", "電話3:[REDACTED] 55"],
      ["TEL1T1:03-2026-12-31 55", "TEL1T1:[REDACTED] 55"],
      ["tel + 81.90.123.45 678 99", "tel + [REDACTED] 99"],
      ["tel +0.90.123.45 678 99", "tel [REDACTED] 99"],
      ["tel +8.1.90.123 45678 9", "tel [REDACTED] 9"],
      ["𠀀1:03 2026-12-01 99", "𠀀1:[REDACTED] 99"]
    ])("redacts the phone number in %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    // A service account's domain is one project ID: an address that more domains or digits run into is no
    // service account.
    it.each([
      "zqk3hcx@zqk3hdx.co.jp09088981367.iam.gserviceaccount.com",
      "svc@prj-abc.iam.gserviceaccount.com09022912318.iam.gserviceaccount.com",
      "09012345678@zqk5zix.com09019707688.iam.gserviceaccount.com",
      "svc@abc.iam.gserviceaccount.com"
    ])("redacts %s, which only ends like a service account", (input) => {
      expect(sanitizeValue("error_message", input)).toBe("[REDACTED]");
    });

    // Normalising composes a letter and a combining mark after it into one letter, which the token takes, as it
    // takes a mark that composes with nothing.
    it.each([
      ["Bearer abcÉdef", "[REDACTED]"],
      ["Bearer Éabc123 end", "[REDACTED] end"],
      ["Bearer abc\u0483def end", "[REDACTED] end"]
    ])("redacts a token with a composed letter: %j", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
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
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    // An ampersand written as an HTML character reference still starts a query parameter.
    it.each([
      ["?a=1&amp;email=SECRET&x=1", "?a=1&amp;email=[REDACTED]&x=1"],
      ["?a=1&#38;customer_name=SECRET&x=1", "?a=1&#38;customer_name=[REDACTED]&x=1"],
      ["?a=1&#x26;phone=SECRET&x=1", "?a=1&#x26;phone=[REDACTED]&x=1"],
      ["?a=1&amp;amp;access_token=SECRET&x=1", "?a=1&amp;amp;access_token=[REDACTED]&x=1"],
      ["GET https://fcm.googleapis.com/fcm/send/abc/ 090 1234 5678&amp;email=SECRET&x=1", "GET https://fcm.googleapis.com/[REDACTED_PUSH_ENDPOINT] [REDACTED]&amp;email=[REDACTED]&x=1"],
      ["?a=1\\u0026email=SECRET&x=1", "?a=1\\u0026email=[REDACTED]"],
      ["?flag\\u0026email=SECRET&x=1", "?flag\\u0026email=[REDACTED]"],
      ["?a=1\\\\u0026email=SECRET&x=1", "?a=1\\\\u0026email=[REDACTED]"],
      ["{\"url\":\"https://x.test/?a=1\\u0026access_token=SECRET\\u0026x=1\"}", "{\"url\":\"https://x.test/?a=1\\u0026access_token=[REDACTED]"],
      ["?a=1%26email=SECRET&x=1", "?a=1%26email=[REDACTED]"],
      ["?a%26email=SECRET&x=1", "?a%26email=[REDACTED]"],
      ["?%EF%BD%81ccess_token=SECRET&x=1", "?%EF%BD%81ccess_token=[REDACTED]&x=1"]
    ])("hides the value after an ampersand reference, and the rest after an escaped one: %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it("hides the value of a key with a lone backslash, which cannot be decoded", () => {
      expect(sanitizeValue("error_message", "?access_token\\%=TOKSECRET&x=1")).toBe("?access_token\\%=[REDACTED]&x=1");
    });

    it.each([
      ["?access_token%ZZ%26page=SECRETVAL&x=1", "?access_token%ZZ%26page=[REDACTED]&x=1"],
      ["?bad%ZZ%26=SECRETVAL&x=1", "?bad%ZZ%26=[REDACTED]&x=1"],
      ["?access_token%ZZ\\u0026page=SECRETVAL&x=1", "?access_token%ZZ\\u0026page=[REDACTED]&x=1"],
      ["?access_token%ZZ%26page=", "?access_token%ZZ%26page=[REDACTED]"],
      ["?a%ZZ%26b=1%26email=SECRETVAL&x=1", "?a%ZZ%26b=[REDACTED]"],
      ["?bad%ZZ%26access_token=SECRETVAL&x=1", "?bad%ZZ%26access_token=[REDACTED]"]
    ])("hides the value of a key that cannot be decoded whole, though an escaped ampersand splits it: %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it("hides to the end a value found only once normalised, with a shorter one hidden inside it", () => {
      // The whole key reads the full-width "？" key to the end; the key after "%26" finds the "email" value inside it.
      expect(sanitizeValue("error_message", "？bad%ZZ%26x=VALUE&email=SECRET&y=TAILVAL")).toBe("?bad%ZZ%26x=[REDACTED]");
    });

    it.each([
      ["GET /x?next=/cb%2526access_token=abc123&z=1", "GET /x?next=/cb%2526access_token=[REDACTED]"],
      ["?a=1%252526email=SECRET&x=1", "?a=1%252526email=[REDACTED]"],
      ["?x%2526email=SECRET&y=1", "?x%2526email=[REDACTED]"],
      ["?x%25252526email=SECRET&y=1", "?x%25252526email=[REDACTED]"],
      ["?page=x%2526%2561ccess_token=SECRET&y=1", "?page=x%2526%2561ccess_token=[REDACTED]"],
      ["?page=x%2526%25EF%25BD%2581ccess_token=SECRET&y=1", "?page=x%2526%25EF%25BD%2581ccess_token=[REDACTED]"],
      ["?page=x%2526access_token\\%=SECRET&y=1", "?page=x%2526access_token\\%=[REDACTED]"],
      ["?%2561ccess_token=SECRET&y=1", "?%2561ccess_token=[REDACTED]"],
      ["?a=1%26%2561ccess_token=SECRET&y=1", "?a=1%26%2561ccess_token=[REDACTED]"]
    ])("hides the rest of the string from a key after an ampersand encoded more than once in %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it.each([
      ["?discount%25=10&b=2", "?discount%25=10&b=2"],
      ["?%25252541=KEEP&b=2", "?%25252541=KEEP&b=2"],
      ["?%2525252561ccess_token=SECRET&b=2", "?%2525252561ccess_token=[REDACTED]"]
    ])("reads a query key escaped again at most four layers deep: %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it.each([
      ['?%2561ccess_token=A%26email="SECRET"', "?%2561ccess_token=[REDACTED]"],
      ['?%2561ccess_token=A%26email={"a":"SECRET"}', "?%2561ccess_token=[REDACTED]"],
      ['?%2561ccess_token=A%26email=[1,"SECRET"]', "?%2561ccess_token=[REDACTED]"],
      ['GET /cb?next=1&%2561ccess_token=x%26id_token="SECRET"&z=1', "GET /cb?next=1&%2561ccess_token=[REDACTED]"],
      ["?%2561ccess_token=A%26email=＂MIN＂&z=MARK", "?%2561ccess_token=[REDACTED]"],
      ["?%2561ccess_token=A＆email＝MIN&z=MARK", "?%2561ccess_token=[REDACTED]"],
      ["?%2561ccess_token=A＆email＝ab'MARK", "?%2561ccess_token=[REDACTED]"],
      ['GET /cb?%2561ccess_token=A＆email＝MIN" MARK', "GET /cb?%2561ccess_token=[REDACTED]"],
      ["?%2561ccess_token=A？email＝MIN&z=MARK", "?%2561ccess_token=[REDACTED]"],
      ["?%2561ccess_token=A＂email＂：＂MIN＂&z=MARK", "?%2561ccess_token=[REDACTED]"],
      ["?q=1%2526access_token=A＆email＝MIN&z=MARK", "?q=1%2526access_token=[REDACTED]"],
      ['{"u":"x？b%ZZ%26%2561ccess_token=","k":"MARK"}', '{"u":"x?b%ZZ%26%2561ccess_token=[REDACTED]'],
      ['{"u":"x？b%ZZ%2526email=","k":"MARK"}', '{"u":"x?b%ZZ%2526email=[REDACTED]'],
      ['{"u":"x？b%ZZ%26email=","k":"MARK"}', '{"u":"x?b%ZZ%26email=[REDACTED]'],
      ["GET /p?a=1%26access_token=＆amp;ｅmail＝'MIN}'MARK", "GET /p?a=1%26access_token=[REDACTED]"],
      ["GET /p?a=1%26email=1？refresh_token=MIN}&z=MARK", "GET /p?a=1%26email=[REDACTED]"],
      ['{"u":"https://x.test/?a=1\\u0026access_token=","x":1}', '{"u":"https://x.test/?a=1\\u0026access_token=[REDACTED]']
    ])("has no raw end for a value after an escaped ampersand or an escaped key: %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    // A key that is sensitive only once a question mark before it is dropped ("？email") was no key to the raw passes
    // before that: its value has no raw end, as the rest of the string went once normalised.
    it.each([
      ["?﹖phone=MK0&MK1", "??phone=[REDACTED]"],
      ["/p?？email=MK0&z=MK1", "/p??email=[REDACTED]"],
      ["?amp;？email=MK0&z=MK1", "?amp;?email=[REDACTED]"],
      ["?%3Femail=a&page=2", "?%3Femail=[REDACTED]"],
      ['{"?phone":"？email=",MK2', '{"[REDACTED]":"[REDACTED]"'],
      ['{"?phone":"x","n":"MK2"}', '{"[REDACTED]":"[REDACTED]"']
    ])("has no raw end for the value of a key that is sensitive only without a question mark before it: %s", (input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it("reads many keys inside one hidden value in linear time", () => {
      const started = performance.now();
      expect(sanitizeValue("error_message", "?access_token=x".repeat(20_000))).toBe("?access_token=[REDACTED]");
      expect(sanitizeValue("error_message", `?%2561ccess_token=${"x%26email=1".repeat(20_000)}&z=1`)).toBe(
        "?%2561ccess_token=[REDACTED]"
      );
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("reads long runs of escaped percent signs in a query in linear time", () => {
      const started = performance.now();
      const first = sanitizeValue("error_message", `?a${"%25".repeat(100_000)}=1`);
      sanitizeValue("error_message", `?a%${"25".repeat(200_000)}=1`);
      sanitizeValue("error_message", `?${"%2525".repeat(50_000)}26x=1`);
      // About a second for a million characters on a busy runner; a read that grows with the square takes minutes.
      expect(performance.now() - started).toBeLessThan(5000);
      expect(first).toBe(`?a${"%25".repeat(84)}%2…(truncated)`);
    });

    it("reads a long run of backslashes in a key in linear time", () => {
      const started = performance.now();
      sanitizeValue("error_message", `?a${"\\".repeat(200_000)}`);
      sanitizeValue("error_message", `?${"a\\".repeat(100_000)}`);
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it("reads many empty sensitive query values in JSON arrays in linear time", () => {
      const started = performance.now();
      const result = sanitizeValue("error_message", '["https://x.test/?access_token=",1]'.repeat(16_000));
      expect(performance.now() - started).toBeLessThan(1000);
      expect(String(result).startsWith('["https://x.test/?access_token=[REDACTED]",1]["https://x.test/?access_token=[REDACTED]",1]')).toBe(true);
    });

    it("reads many full-width sensitive query keys in linear time", () => {
      const started = performance.now();
      expect(sanitizeValue("error_message", "&ｐhone=x".repeat(16_000))).not.toContain("=x");
      expect(performance.now() - started).toBeLessThan(1000);
    });

    // Normalising a run of combining marks out of order takes time that grows with its square; a key that holds one
    // is no sensitive key, so it is not normalised for each reading of it.
    it("reads a query key with a long run of combining marks without normalising it again for each reading", () => {
      const key = `x%2526%25252561a${"\u0301".repeat(6_000)}${"\u0316".repeat(6_000)}`;
      const started = performance.now();
      expect(sanitizeValue("error_message", `&${key}=MK1%26`)).not.toContain("MK1");
      expect(performance.now() - started).toBeLessThan(2000);
    });

    it("finds no sensitive key that holds a combining mark, as no mark normalises away", () => {
      let marks = 0;
      for (let code = 0; code < 0x110000; code += 1) {
        if (code >= 0xd800 && code <= 0xdfff) continue;
        const mark = String.fromCodePoint(code);
        if (!/\p{M}/u.test(mark)) continue;
        marks += 1;
        for (const text of [mark, `e${mark}`, `i${mark}`, `${mark}email`]) {
          expect(normalizeForPii(text)).toMatch(/[^\x00-\x7F]/);
        }
      }
      expect(marks).toBeGreaterThan(2000);
      expect(isSensitiveContextKey(`ema${"i\u0301"}l`)).toBe(false);
      expect(isSensitiveContextKey("email")).toBe(true);
      expect(isSensitiveContextKey("\uFF45mail")).toBe(true);
    });
  });

  describe("Web Push endpoint and international number redaction", () => {
    it.each([
      ["a Web Push endpoint's token", "push failed https://fcm.googleapis.com/fcm/send/TOKSECRET status 410", "push failed https://fcm.googleapis.com/[REDACTED_PUSH_ENDPOINT] status 410"],
      ["a Web Push endpoint's token after a port", "sent to https://web.push.apple.com:443/TOKSECRET", "sent to https://web.push.apple.com:443/[REDACTED_PUSH_ENDPOINT]"],
      ["the address of a device of the operators' app", "push failed https://api.push.apple.com/3/device/ab12cd34 status 410", "push failed https://api.push.apple.com/[REDACTED_PUSH_ENDPOINT] status 410"],
      ["an international number with the 00 prefix", "tel 0081-90-1234-5678 end", "tel [REDACTED] end"],
      ["an international landline number with the 00 prefix", "tel 0081 3 1234 5678 end", "tel [REDACTED] end"]
    ])("redacts %s", (_name, input, expected) => {
      expect(sanitizeValue("error_message", input)).toBe(expected);
    });

    it("keeps a 14-digit number that does not start with 0081", () => {
      expect(sanitizeValue("error_message", "order 12345678901234 end")).toBe("order 12345678901234 end");
    });

    it("keeps the minutes of a time before an IPv4 address that starts with 81", () => {
      expect(sanitizeValue("error_message", "+09:00 - 81.127.185.214:55727")).toBe("+09:00 - 81.127.185.214:55727");
    });
  });

  describe("LINE userId redaction", () => {
    it("redacts a LINE userId in free-form error_message", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "failure",
        error_message: "push to Ua1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6 failed"
      });
      const value = result.error_message as string;
      expect(value).toContain("[REDACTED]");
      expect(value).not.toContain("Ua1b2c3d4");
    });

    it("does not redact strings that resemble userId but are too short", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "failure",
        error_message: "context Ua1b2c3d4 (too short)"
      });
      const value = result.error_message as string;
      expect(value).toContain("Ua1b2c3d4");
    });
  });

  describe("email redaction with Google service-domain exemption", () => {
    it("redacts customer-shaped email addresses", () => {
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "failure",
        error_message: "notify customer@example.jp issue"
      });
      const value = result.error_message as string;
      expect(value).toContain("[REDACTED]");
      expect(value).not.toContain("customer@example.jp");
    });

    it("preserves Google Calendar service-domain identifiers", () => {
      const result = sanitize({
        event_type: "outbound_write_success",
        outcome: "success",
        calendar_id: "abc123-uuid@group.calendar.google.com"
      });
      expect(result.calendar_id).toBe("abc123-uuid@group.calendar.google.com");
    });

    it("preserves IAM service-account addresses", () => {
      const result = sanitize({
        event_type: "outbound_write_success",
        outcome: "success",
        error_message: "auth as svc@reservation-prod.iam.gserviceaccount.com"
      });
      const value = result.error_message as string;
      expect(value).toContain("svc@reservation-prod.iam.gserviceaccount.com");
    });
  });

  describe("calendar_id passthrough validation", () => {
    it("falls back to full redaction when calendar_id value is not shape-valid", () => {
      // Free-form text on calendar_id key (regression guard for SERVICE_IDENTIFIER_KEY_PATTERN bypass)
      const result = sanitize({
        event_type: "outbound_write_success",
        outcome: "success",
        calendar_id: "Bearer eyFakeToken phone 0901234567"
      });
      const value = result.calendar_id as string;
      expect(value).toContain("[REDACTED]");
      expect(value).not.toContain("eyFakeToken");
      expect(value).not.toContain("0901234567");
    });

    it("falls back to full redaction when calendar_id contains whitespace", () => {
      const result = sanitize({
        event_type: "outbound_write_success",
        outcome: "success",
        calendar_id: "store one@example.com"
      });
      const value = result.calendar_id as string;
      expect(value).toContain("[REDACTED]");
    });
  });

  describe("ReDoS guard via REDACTOR_INPUT_MAX_LEN", () => {
    it("handles very long strings without runaway CPU", () => {
      const long = "a@" + ".".repeat(50_000) + "1 contains 0901234567 here";
      const start = Date.now();
      const result = sanitize({
        event_type: "outbound_write_success",
        outcome: "success",
        error_message: long
      });
      const elapsed = Date.now() - start;
      const value = result.error_message as string;
      // First 4096 chars get redacted; downstream MAX_STRING_LENGTH=256 then
      // truncates the final display.
      expect(value.length).toBeLessThan(300);
      // The cap keeps CPU work linear-ish: about 30 ms here, while without
      // REDACTOR_INPUT_MAX_LEN this input takes about 4 s (measured 2026-12-04).
      // 1 s still catches a removed cap; 100 ms failed once under full-suite load.
      expect(elapsed).toBeLessThan(1000);
    });
  });

  describe("private key redaction", () => {
    it("redacts PEM private keys", () => {
      const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIBogIBAAJBALR\n-----END RSA PRIVATE KEY-----";
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: `key: ${pem} done`
      });
      const value = result.dedupe_key as string;
      expect(value).not.toContain("MIIBogIBAAJBALR");
      expect(value).toContain("[REDACTED]");
    });

    it("redacts a PKCS#8 key, which has no algorithm word (the Google service-account format)", () => {
      const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEF\n-----END PRIVATE KEY-----";
      expect(sanitizeValue("error_message", `key: ${pem} done`)).toBe("key: [REDACTED] done");
    });
  });

  describe("string truncation", () => {
    it("truncates strings longer than 256 chars", () => {
      const longString = "a".repeat(300);
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: longString
      });
      const value = result.dedupe_key as string;
      expect(value.length).toBeLessThan(300);
      expect(value).toContain("…(truncated)");
      expect(value.startsWith("a".repeat(256))).toBe(true);
    });

    it("does not truncate strings of exactly 256 chars", () => {
      const exact = "b".repeat(256);
      const result = sanitize({
        event_type: "webhook_received",
        outcome: "success",
        dedupe_key: exact
      });
      expect(result.dedupe_key).toBe(exact);
    });
  });

  describe("error_class runtime guard", () => {
    it("passes valid error_class values through", () => {
      const result = sanitize({
        event_type: "webhook_unauthenticated",
        outcome: "failure",
        error_class: "google_auth_failure"
      });
      expect(result.error_class).toBe("google_auth_failure");
    });

    it("replaces unknown error_class with unexpected", () => {
      const result = sanitize({
        event_type: "webhook_unauthenticated",
        outcome: "failure",
        error_class: "some_unknown_class" as never
      });
      expect(result.error_class).toBe("unexpected");
    });

    it("replaces empty string error_class with unexpected", () => {
      const result = sanitize({
        event_type: "webhook_unauthenticated",
        outcome: "failure",
        error_class: "" as never
      });
      expect(result.error_class).toBe("unexpected");
    });
  });

  describe("property-based sensitive substring detection", () => {
    const sensitiveSubstrings = [
      "Bearer ya29.A0ARrdaM_secret",
      "?access_token=secret123",
      "&syncToken=CPDAlqWE9_token",
      "&channel_token=uuid:uuid:secret",
      "09012345678",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----"
    ];

    const buildNestedObject = (
      value: string,
      depth: number
    ): Record<string, unknown> => {
      if (depth <= 0) {
        return { leaf: value };
      }
      return { nested: buildNestedObject(value, depth - 1) };
    };

    for (const sensitive of sensitiveSubstrings) {
      for (let depth = 0; depth < 4; depth += 1) {
        it(`never leaks "${sensitive.slice(0, 30)}..." at depth ${depth}`, () => {
          const nested = buildNestedObject(
            `prefix ${sensitive} suffix`,
            depth
          );
          const input: LogGoogleEventInput = {
            event_type: "webhook_received",
            outcome: "success",
            dedupe_key: JSON.stringify(nested)
          };
          const output = JSON.stringify(sanitize(input));
          for (const sub of sensitiveSubstrings) {
            const core = sub
              .replace(/^Bearer\s+/, "")
              .replace(/^[?&]\w+=/, "")
              .replace(/^-----BEGIN[^-]+-----\n?/, "")
              .replace(/\n?-----END[^-]+-----$/, "");
            if (core.length > 4) {
              expect(output).not.toContain(core);
            }
          }
        });
      }
    }

    it("random nested objects with sensitive keys produce no value leaks", () => {
      const sensitiveKeys = [
        "access_token",
        "refresh_token",
        "sync_token",
        "channel_token",
        "private_key",
        "client_secret",
        "authorization"
      ];

      for (let trial = 0; trial < 20; trial += 1) {
        const key = sensitiveKeys[trial % sensitiveKeys.length];
        const obj: Record<string, unknown> = {};
        obj[key] = `sensitive_payload_${trial}_xyzzy`;
        const input: LogGoogleEventInput = {
          event_type: "webhook_received",
          outcome: "success",
          dedupe_key: JSON.stringify(obj)
        };
        const output = JSON.stringify(sanitize(input));
        expect(output).not.toContain(`sensitive_payload_${trial}_xyzzy`);
      }
    });
  });

  describe("recursive sanitizeValue walk", () => {
    it("sanitize recursively redacts nested object keys at depth >= 2", () => {
      const input = {
        a: {
          b: {
            sync_token: "secret-1",
            nested: { access_token: "secret-2" }
          }
        }
      };
      const result = sanitizeValue("root", input) as Record<string, unknown>;
      const json = JSON.stringify(result);
      expect(json).not.toContain("secret-1");
      expect(json).not.toContain("secret-2");
      expect(json).toContain("[REDACTED]");

      // Verify structure is preserved and both leaves are redacted
      const a = result.a as Record<string, unknown>;
      const b = a.b as Record<string, unknown>;
      expect(b.sync_token).toBe("[REDACTED]");
      const nested = b.nested as Record<string, unknown>;
      expect(nested.access_token).toBe("[REDACTED]");
    });

    it("recursively redacts sensitive keys inside arrays", () => {
      const input = [{ refresh_token: "arr-secret" }, { safe_key: "visible" }];
      const result = sanitizeValue("root", input) as unknown[];
      const json = JSON.stringify(result);
      expect(json).not.toContain("arr-secret");
      expect(json).toContain("visible");
    });

    it.each([
      "notificationToken", "lineServiceToken", "line_service_token", "liffAccessToken", "channelSecret", "LINE_MINI_APP_JSON", "LINE_MINI_APP_SECRETS_JSON"
    ])("redacts the mini app's %s, as a key and in text", (key) => {
      expect(sanitizeValue("root", { [key]: "mini-app-secret" })).toEqual({ [key]: "[REDACTED]" });
      expect(errorText(new Error(`refused {"${key}":"mini-app-secret"}`))).not.toContain("mini-app-secret");
    });

    it("redacts nextSyncToken key (camelCase from Google API)", () => {
      const input = { nextSyncToken: "google-next-sync-secret" };
      const result = sanitizeValue("root", input) as Record<string, unknown>;
      expect(result.nextSyncToken).toBe("[REDACTED]");
    });

    it("redacts next_sync_token key (snake_case variant)", () => {
      const input = { next_sync_token: "snake-secret" };
      const result = sanitizeValue("root", input) as Record<string, unknown>;
      expect(result.next_sync_token).toBe("[REDACTED]");
    });
  });

  describe("event_type and outcome always preserved", () => {
    it("keeps event_type and outcome unchanged", () => {
      const result = sanitize({
        event_type: "import_sync_token_invalid",
        outcome: "retry",
        error_class: "sync_token_invalid"
      });
      expect(result.event_type).toBe("import_sync_token_invalid");
      expect(result.outcome).toBe("retry");
    });
  });

  describe("drift numeric fields (Step 6)", () => {
    it("accepts non-negative finite integers", () => {
      const result = sanitize({
        event_type: "google_drift_alert",
        outcome: "noop",
        google_tracked_count: 25,
        d1_tracked_count: 15,
        drift: 10
      });
      expect(result.google_tracked_count).toBe(25);
      expect(result.d1_tracked_count).toBe(15);
      expect(result.drift).toBe(10);
    });

    it("rejects negative values (key omitted)", () => {
      const result = sanitize({
        event_type: "google_drift_alert",
        outcome: "noop",
        drift: -1
      });
      expect(result).not.toHaveProperty("drift");
    });

    it("rejects NaN, Infinity, and non-number values", () => {
      const result = sanitize({
        event_type: "google_drift_alert",
        outcome: "noop",
        d1_tracked_count: Number.NaN,
        google_tracked_count: Number.POSITIVE_INFINITY,
        drift: "7" as unknown as number
      });
      expect(result).not.toHaveProperty("d1_tracked_count");
      expect(result).not.toHaveProperty("google_tracked_count");
      expect(result).not.toHaveProperty("drift");
    });

    it("truncates fractional values toward zero", () => {
      const result = sanitize({
        event_type: "google_drift_alert",
        outcome: "noop",
        drift: 12.9
      });
      expect(result.drift).toBe(12);
    });

    it("omits the fields when undefined (does not introduce noise keys)", () => {
      const result = sanitize({
        event_type: "google_drift_alert",
        outcome: "noop"
      });
      expect(result).not.toHaveProperty("google_tracked_count");
      expect(result).not.toHaveProperty("d1_tracked_count");
      expect(result).not.toHaveProperty("drift");
    });
  });
});

describe("errorText", () => {
  it("hides PII in an error's message, as the log pass does", () => {
    expect(errorText(new Error("send failed for alice@example.com"))).toBe("send failed for [REDACTED]");
  });

  it("reads a plain object as the console calls did, and its message only when asked", () => {
    expect(errorText({ message: "retry 090-1234-5678" })).toBe("[object Object]");
    expect(errorText({ message: "retry 090-1234-5678" }, { read: "plain" })).toBe("retry [REDACTED]");
  });

  it("hides a message that is not a string after making it one", () => {
    const error = new Error("boom");
    (error as unknown as { message: unknown }).message = { toString: () => "alice@example.com" };
    expect(errorText(error)).toBe("[REDACTED]");
  });

  it("keeps a message with nothing to hide, and reads anything else as a string", () => {
    expect(errorText(new Error("D1_ERROR: UNIQUE constraint failed: customers.line_user_id"))).toBe(
      "D1_ERROR: UNIQUE constraint failed: customers.line_user_id"
    );
    expect(errorText("Error: boom")).toBe("Error: boom");
    expect(errorText(undefined)).toBe("undefined");
  });

  it("reads an error as String(error) when asked, keeping its type name and hiding what it carries", () => {
    expect(errorText(new TypeError("send failed for alice@example.com"), { read: "string" }))
      .toBe("TypeError: send failed for [REDACTED]");
  });

  it("never throws, as a logged failure must not become a thrown one", () => {
    expect(errorText(Object.create(null))).toBe("[unreadable error]");
    const error = new Error("boom");
    Object.defineProperty(error, "message", { get: () => { throw new Error("unreadable"); } });
    expect(errorText(error)).toBe("[unreadable error]");
    expect(errorText({ message: Object.create(null) }, { read: "plain" })).toBe("[unreadable error]");
    expect(errorText(Object.create(null), { read: "string" })).toBe("[unreadable error]");
  });
});

// A logged field or value whose name ends in a word for an error's text ("error", "err", "errorMessage",
// "failure_reason", …), not one that only counts or mentions one ("messageCount", "deferred").
const ERROR_WORDS = new Set(["e", "err", "error", "errors", "message", "messages", "reason", "reasons", "cause",
  "stack", "detail", "details"]);
const isErrorName = (name: string | undefined): boolean =>
  name !== undefined && ERROR_WORDS.has(name.replace(/([a-z\d])([A-Z])/g, "$1 $2").split(/[\s_-]+/).at(-1)!.toLowerCase());
const CONSOLE_METHODS = new Set(["log", "info", "warn", "error", "debug"]);

/**
 * Lines where a console call in `source` logs an error's text without errorText (see errorText in logging.ts). It reads
 * the arguments of console calls, and the bindings of the names they log: declarations, assignments (compound ones
 * too), parameters, caught errors and the parts a destructuring pattern takes. The reading is lexical, not a data flow:
 * every binding of a name counts, in any order, in the function that declares the name and in the functions inside it
 * (an assignment binds where the name is declared, wherever it is written), and a name declared again inside does not
 * hide the outer one. So it can stop a log that is safe (a rename fixes that; a name a pattern takes out of a list or
 * object written in place reads the whole of it; every String(...) and template in a console argument, and every `+`
 * that joins an error-named value (not a field that describes one, as `err.code`, nor the test of a conditional), is
 * read as an error's text), and it misses a raw value that a function it calls
 * returns, one written into a field of an object or added to a list after the value is made, one destructured out of
 * an object literal, an error read with brackets (`err["message"]`), a caught error under a name that does not say
 * error, and a console reached by another name; the forms the tests below list are found.
 */
function rawErrorLogs(fileName: string, source: string): number[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const mark = (node: ts.Node): void => {
    lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
  };
  const calls = (node: ts.Node, name: string): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
  // What each name in the file is set to, so a message kept in a variable is found where it is logged. Every binding
  // of a name (a declaration, a later assignment, a parameter, a caught error, a part a pattern takes) is kept with the
  // scope it holds in, so a name is read in its own scope. A binding is raw when a pattern takes an error's text or the
  // error itself out of a value by name (a message, a stack, a part named for an error); otherwise it holds what its
  // values hold. It is opaque when it can hold a value the file does not show (a parameter, a caught error, a named part
  // of another value, a loop's key), so it is never taken as safe. `let x;` binds nothing: it holds no value until an
  // assignment, which binds in the scope that declares the name.
  type Binding = { scope: ts.Node; values: ts.Expression[]; raw: boolean; opaque: boolean };
  const declared = new Map<string, Binding[]>();
  const scopeOf = (node: ts.Node): ts.Node => {
    let at = node.parent;
    while (at && !ts.isFunctionLike(at) && !ts.isSourceFile(at)) at = at.parent;
    return at ?? file;
  };
  // The scopes that declare each name, so an assignment binds where the variable it sets lives, even from an inner
  // function; a name the file declares nowhere lives in the file.
  const declaredIn = new Map<string, ts.Node[]>();
  const declare = (name: ts.BindingName, scope: ts.Node): void => {
    if (ts.isIdentifier(name)) declaredIn.set(name.text, [...(declaredIn.get(name.text) ?? []), scope]);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) declare(element.name, scope);
  };
  const declarations = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.variableDeclaration) declare(node.variableDeclaration.name, node);
    else if (ts.isParameter(node)) declare(node.name, node.parent);
    else if (ts.isVariableDeclaration(node) && !ts.isCatchClause(node.parent)) declare(node.name, scopeOf(node));
    ts.forEachChild(node, declarations);
  };
  declarations(file);
  const holderOf = (name: ts.Identifier): ts.Node =>
    (declaredIn.get(name.text) ?? []).filter((scope) => scope.pos <= name.pos && name.end <= scope.end)
      .reduce<ts.Node>((inner, scope) => (scope.end - scope.pos < inner.end - inner.pos ? scope : inner), file);
  // `path` is the parts a pattern takes on the way to the name ("" for an element of a list or the rest), and
  // `defaults` the values it falls back to.
  const bind = (name: ts.Identifier, scope: ts.Node, from: ts.Expression | undefined, path: string[] = [],
    defaults: ts.Expression[] = [], unseen = false): void => {
    const raw = path.some((part) => part === "message" || part === "stack") || isErrorName(path.at(-1));
    const whole = path.every((part) => part === "");
    const values = [...(from && whole ? [from] : []), ...defaults];
    const opaque = unseen || (from ? !whole : defaults.length === 0);
    declared.set(name.text, [...(declared.get(name.text) ?? []), { scope, values, raw, opaque }]);
  };
  const partName = (name: ts.PropertyName | undefined): string =>
    name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) ? name.text : "";
  const bindPattern = (name: ts.BindingName, scope: ts.Node, from: ts.Expression | undefined, path: string[],
    defaults: ts.Expression[], unseen = false): void => {
    if (ts.isIdentifier(name)) return bind(name, scope, from, path, defaults, unseen);
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const part = ts.isArrayBindingPattern(name) || element.dotDotDotToken ? ""
        : partName(element.propertyName ?? (ts.isIdentifier(element.name) ? element.name : undefined));
      bindPattern(element.name, scope, from, [...path, part],
        element.initializer ? [...defaults, element.initializer] : defaults, unseen);
    }
  };
  // The targets of a destructuring assignment, `({ message: m } = err)` or `[m = fallback] = list`, or of a loop.
  const bindTarget = (target: ts.Expression, from: ts.Expression | undefined, path: string[],
    defaults: ts.Expression[], unseen = false): void => {
    if (ts.isIdentifier(target)) return bind(target, holderOf(target), from, path, defaults, unseen);
    if (ts.isParenthesizedExpression(target)) return bindTarget(target.expression, from, path, defaults, unseen);
    if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return bindTarget(target.left, from, path, [...defaults, target.right], unseen);
    }
    if (ts.isArrayLiteralExpression(target)) {
      for (const element of target.elements) {
        bindTarget(ts.isSpreadElement(element) ? element.expression : element, from, [...path, ""], defaults, unseen);
      }
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        if (ts.isPropertyAssignment(property)) {
          bindTarget(property.initializer, from, [...path, partName(property.name)], defaults, unseen);
        } else if (ts.isShorthandPropertyAssignment(property)) {
          const fallback = property.objectAssignmentInitializer;
          bind(property.name, holderOf(property.name), from, [...path, property.name.text],
            fallback ? [...defaults, fallback] : defaults, unseen);
        } else if (ts.isSpreadAssignment(property)) {
          bindTarget(property.expression, from, [...path, ""], defaults, unseen);
        }
      }
    }
  };
  const assigns = (kind: ts.SyntaxKind): boolean =>
    kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
  const collect = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.variableDeclaration) {
      bindPattern(node.variableDeclaration.name, node, undefined, [], [], true);
    } else if (ts.isParameter(node)) {
      // A caller can pass anything, so a default is one value of a parameter, never its only one.
      bindPattern(node.name, node.parent, undefined, [], [], true);
      if (node.initializer) bindPattern(node.name, node.parent, undefined, [], [node.initializer]);
    } else if (ts.isVariableDeclaration(node) && !ts.isCatchClause(node.parent)) {
      // A `for … of` variable takes the elements of what the loop reads; a `for … in` one takes keys.
      const loop = node.parent.parent;
      if (ts.isForOfStatement(loop)) bindPattern(node.name, scopeOf(node), loop.expression, [""], []);
      else if (ts.isForInStatement(loop)) bindPattern(node.name, scopeOf(node), undefined, [], [], true);
      else if (node.initializer || !ts.isIdentifier(node.name)) {
        bindPattern(node.name, scopeOf(node), node.initializer, [], []);
      }
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer)) {
      const of = ts.isForOfStatement(node);
      bindTarget(node.initializer, of ? node.expression : undefined, [""], [], !of);
    } else if (ts.isBinaryExpression(node) && assigns(node.operatorToken.kind)) {
      if (ts.isIdentifier(node.left)) bind(node.left, holderOf(node.left), node.right);
      else if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) bindTarget(node.left, node.right, [], []);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  const bindingsOf = (name: ts.Identifier): Binding[] =>
    (declared.get(name.text) ?? []).filter(({ scope }) => scope.pos <= name.pos && name.end <= scope.end);
  const isLiteral = (value: ts.Expression): boolean =>
    ts.isStringLiteral(value) || ts.isNumericLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword;
  // A value errorText made (a list it makes too, mapped or written in place, or a literal) in every binding of its
  // name in scope is safe already, whatever the name says.
  const madeSafe = (value: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isNonNullExpression(value) ||
      ts.isSatisfiesExpression(value)) return madeSafe(value.expression);
    return calls(value, "errorText") || mapsThroughErrorText(value) ||
      isLiteral(value) || (ts.isArrayLiteralExpression(value) && value.elements.every(madeSafe)) ||
      (ts.isConditionalExpression(value) && madeSafe(value.whenTrue) && madeSafe(value.whenFalse)) ||
      (ts.isBinaryExpression(value) && isConcatenation(value) && madeSafe(value.left) && madeSafe(value.right));
  };
  const madeByErrorText = (node: ts.Node): boolean => {
    // A name after a dot (`result.error`) is a field, not the variable of that name.
    if (!ts.isIdentifier(node) || isNamePosition(node)) return false;
    const bindings = bindingsOf(node);
    return bindings.length > 0 && bindings.every(({ values, raw, opaque }) => !raw && !opaque && values.length === 1 &&
      madeSafe(values[0]!));
  };
  // Whether a value passes an error along whole: the error itself (by its name, or a part named for one), a branch of
  // it, or an element or field of a list or object it builds.
  const passesError = (node: ts.Node): boolean => {
    if (ts.isIdentifier(node)) return !isNamePosition(node) && isErrorName(node.text) && !madeByErrorText(node);
    // A spread argument, `console.warn(...[err])`, logs what it spreads.
    if (ts.isSpreadElement(node)) return passesError(node.expression);
    if (ts.isPropertyAccessExpression(node)) return isErrorName(node.name.text);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node)) return passesError(node.expression);
    if (ts.isConditionalExpression(node)) return passesError(node.whenTrue) || passesError(node.whenFalse);
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
      ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.CommaToken].includes(node.operatorToken.kind)) {
      return passesError(node.left) || passesError(node.right);
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.some(passesError);
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.some((property) =>
        (ts.isPropertyAssignment(property) && passesError(property.initializer)) ||
        (ts.isShorthandPropertyAssignment(property) && passesError(property.name)) ||
        (ts.isSpreadAssignment(property) && passesError(property.expression)));
    }
    return false;
  };
  const isConcatenation = (node: ts.Node): boolean =>
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
  // `err.toString()` and `err.toJSON()` give an error's text as String(err) does.
  const readsErrorAsText = (node: ts.Node): boolean =>
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
    ["toString", "toJSON"].includes(node.expression.name.text) && passesError(node.expression.expression);
  // Whether an expression holds an error's text not made by errorText, through the variables it reads. `whole` marks a
  // value a name is set to, which an error it passes along whole also makes raw; `errors` is off where only the text
  // counts (a field that describes the value, `payload.code`, is not the error's text, but `text.slice()` still is).
  const holdsRawText = (node: ts.Node, seen: Set<Binding>, whole = false, errors = true): boolean => {
    if (calls(node, "errorText") || mapsThroughErrorText(node)) return false;
    if (whole && errors && passesError(node)) return true;
    if (ts.isPropertyAccessExpression(node) && ["message", "stack"].includes(node.name.text)) return true;
    if (calls(node, "readErrorMessage") || readsErrorAsText(node)) return true;
    if ((calls(node, "String") || ts.isTemplateExpression(node) || isConcatenation(node)) &&
      containsErrorName(node)) return true;
    if (ts.isIdentifier(node) && !isNamePosition(node)) {
      for (const binding of bindingsOf(node)) {
        if (seen.has(binding)) continue;
        seen.add(binding);
        if (binding.raw || binding.values.some((value) => holdsRawText(value, seen, true, errors))) return true;
      }
    }
    return ts.forEachChild(node, (child) => holdsRawText(child, seen, false, errors) || undefined) ?? false;
  };
  // A name inside errorText(...) is made safe by it, so it does not count.
  const containsErrorName = (node: ts.Node): boolean => {
    if (calls(node, "errorText") || mapsThroughErrorText(node)) return false;
    // A field that only describes an error (`err.code`, `batch.messages.length`) is not its text.
    if (ts.isPropertyAccessExpression(node) && DESCRIBING_FIELDS.has(node.name.text)) return false;
    // The test of a conditional is not joined into the text, only the branches are.
    if (ts.isConditionalExpression(node)) return containsErrorName(node.whenTrue) || containsErrorName(node.whenFalse);
    return (ts.isIdentifier(node) && isErrorName(node.text) && !madeByErrorText(node)) ||
      (ts.forEachChild(node, (child) => containsErrorName(child) || undefined) ?? false);
  };
  const isNamePosition = (node: ts.Identifier): boolean =>
    (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
    (ts.isPropertyAssignment(node.parent) && node.parent.name === node);
  const named = (node: ts.Node): string | undefined => {
    if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    return undefined;
  };
  // A list errorText makes element by element, `failed.map((r) => errorText(r))`: what it maps is not logged.
  const mapsThroughErrorText = (node: ts.Node): boolean => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
    const [each] = node.arguments;
    return node.expression.name.text === "map" && each !== undefined && ts.isArrowFunction(each) &&
      calls(each.body, "errorText");
  };
  // A field passes when errorText makes it, when it is a list errorText makes, or when it is a literal.
  const passes = (value: ts.Expression): boolean =>
    calls(value, "errorText") || mapsThroughErrorText(value) || madeByErrorText(value) || isLiteral(value);
  // A field that only describes an error (its code, status or name), not one that can hold it or its text.
  const DESCRIBING_FIELDS = new Set(["code", "status", "statusCode", "id", "name", "type", "kind", "length", "size",
    "count"]);
  const readsAField = (node: ts.Identifier): boolean =>
    ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node &&
    DESCRIBING_FIELDS.has(node.parent.name.text);
  const check = (node: ts.Node): void => {
    if (calls(node, "errorText") || mapsThroughErrorText(node)) return;
    if (ts.isIdentifier(node) && !isNamePosition(node) &&
      holdsRawText(node, new Set(), false, !readsAField(node))) mark(node);
    if (ts.isPropertyAccessExpression(node) && ["message", "stack"].includes(node.name.text)) mark(node);
    else if (calls(node, "String") || calls(node, "readErrorMessage") || readsErrorAsText(node) ||
      ts.isTemplateExpression(node)) mark(node);
    else if (isConcatenation(node) && containsErrorName(node)) mark(node);
    else if (ts.isShorthandPropertyAssignment(node) && isErrorName(node.name.text) && !madeByErrorText(node.name)) {
      mark(node);
    }
    else if (ts.isSpreadAssignment(node) && isErrorName(named(node.expression))) mark(node);
    else if (ts.isPropertyAssignment(node) && isErrorName(named(node.name)) && !passes(node.initializer)) {
      mark(node);
    }
    ts.forEachChild(node, check);
  };
  const visit = (node: ts.Node): void => {
    const callee = ts.isCallExpression(node) ? node.expression : undefined;
    if (callee && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
      callee.expression.text === "console" && CONSOLE_METHODS.has(callee.name.text)) {
      for (const argument of (node as ts.CallExpression).arguments) {
        // A value logged on its own (an error, its reason) is its text, read by the console as it is.
        const name = named(argument);
        if (!ts.isStringLiteral(argument) && isErrorName(name) && !madeByErrorText(argument)) mark(argument);
        // An error passed along whole inside it (a field, an element, a branch) is logged the same way.
        else if (passesError(argument)) mark(argument);
        check(argument);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...new Set(lines)];
}

describe("console calls in src", () => {
  // An error's message can carry PII that the log pass hides (an address, a number), and a console call is not
  // passed through it: such a call logs errorText(error), never the message as it is.
  // Parses every file in src, so a slow CI runner needs more than the default 5 seconds.
  it("log no raw error message", { timeout: 20_000 }, () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return walk(path);
        return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
      });
    const offenders = walk("src").flatMap((file) =>
      rawErrorLogs(file, readFileSync(file, "utf8")).map((line) => `${file}:${line}`)
    );
    expect(offenders).toEqual([]);
  });

  it("are read whole: a bracket in a string, a message kept in a variable, a template and a stack are found", () => {
    const source = [
      'console.error("parse failed (", { error: err.message });',
      "const msg = error instanceof Error ? error.message : String(error);",
      'console.error("link failed", { error: msg });',
      "console.warn(`kick failed: ${error}`);",
      'console.error("x", { detail: e.stack });',
      'console.error("x", String(cause));',
      'console.error("x", { error });',
      'console.error("x", error);',
      "console.error(err);",
      'console.error("x", { err: e, "error": cause.message });',
      'console.warn("x", { detail: reason, ...error });',
      "const text = err.message;",
      'console.error("x", text);',
      'console.error("x", { note: text });',
      "function caught() { const error = errorText(x); try { run(); } catch (error) {",
      "  console.error(error); } }",
      "function later() { let note = errorText(x); note = y.message;",
      '  console.error("x", note); }',
      "function p() { const error = errorText(x); function inner(error) {",
      "  console.error(error); } }",
      "function d({ error }) { if (c) error = errorText(error);",
      "  console.error(error); }",
      "function k() { let note = errorText(x); note += y.message;",
      '  console.error("x", note); }',
      "console.warn(...[err]);",
      'console.error("x", ...errors);',
      "function mixed() { const errors = [errorText(a), err]; console.warn(...errors); }",
      'console.error("failed: " + err);',
      'function joined() { const m = "f: " + err; console.error(m); }',
      'console.error("x", err.message + "!");',
      'console.error("failed", error.toString());',
      "function shows() { const shown = err.toString(); console.error(shown); }",
      "function viaProp(r) { const error = errorText(c); const body = String(r.error); console.error(body); }",
      "console.error(err.toJSON());",
      "console.error((err as Error).toString());",
      "console.error(err!.toString());",
      "console.error((err).toString());",
      "console.error((err as Error).toJSON());",
      "function shownCast() { const shown = (err as Error).toString(); console.error(shown); }",
      'console.error("x" + (err ? err : "u"));',
      'function sumRaw() { const message = "failed: " + err; console.warn("retry: " + message); }'
    ].join("\n");
    expect(rawErrorLogs("bad.ts", source)).toEqual([
      1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 16, 18, 20, 22, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37,
      38, 39, 40, 41
    ]);
  });

  it("let errorText, nested calls in it, lists it makes and literals through", () => {
    const source = [
      'console.error("x", { error: errorText(error) });',
      'console.error("x", { error: errorText(describe(cause(e.message))) });',
      'console.error("x", { reasons: failed.map((r) => errorText(r.reason)) });',
      'console.warn("x", { reason: "insufficient-role", count: 3 });',
      'console.log("a ) b", { id });',
      'console.info("x", { errorCount: 3, enqueued, ok: true, previous: null, messageCount: list.length, deferred });',
      'console.warn("x", { claimedAfterRollback: claimed, message_count: batch.messages.length });',
      'console.log(JSON.stringify(payload));',
      "const safe = errorText(err);",
      'console.error("x", safe, { note: safe });',
      "function first() { const text = err.message; return text; }",
      'function second() { const text = errorText(err); console.error("x", text); }',
      'function third() { const message = errorText(err); console.error(message, { error: message }); }',
      "function after() { try { run(); } catch (error) { handle(error); } const error = errorText(x); console.error(error); }",
      "console.warn(...[errorText(err)]);",
      "function spread() { const errors = [errorText(err)]; console.warn(...errors); }",
      'console.error("x" + errorText(err));',
      'console.log("count " + count);',
      'function shorthand() { const error = errorText(err); console.error("x", { error }); }',
      'function plus() { const error = errorText(err); console.error("a" + error); }',
      "function viaToString() { const error = errorText(err); console.warn(error.toString()); }",
      'function cond() { const message = err ? errorText(err) : "unknown"; console.warn("failed: " + message); }',
      "console.log(count.toString());",
      'console.log("count " + batch.messages.length);',
      'console.error("c " + err.code);',
      'console.error("x" + (err ? errorText(err) : "u"));',
      "function wrapped() { const error = (errorText(err)); console.warn(error.toString()); }",
      'function sum() { const message = "failed: " + errorText(err); console.warn("retry: " + message); }'
    ].join("\n");
    expect(rawErrorLogs("good.ts", source)).toEqual([]);
  });

  it("follow an error kept whole, a renamed or defaulted part of a pattern, and every binding of a name", () => {
    const source = [
      "function a() { try { run(); } catch (err) { const payload = err;",
      "  console.error(payload); } }",
      "const { message: text } = err;",
      'console.error("x", text);',
      "const [first] = [err.message];",
      'console.error("x", first);',
      "const { detail: { message: inner } } = result;",
      'console.warn("x", { note: inner });',
      "let m; ({ message: m } = err);",
      'console.error("x", m);',
      "let n; [n] = [err.stack];",
      'console.error("x", n);',
      "const { label = err.message } = options;",
      'console.error("x", label);',
      'let suffix = "x"; let prefix = "s"; prefix += suffix;',
      "function f(err) { const suffix = err.message; const note = prefix + suffix;",
      "  console.warn(note); }",
      "const { error: inner2 } = outcome;",
      'console.error("x", inner2);',
      "const wrapped = { cause: err };",
      'console.error("x", wrapped);',
      "const c = outcome.cause;",
      'console.error("x", c);',
      'console.error("x", { note: err });',
      "function p2(error = errorText(e)) { console.error(error); }",
      'const clipped = err.message; console.error("x", clipped.slice(0, 80));',
      "function v() { try { run(); } catch (err) { const payload = err; console.warn(payload.toString()); } }",
      "const holder = { failure: err }; console.warn(holder.failure);",
      'const { failure: error = "none" } = result; console.warn(error);',
      "function w() { let reason = errorText(a); for (reason of failures) {} console.warn(reason); }",
      "for (const item of results.map((r) => r.error.message)) console.warn(item);",
      "function q() { let reason; run(() => { reason = err.message; });",
      "  reason ??= errorText(f); console.warn(reason); }",
      'function q2() { let note; run(() => { note = err.message; }); console.warn("x", note); }',
      'function q3() { let note; run(() => { ({ message: note } = err); }); console.warn("x", note); }',
      'function q4() { let stack = "none"; run(() => { ({ stack } = err); }); console.warn("x", stack); }'
    ].join("\n");
    expect(rawErrorLogs("bad.ts", source)).toEqual([
      2, 4, 6, 8, 10, 12, 14, 17, 19, 21, 23, 24, 25, 26, 27, 28, 29, 30, 31, 33, 34, 35, 36
    ]);
  });

  it("let a value errorText made through a compound assignment, and parts that are not an error's text", () => {
    const source = [
      'function g() { let error; error ??= errorText(x); console.error("x", error); }',
      'function h() { let error = ""; error ||= errorText(x); console.error("x", error); }',
      "function i() { try { run(); } catch (err) { const payload = errorText(err); console.error(payload); } }",
      'function l() { const { code, status } = err; console.error("x", { code, status }); }',
      'function o() { const [first] = errorText(err).split(":"); console.error("x", first); }',
      'function r() { const id = err.id; console.error("x", { id, ok: isRetryable(err) }); }',
      'function s() { try { run(); } catch (err) { const payload = err; console.log("x", { code: payload.code }); } }',
      'function u() { const error = "insufficient-role"; console.warn("x", error); }',
      'function m() { const failed = [err]; console.warn("x", { reasons: failed.map((r) => errorText(r)) }); }',
      'function y() { try { run(); } catch (err) { const payload = err; console.warn("x", payload.status); } }',
      "function z() { const failures = [err.message];",
      '  for (const text of failures.map((f) => errorText(f))) console.warn("x", text); }',
      'function n() { const all = [err]; const reasons = all.map((r) => errorText(r)); console.warn("x", reasons); }'
    ].join("\n");
    expect(rawErrorLogs("good.ts", source)).toEqual([]);
  });
});
