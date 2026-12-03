import { describe, expect, it } from "vitest";
import { stringMatchesSomePattern } from "@sentry/core";
import { buildSentryOptions } from "../src/index";
import type { WorkerBindings } from "../src/bindings";

// @sentry/cloudflare's fetch integration adds `sentry-trace` and `baggage` to an
// outgoing request when tracePropagationTargets is undefined, or when the URL matches
// one of its patterns. Baggage carries the DSN public key, the org id and the
// environment, and every outgoing request of this Worker goes to a third party.
describe("Sentry trace propagation", () => {
  const options = buildSentryOptions({
    SENTRY_DSN: "https://publickey@o0.ingest.sentry.io/0",
    ENVIRONMENT: "production"
  } as WorkerBindings);

  it.each([
    "https://www.googleapis.com/calendar/v3/calendars/primary/events",
    "https://oauth2.googleapis.com/token",
    "https://api.line.me/v2/bot/message/push",
    "https://minimodel.jp/api/v1/salontool/accounts",
    "https://api.github.com/repos/example/example/issues"
  ])("does not attach trace headers to %s", (url) => {
    expect(options.tracePropagationTargets).toBeDefined();
    expect(stringMatchesSomePattern(url, options.tracePropagationTargets)).toBe(false);
  });
});
