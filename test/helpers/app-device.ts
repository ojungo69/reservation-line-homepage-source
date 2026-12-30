import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { vi } from "vitest";
import { createApp } from "../../src/app";
import type { WorkerBindings } from "../../src/bindings";
import { DEVICE_PROOF_HEADER } from "../../src/app-api/proof";
import { createAccessJwksFetchMock, createAccessJwtFixture, createAccessSigningKey } from "./admin-access";
import type { SqliteD1Database } from "./sqlite-d1";

const ISSUER = "https://team.example.cloudflareaccess.com";
const AUDIENCE = "app-test-audience";
const accessKey = createAccessSigningKey("app-test-key");
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export const PERSON = "operator@example.invalid";
export const PAIR_CODE = "a-code-from-the-qr";

/** The Access assertion of a service token, as the Worker sees it. */
export const accessToken = (commonName: string, claims: Record<string, unknown> = {}) =>
  createAccessJwtFixture({ issuer: ISSUER, audience: AUDIENCE, keyId: "app-test-key", signingKey: accessKey, claims: { common_name: commonName, sub: "", ...claims } }).token;

export const createDeviceKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x!, "base64url"), Buffer.from(y!, "base64url")]);
  return { privateKey, publicKey: point.toString("base64url") };
};

export const anotherOperator = (db: SqliteD1Database) => {
  const device = createDeviceKey();
  db.sqlite.exec(`
    INSERT INTO admin_users (id, email, access_subject, role) VALUES ('other', 'other@example.invalid', 'other', 'system_admin');
    INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      SELECT 'other', 'other', 'other.access', 'other-token', label, lower(hex(randomblob(32))), pair_expires_at, created_at, updated_at
      FROM app_devices WHERE id = 'device-1'`);
  db.sqlite.prepare("UPDATE app_devices SET public_key = ? WHERE id = 'other'").run(device.publicKey);
  db.sqlite.prepare("UPDATE app_devices SET paired_at = ? WHERE id = 'other'").run(new Date().toISOString());
  return { access: accessToken("other.access"), proof: { key: device.privateKey } };
};

export type ProofParts = { iat?: number; m?: string; u?: string; b?: string; header?: string; key?: KeyObject; der?: boolean };

export const signProof = (privateKey: KeyObject, request: { method: string; url: string; body: string }, parts: ProofParts = {}) => {
  const claims = {
    iat: parts.iat ?? Math.floor(Date.now() / 1000), m: parts.m ?? request.method,
    u: parts.u ?? sha256(request.url), b: parts.b ?? sha256(request.body)
  };
  const input = `${parts.header ?? DEVICE_PROOF_HEADER}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
  const signature = sign("sha256", Buffer.from(input), { key: parts.key ?? privateKey, dsaEncoding: parts.der ? "der" : "ieee-p1363" });
  return `${input}.${signature.toString("base64url")}`;
};

export type SendOptions = { proof?: ProofParts | null; access?: string | null; headers?: Record<string, string>; rawPath?: string; sentBody?: string };

/** A paired phone of one operator, and the Worker it talks to. */
export const createAppFixture = (db: SqliteD1Database, env: Partial<WorkerBindings> = {}) => {
  vi.stubGlobal("fetch", createAccessJwksFetchMock(ISSUER, accessKey.jwk));
  const key = createDeviceKey(), clientId = "device-1.access", now = new Date().toISOString();
  db.sqlite.prepare("INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token) VALUES ('operator', ?, 'operator-sub', 'system_admin', 1, 0)").run(PERSON);
  const addDevice = (id: string, values: { paired?: boolean; code?: string; expiresAt?: string; publicKey?: string } = {}) => {
    db.sqlite.prepare(`
      INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      VALUES (?, 'operator', ?, ?, 'iPhone', ?, ?, ?, ?)
    `).run(id, `${id}.access`, `${id}-token`, sha256(values.code ?? `${id}-code`), values.expiresAt ?? "2099-01-01T00:00:00.000Z", now, now);
    if (values.publicKey) db.sqlite.prepare("UPDATE app_devices SET public_key = ? WHERE id = ?").run(values.publicKey, id);
    if (values.paired) db.sqlite.prepare("UPDATE app_devices SET paired_at = ? WHERE id = ?").run(now, id);
  };
  addDevice("device-1", { paired: true, publicKey: key.publicKey });

  const app = createApp();
  const bindings = { ENVIRONMENT: "staging", ACCESS_TEAM_DOMAIN: ISSUER, ACCESS_AUD: AUDIENCE, DB: db as unknown as D1Database, ...env } as WorkerBindings;
  const send = async (method: string, path: string, body?: unknown, options: SendOptions = {}) => {
    const url = `https://admin.example.invalid/api/admin/app/v1${options.rawPath ?? path}`;
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = { ...options.headers };
    if (options.access !== null) headers["Cf-Access-Jwt-Assertion"] = options.access ?? accessToken(clientId);
    if (options.proof !== null) headers["X-Device-Auth"] = signProof(key.privateKey, { method, url, body: text }, options.proof);
    const response = await app.fetch(
      new Request(url, { method, headers, body: method === "GET" ? undefined : options.sentBody ?? text }), bindings,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    return { status: response.status, headers: response.headers, json: await response.json() as Record<string, unknown> };
  };
  return { send, addDevice, key, app, bindings };
};

type Moment = "before" | "after";

/** The same database, with a hook around everything that is sent to it: to cut a request off, or to act in the middle of one. */
export const watchDatabase = (db: SqliteD1Database, hook: (call: number, when: Moment) => void | Promise<void>) => {
  let calls = 0;
  const around = async <Result>(run: () => Promise<Result>) => {
    const call = calls++;
    await hook(call, "before");
    const result = await run();
    await hook(call, "after");
    return result;
  };
  type Watched = D1PreparedStatement & { inner: D1PreparedStatement };
  const watch = (inner: D1PreparedStatement): Watched => ({
    inner, bind: (...values: unknown[]) => watch(inner.bind(...values)),
    first: () => around(() => inner.first()), all: () => around(() => inner.all()), run: () => around(() => inner.run())
  }) as unknown as Watched;
  return {
    prepare: (sql: string) => watch(db.prepare(sql)),
    batch: (statements: Watched[]) => around(() => db.batch(statements.map((statement) => statement.inner)))
  } as unknown as D1Database;
};
