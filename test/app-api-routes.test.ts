import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAppFixture } from "./helpers/app-device";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import { appApiRoutes } from "../src/app-api/routes";
import { isAppApiEnabled } from "../src/runtime-config";

const asked = vi.hoisted((): string[] => []);
vi.mock("../src/runtime-config", async (original) => {
  const real = await original<typeof import("../src/runtime-config")>();
  return { ...real, isAppApiEnabled: (env: { ENVIRONMENT?: string }, group: Parameters<typeof real.isAppApiEnabled>[1]) => { asked.push(group); return real.isAppApiEnabled(env, group); } };
});

let db: SqliteD1Database;
beforeEach(() => { db = createMigratedSqliteD1(); });
afterEach(() => {
  vi.unstubAllGlobals();
  db.sqlite.close();
});

// Written out, so that adding a route, moving it to another group or opening a group in production is seen in review.
it("has these routes and no other, each in its group, and all but registering a customer are open in production", async () => {
  const phone = createAppFixture(db, { ENVIRONMENT: "production" }), routes: Record<string, string> = {};
  for (const { method, path } of appApiRoutes.routes) {
    asked.length = 0;
    const answer = await phone.send(method, path.replaceAll(/:\w+/g, "x"), method === "GET" ? undefined : {});
    const isOff = answer.status === 404 && answer.json.error === "off";
    routes[`${method} ${path}`] = `${asked[0]} ${isOff ? "off" : "open"}`;
  }
  expect(routes).toEqual({
    "POST /pair": "read open",
    "PUT /device": "read open",
    "GET /desk": "read open",
    "GET /bookings/:id": "read open",
    "POST /customers/search": "read open",
    "GET /customers/:id": "read open",
    "GET /sent/:operation/:key": "read open",
    "POST /customers": "register off",
    "POST /bookings": "answer open",
    "POST /bookings/:id/approve": "answer open",
    "POST /bookings/:id/reject": "answer open",
    "POST /bookings/:id/move": "change open",
    "POST /bookings/:id/cancel": "change open",
    "POST /blocks": "hold open",
    "POST /blocks/:id/cancel": "hold open",
    "POST /blocks/:id/book": "adopt open"
  });
  const { status, json } = await phone.send("GET", "/desk");
  expect({ status, alerts: json.alerts, holds: json.holds, adopts: json.adopts, registers: json.registers }).toEqual({ status: 200, alerts: [expect.objectContaining({ kind: "push" })], holds: true, adopts: true, registers: false });
});

it.each(["local", "staging", "production", undefined])("opens registration only in local and staging (%s)", (ENVIRONMENT) => {
  expect(isAppApiEnabled({ ENVIRONMENT }, "register")).toBe(ENVIRONMENT === "local" || ENVIRONMENT === "staging");
});

// Also written out: the app must be able to ask for permission and the key must be in place before the first notice.
it.each(["local", "staging", "production", undefined])("sends no notices to the app yet (%s)", (ENVIRONMENT) => {
  expect(isAppApiEnabled({ ENVIRONMENT }, "push")).toBe(false);
});
