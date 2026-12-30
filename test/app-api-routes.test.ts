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
it("has only these routes, each in its group and with its production setting", async () => {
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
    "POST /customers/:id/edit": "profile off",
    "POST /customers/:id/withdraw": "profile off",
    "POST /bookings": "answer open",
    "POST /bookings/:id/approve": "answer open",
    "POST /bookings/:id/reject": "answer open",
    "POST /bookings/:id/move": "change open",
    "POST /bookings/:id/revise": "edit off",
    "POST /bookings/:id/cancel": "change open",
    "POST /blocks": "hold open",
    "POST /blocks/:id/revise": "edit off",
    "POST /blocks/:id/cancel": "hold open",
    "POST /blocks/:id/book": "adopt open"
  });
  expect(await phone.send("GET", "/desk")).toMatchObject({
    status: 200, json: { alerts: [{ kind: "push" }], holds: true, adopts: true, registers: false, edits: false, profiles: false }
  });
});

it.each(["local", "staging", "production", "preview", undefined])("opens registration, edits and profile changes only in local and staging (%s)", (ENVIRONMENT) => {
  const open = ENVIRONMENT === "local" || ENVIRONMENT === "staging";
  expect(isAppApiEnabled({ ENVIRONMENT }, "register")).toBe(open);
  expect(isAppApiEnabled({ ENVIRONMENT }, "edit")).toBe(open);
  expect(isAppApiEnabled({ ENVIRONMENT }, "profile")).toBe(open);
});

it.each(["local", "staging"])("offers profile changes only with a device signature (%s)", async (ENVIRONMENT) => {
  const phone = createAppFixture(db, { ENVIRONMENT });
  expect(await phone.send("GET", "/desk")).toMatchObject({ status: 200, json: { edits: true, profiles: true } });
  for (const action of ["edit", "withdraw"]) {
    expect(await phone.send("POST", `/customers/x/${action}`, {}, { proof: null })).toMatchObject({ status: 401, json: { error: "device" } });
  }
});

// Also written out: the app must be able to ask for permission and the key must be in place before the first notice.
it.each(["local", "staging", "production", undefined])("sends no notices to the app yet (%s)", (ENVIRONMENT) => {
  expect(isAppApiEnabled({ ENVIRONMENT }, "push")).toBe(false);
});
