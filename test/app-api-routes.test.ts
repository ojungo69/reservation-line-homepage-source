import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAppFixture } from "./helpers/app-device";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import { appApiRoutes } from "../src/app-api/routes";
import { isAppApiEnabled } from "../src/runtime-config";

const asked = vi.hoisted((): string[] => []);
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (env: { ENVIRONMENT?: string }, group: "read" | "answer" | "change") => { asked.push(group); return real.isAppApiEnabled(env, group); } };
});

let db: SqliteD1Database;
beforeEach(() => { db = createMigratedSqliteD1(); });
afterEach(() => {
  vi.unstubAllGlobals();
  db.sqlite.close();
});

// Written out, so that adding a route or moving it to another group is seen in review.
it("has these routes and no other, each in its group, and none of them is open in production", async () => {
  const phone = createAppFixture(db, { ENVIRONMENT: "production" }), routes: Record<string, string> = {};
  for (const { method, path } of appApiRoutes.routes) {
    asked.length = 0;
    const answer = await phone.send(method, path.replaceAll(/:\w+/g, "x"), method === "GET" ? undefined : {});
    expect([path, answer.status, answer.json]).toEqual([path, 404, { ok: false, error: "off" }]);
    routes[`${method} ${path}`] = asked.join();
  }
  expect(routes).toEqual({
    "POST /pair": "read",
    "PUT /device": "read",
    "GET /desk": "read",
    "GET /bookings/:id": "read",
    "POST /customers/search": "read",
    "GET /customers/:id": "read",
    "GET /sent/:operation/:key": "read",
    "POST /bookings": "answer",
    "POST /bookings/:id/approve": "answer",
    "POST /bookings/:id/reject": "answer",
    "POST /bookings/:id/move": "change",
    "POST /bookings/:id/cancel": "change"
  });
});

// Also written out: the app must be able to ask for permission and the key must be in place before the first notice.
it.each(["local", "staging", "production", undefined])("sends no notices to the app yet (%s)", (ENVIRONMENT) => {
  expect(isAppApiEnabled({ ENVIRONMENT }, "push")).toBe(false);
});
