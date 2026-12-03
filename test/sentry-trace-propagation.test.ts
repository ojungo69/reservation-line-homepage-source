import { describe, expect, it } from "vitest";
import { buildSentryOptions } from "../src/index";
import type { WorkerBindings } from "../src/bindings";

// @sentry/cloudflare's fetch integration adds `sentry-trace` and `baggage` to every
// outgoing request when tracePropagationTargets is undefined, and to none when it is
// an empty list. Baggage carries the DSN public key, the org id and the environment,
// and every outgoing request of this Worker goes to a third party.
describe("Sentry trace propagation", () => {
  it("attaches trace headers to no outgoing request", () => {
    const options = buildSentryOptions({
      SENTRY_DSN: "https://publickey@o0.ingest.sentry.io/0",
      ENVIRONMENT: "production"
    } as WorkerBindings);
    expect(options.tracePropagationTargets).toEqual([]);
  });
});
