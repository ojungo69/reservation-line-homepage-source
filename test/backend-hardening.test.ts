import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { getCached } from "../src/cache/kv-cache";
import { statusForAdminRescheduleReservationResult } from "../src/routes/shared";
import { createMigratedSqliteD1 } from "./helpers/sqlite-d1";

describe("public catalog and D1 sessions", () => {
  it.each(["read", "write"] as const)("serves D1 data when the KV %s fails", async (operation) => {
    const db = createMigratedSqliteD1();
    const get = vi.fn(async () => {
      if (operation === "read") throw new Error("KV unavailable");
      return null;
    });
    const put = vi.fn(async () => {
      if (operation === "write") throw new Error("KV PUT 429");
    });
    try {
      const response = await createApp().request("/api/public/reservation-options", {}, {
        DB: db,
        CACHE: { get, put }
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        stores: expect.arrayContaining([expect.objectContaining({ id: "kyoto" })])
      });
      expect(put).toHaveBeenCalledWith("all-stores", expect.any(String), { expirationTtl: 60 });
    } finally {
      db.sqlite.close();
    }
  });

  it("keeps cache hits, null results, and source failures distinct", async () => {
    const get = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(null);
    const put = vi.fn();
    const kv = { get, put } as unknown as KVNamespace;
    const fetcher = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("D1 down"));
    await expect(getCached(kv, "catalog", fetcher)).resolves.toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    await expect(getCached(kv, "catalog", fetcher)).resolves.toBeNull();
    await expect(getCached(kv, "catalog", fetcher)).rejects.toThrow("D1 down");
    expect(put).not.toHaveBeenCalled();
    await expect(getCached(undefined, "catalog", async () => 42)).resolves.toBe(42);
  });

  it("bypasses stale KV for a bookmarked catalog read and returns the session bookmark", async () => {
    const db = createMigratedSqliteD1();
    const prepare = vi.fn(db.prepare.bind(db));
    const withSession = vi.fn(() => ({ prepare, getBookmark: () => "result-bookmark" }));
    const get = vi.fn(async () => ({ stores: [], services: [], resources: [], businessHours: [] }));
    const put = vi.fn();
    try {
      const response = await createApp().request("/api/public/reservation-options", {
        headers: { "x-d1-bookmark": "request-bookmark" }
      }, {
        DB: { withSession },
        CACHE: { get, put },
        D1_SESSION_ENABLED: "true"
      });
      expect(response.status).toBe(200);
      expect(withSession).toHaveBeenCalledWith("request-bookmark");
      expect(prepare).toHaveBeenCalledTimes(4);
      expect(response.headers.get("x-d1-bookmark")).toBe("result-bookmark");
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        stores: expect.arrayContaining([expect.objectContaining({ id: "kyoto" })])
      });
      expect(get).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
    } finally {
      db.sqlite.close();
    }
  });

  it.each([
    { headers: {}, sessionsEnabled: "true" },
    { headers: { "x-d1-bookmark": "x".repeat(4097) }, sessionsEnabled: "true" },
    { headers: { "x-d1-bookmark": "request-bookmark" }, sessionsEnabled: "false" }
  ])("serves the cached catalog when there is no client-bookmarked D1 session (%#)", async ({
    headers, sessionsEnabled
  }) => {
    const prepare = vi.fn();
    const withSession = vi.fn(() => ({ prepare, getBookmark: () => null }));
    const stores = [{ id: "cached-store" }];
    const get = vi.fn(async () => ({ stores, services: [], resources: [], businessHours: [] }));
    const response = await createApp().request("/api/public/reservation-options", {
      headers: new Headers(headers as Record<string, string>)
    }, {
      DB: { prepare, withSession },
      CACHE: { get },
      D1_SESSION_ENABLED: sessionsEnabled
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, stores });
    expect(get).toHaveBeenCalledWith("all-stores", "json");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("reads availability through a primary-first session even with a client bookmark", async () => {
    const db = createMigratedSqliteD1();
    const prepare = vi.fn(db.prepare.bind(db));
    const withSession = vi.fn(() => ({ prepare, getBookmark: () => "primary-bookmark" }));
    vi.useFakeTimers({ now: new Date("2026-05-31T00:00:00.000Z"), toFake: ["Date"] });
    try {
      const response = await createApp().request(
        "/api/public/availability?storeId=kyoto&serviceId=service_kyoto_default_60&resourceId=resource_kyoto_calendar&date=2026-06-01",
        { headers: { "x-d1-bookmark": "client-bookmark" } },
        { DB: { withSession }, D1_SESSION_ENABLED: "true" }
      );
      expect(response.status).toBe(200);
      expect(withSession).toHaveBeenCalledWith("first-primary");
      expect(prepare).toHaveBeenCalled();
      expect(response.headers.get("x-d1-bookmark")).toBe("primary-bookmark");
      await expect(response.json()).resolves.toMatchObject({ ok: true, availabilityStatus: "ready" });
    } finally {
      vi.useRealTimers();
      db.sqlite.close();
    }
  });
});

it("maps legacy admin reschedule access denials to HTTP 403", () => {
  expect(statusForAdminRescheduleReservationResult({ ok: false, reason: "forbidden" })).toBe(403);
});
