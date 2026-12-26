import { onlineManager } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const showErrorToast = vi.hoisted(() => vi.fn());
vi.mock("./error-messages", () => ({ showErrorToast }));

import { queryClient } from "./query-client";
import { ApiError } from "./api-client";
import { retryUnlessNotFound } from "./query-retry";

describe("queryClient", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("uses the admin app's shared query defaults", () => {
    expect(queryClient.getDefaultOptions().queries).toMatchObject({
      staleTime: 30_000,
      retry: retryUnlessNotFound,
      refetchOnWindowFocus: false,
    });
  });

  it("retries a failed read once, but never deterministic 400/401/403/404 responses", () => {
    for (const status of [400, 401, 403, 404]) {
      expect(retryUnlessNotFound(0, new ApiError(status, { error: "settled" }))).toBe(false);
    }
    expect(retryUnlessNotFound(0, new ApiError(500, null))).toBe(true);
    expect(retryUnlessNotFound(1, new ApiError(500, null))).toBe(false);
    expect(retryUnlessNotFound(0, new TypeError("Failed to fetch"))).toBe(true);
    expect(retryUnlessNotFound(1, new TypeError("Failed to fetch"))).toBe(false);
  });

  it("globally reports a mutation error when the mutation has no handler", async () => {
    const error = new Error("save failed");
    const mutation = queryClient.getMutationCache().build(queryClient, {
      mutationFn: async () => {
        throw error;
      },
    });

    await expect(mutation.execute(undefined)).rejects.toBe(error);
    expect(showErrorToast).toHaveBeenCalledWith(error);
  });

  it("fails a write made offline at once, rather than keeping it for later", async () => {
    onlineManager.setOnline(false);
    try {
      const mutation = queryClient.getMutationCache().build(queryClient, {
        mutationFn: async () => {
          throw new TypeError("Failed to fetch");
        },
      });
      await expect(mutation.execute(undefined)).rejects.toThrow("Failed to fetch");
      expect(showErrorToast).toHaveBeenCalledOnce();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("does not double-toast when a mutation supplies its own error handler", async () => {
    const error = new Error("save failed");
    const onError = vi.fn();
    const mutation = queryClient.getMutationCache().build(queryClient, {
      mutationFn: async () => {
        throw error;
      },
      onError,
    });

    await expect(mutation.execute(undefined)).rejects.toBe(error);
    expect(onError).toHaveBeenCalledWith(
      error,
      undefined,
      undefined,
      expect.any(Object),
    );
    expect(showErrorToast).not.toHaveBeenCalled();
  });
});
