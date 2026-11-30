import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/query-client";
import { retryUnlessNotFound } from "@/lib/query-retry";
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

  it("a 404 is not retried, however the read is started", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "feature_disabled" }), { status: 404, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: retryUnlessNotFound } } });
    await client.prefetchQuery(monthCountsQuery({ from: "2026-11-30", to: "2026-12-27" }, null));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
