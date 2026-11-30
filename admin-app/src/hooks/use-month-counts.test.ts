import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestQueryClient } from "@/test-utils/query-client";
import { monthCountsQuery } from "./use-month-counts";

describe("monthCountsQuery", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("cancelling a month's read aborts its request", async () => {
    let sent: AbortSignal | null | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        sent = init?.signal;
        return new Promise(() => {});
      }),
    );
    const client = createTestQueryClient();
    const options = monthCountsQuery({ from: "2026-11-30", to: "2026-12-27" }, null);
    void client.prefetchQuery(options);
    await vi.waitFor(() => expect(sent).toBeDefined());
    expect(sent?.aborted).toBe(false);
    await client.cancelQueries({ queryKey: options.queryKey, exact: true });
    expect(sent?.aborted).toBe(true);
  });
});
