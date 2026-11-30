import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/sentry-helpers", () => ({
  captureBatchWriteFailure: vi.fn(),
  safeCaptureException: vi.fn()
}));

import { createApp } from "../src/app";
import { sha256Hex } from "../src/admin/settings-common";
import { isAdminMutationRateLimited } from "../src/admin/settings-route-helpers";
import { normalizePhone } from "../src/admin/shared";
import { captureBatchWriteFailure, safeCaptureException } from "../src/sentry-helpers";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
  type AdminRole
} from "./helpers/admin-access";

// specs/010-same-phone-notice: POST /api/admin/customers/phone-match answers which
// existing customer a 新規のお客様 booking with this phone goes to, through the
// create's own resolution. Every number and name here is fictitious.

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "phone-match-aud";
const ADMIN_ID = "phone_match_admin";
const ADMIN_EMAIL = "phone-match@example.com";
const ADMIN_SUB = "access-subject-phone-match";
const SIGNING_KEY = createAccessSigningKey("phone-match-key");
const PHONE = "075-000-1111";
const OTHER_PHONE = "075-000-2222";
const TYPED_NAME = "入力 太郎";
// Monday 10:00 JST: kyoto and osaka are open, and it is after the frozen clock below.
const START_AT = "2026-06-01T01:00:00.000Z";

type Seed = {
  id: string;
  name: string;
  phone?: string;
  blocked?: boolean;
  archived?: boolean;
  mergedInto?: string;
  createdAt?: string;
  reservationStore?: "kyoto" | "osaka";
};

let db: SqliteD1Database;
let token: string;

const env = () => ({ ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, LINE_CHANNEL_ID: "line_channel_admin", DB: db });

const signIn = (role: AdminRole, staffStore?: string) => {
  if (staffStore) {
    db.sqlite
      .prepare(
        `INSERT INTO staff_members (id, store_id, display_name, role, active, updated_at)
         VALUES ('phone_match_staff', ?, 'テスト スタッフ', 'staff', 1, '2026-05-09T00:00:00.000Z')`
      )
      .run(staffStore);
  }
  insertAdminUser(db, {
    id: ADMIN_ID,
    email: ADMIN_EMAIL,
    accessSubject: ADMIN_SUB,
    role,
    staffMemberId: staffStore ? "phone_match_staff" : null
  });
};

const seedCustomer = async (seed: Seed) => {
  const normalized = normalizePhone(seed.phone ?? PHONE)!;
  db.sqlite
    .prepare(
      `INSERT INTO customers (id, display_name, phone_normalized, phone_hash, block_status, archived_at, merged_into_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '2026-05-01T00:00:00.000Z')`
    )
    .run(
      seed.id,
      seed.name,
      normalized,
      await sha256Hex(normalized),
      "active",
      seed.archived ? "2026-05-08T00:00:00.000Z" : null,
      seed.mergedInto ?? null,
      seed.createdAt ?? "2026-05-01T00:00:00.000Z"
    );
  if (seed.reservationStore) {
    const store = seed.reservationStore;
    db.sqlite
      .prepare(
        `INSERT INTO reservations (id, store_id, service_id, customer_id, resource_id, source, status, duration_minutes, idempotency_key, start_at, end_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'admin', 'completed', 60, ?, '2026-04-01T01:00:00Z', '2026-04-01T02:00:00Z', '2026-04-01T01:00:00Z', '2026-04-01T01:00:00Z')`
      )
      .run(`r_${seed.id}`, store, `service_${store}_default_60`, seed.id, `resource_${store}_calendar`, `ik_${seed.id}`);
  }
  // Blocked last: the schema refuses new reservations for a blocked customer.
  if (seed.blocked) db.sqlite.prepare("UPDATE customers SET block_status = 'blocked' WHERE id = ?").run(seed.id);
};

const post = (path: string, body: string) =>
  createApp().request(
    path,
    { method: "POST", body, headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": token } },
    env()
  );

const lookup = (body: unknown, query = "") =>
  post(`/api/admin/customers/phone-match${query}`, typeof body === "string" ? body : JSON.stringify(body));

const createWithPhone = (storeId: string, phone = PHONE) =>
  post(
    "/api/admin/reservations",
    JSON.stringify({
      idempotencyKey: `phone-match-create-${storeId}`,
      source: "phone_admin",
      storeId,
      serviceIds: [`service_${storeId}_default_60`],
      resourceId: `resource_${storeId}_calendar`,
      startAt: START_AT,
      customer: { displayName: TYPED_NAME, displayNameKana: "ニュウリョク タロウ", phone }
    })
  );

const customerOfReservation = (reservationId: string) =>
  (db.sqlite.prepare("SELECT customer_id FROM reservations WHERE id = ?").get(reservationId) as { customer_id: string })
    .customer_id;

const nameOf = (customerId: string) =>
  (db.sqlite.prepare("SELECT display_name FROM customers WHERE id = ?").get(customerId) as { display_name: string })
    .display_name;

// Every table except the two that authentication and the shared admin rate limit
// write on every admin request (admin_users.last_seen_at, rate_limit_events).
const snapshot = () => {
  const tables = db.sqlite
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('admin_users', 'rate_limit_events') ORDER BY name"
    )
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [name, db.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`).all()])
  );
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-05-09T00:00:00.000Z"), toFake: ["Date"] });
  db = createMigratedSqliteD1();
  const access = createAccessJwtFixture({
    issuer: TEAM_DOMAIN,
    audience: ACCESS_AUD,
    keyId: "phone-match-key",
    signingKey: SIGNING_KEY,
    claims: { email: ADMIN_EMAIL, sub: ADMIN_SUB }
  });
  token = access.token;
  vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, access.jwk));
  vi.mocked(safeCaptureException).mockClear();
  vi.mocked(captureBatchWriteFailure).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.sqlite.close();
});

type Scenario = {
  name: string;
  role: AdminRole;
  staffStore?: "kyoto";
  seeds: Seed[];
  reused: { id: string; displayName: string } | null;
  blocked?: boolean;
};

const ACTIVE: Seed = { id: "c_active", name: "既存 花子" };

const scenarios: Scenario[] = [
  { name: "owner・有効なお客様", role: "owner", seeds: [ACTIVE], reused: { id: "c_active", displayName: "既存 花子" } },
  { name: "system_admin・有効なお客様", role: "system_admin", seeds: [ACTIVE], reused: { id: "c_active", displayName: "既存 花子" } },
  {
    name: "staff・自店舗のお客様",
    role: "staff",
    staffStore: "kyoto",
    seeds: [{ id: "c_own", name: "自店 花子", reservationStore: "kyoto" }],
    reused: { id: "c_own", displayName: "自店 花子" }
  },
  {
    name: "staff・他店舗だけのお客様",
    role: "staff",
    staffStore: "kyoto",
    seeds: [{ id: "c_other", name: "他店 花子", reservationStore: "osaka" }],
    reused: null
  },
  {
    // The active other-store row sends the staff branch to the own-store query, whose
    // archived filter is all that keeps the archived own-store row out.
    name: "staff・自店舗のアーカイブ済みのお客様と、他店舗の有効なお客様",
    role: "staff",
    staffStore: "kyoto",
    seeds: [
      { id: "c_own_archived", name: "旧 花子", archived: true, reservationStore: "kyoto" },
      { id: "c_other", name: "他店 花子", reservationStore: "osaka" }
    ],
    reused: null
  },
  {
    name: "owner・アーカイブ済み（ブロックなし）",
    role: "owner",
    seeds: [{ id: "c_archived", name: "旧 花子", archived: true }],
    reused: null
  },
  {
    name: "owner・統合元（統合の印でブロック中）と統合先",
    role: "owner",
    seeds: [
      { id: "c_target", name: "統合先 花子", createdAt: "2026-05-02T00:00:00.000Z" },
      { id: "c_source", name: "統合元 花子", blocked: true, mergedInto: "c_target", createdAt: "2026-05-01T00:00:00.000Z" }
    ],
    reused: { id: "c_target", displayName: "統合先 花子" }
  },
  {
    name: "owner・ブロック中",
    role: "owner",
    seeds: [{ id: "c_blocked", name: "止 花子", blocked: true }],
    reused: null,
    blocked: true
  },
  {
    name: "owner・ブロック中と有効の 2 行",
    role: "owner",
    seeds: [ACTIVE, { id: "c_blocked", name: "止 花子", blocked: true, createdAt: "2026-05-03T00:00:00.000Z" }],
    reused: null,
    blocked: true
  },
  {
    name: "staff・自店舗のお客様と、同じ番号のブロック中の他店舗の行",
    role: "staff",
    staffStore: "kyoto",
    seeds: [
      { id: "c_own", name: "自店 花子", reservationStore: "kyoto" },
      { id: "c_blocked", name: "止 花子", blocked: true, reservationStore: "osaka", createdAt: "2026-05-03T00:00:00.000Z" }
    ],
    reused: null,
    blocked: true
  },
  { name: "owner・該当なし", role: "owner", seeds: [], reused: null }
];

describe("POST /api/admin/customers/phone-match", () => {
  it.each(scenarios)("$name: 照会の答えと、同じ番号で作った予約の入り先が一致する", async (scenario) => {
    signIn(scenario.role, scenario.staffStore);
    for (const seed of scenario.seeds) await seedCustomer(seed);

    const answer = await lookup({ phone: PHONE });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({
      ok: true,
      existingCustomer: scenario.reused ? { displayName: scenario.reused.displayName } : null
    });

    const created = await createWithPhone(scenario.staffStore ?? "kyoto");
    if (scenario.blocked) {
      // Today's create handling, unchanged: a blocked number is refused.
      expect(created.status).toBe(400);
      expect(await created.json()).toEqual({ ok: false, reason: "customer_blocked" });
      return;
    }
    expect(created.status).toBe(201);
    const { reservationId } = (await created.json()) as { reservationId: string };
    const customerId = customerOfReservation(reservationId);
    if (scenario.reused) {
      expect(customerId).toBe(scenario.reused.id);
      // The typed name is not written to the reused customer.
      expect(nameOf(customerId)).toBe(scenario.reused.displayName);
    } else {
      expect(scenario.seeds.map((seed) => seed.id)).not.toContain(customerId);
      expect(nameOf(customerId)).toBe(TYPED_NAME);
    }
  });

  it("ブロック中の番号と登録の無い番号は、状態コードも本文も同じ", async () => {
    signIn("owner");
    await seedCustomer({ id: "c_blocked", name: "止 花子", blocked: true });

    const blocked = await lookup({ phone: PHONE });
    const unknown = await lookup({ phone: OTHER_PHONE });

    expect(blocked.status).toBe(200);
    expect(unknown.status).toBe(200);
    const blockedText = await blocked.text();
    expect(JSON.parse(blockedText)).toEqual({ ok: true, existingCustomer: null });
    expect(blockedText).toBe(await unknown.text());
  });

  it("答えは表示名だけで、保存させない", async () => {
    signIn("owner");
    await seedCustomer(ACTIVE);

    const answer = await lookup({ phone: PHONE });

    expect(answer.headers.get("Cache-Control")).toBe("no-store");
    const body = (await answer.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["existingCustomer", "ok"]);
    expect(Object.keys(body.existingCustomer as object)).toEqual(["displayName"]);
  });

  it("照会は何も書き込まず、電話番号・要約値・名前を出力しない", async () => {
    signIn("owner");
    await seedCustomer(ACTIVE);
    await seedCustomer({ id: "c_blocked", name: "止 花子", phone: OTHER_PHONE, blocked: true });
    const before = snapshot();
    const output = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
      vi.spyOn(console, "debug")
    ];

    const statuses: number[] = [];
    for (const phone of [PHONE, OTHER_PHONE, "075-000-3333", "abc"]) {
      statuses.push((await lookup({ phone })).status);
    }

    // The handler really ran: a match, a blocked number, no match, and an unusable phone.
    expect(statuses).toEqual([200, 200, 200, 400]);

    expect(snapshot()).toEqual(before);
    const printed = JSON.stringify(output.flatMap((spy) => spy.mock.calls));
    // Each number as typed and as normalized, its hash, and both names.
    const phones = [PHONE, OTHER_PHONE, "075-000-3333"];
    const normalized = phones.map((phone) => normalizePhone(phone)!);
    const hashes = await Promise.all(normalized.map((phone) => sha256Hex(phone)));
    const secrets = [...phones, ...normalized, ...hashes, "既存 花子", "止 花子"];
    for (const secret of secrets) expect(printed).not.toContain(secret);
    expect(safeCaptureException).not.toHaveBeenCalled();
  });

  it.each([
    ["電話番号が無い", {}],
    ["電話番号が文字列でない", { phone: 750001111 }],
    ["空白だけ", { phone: "   " }],
    ["33 文字", { phone: "0".repeat(33) }],
    ["読み替えられない形", { phone: "abc-defg" }],
    ["作成が受け付けない形", { phone: "12345678" }],
    ["本文が object でない", [PHONE]]
  ])("%s は 400 invalid_request", async (_label, body) => {
    signIn("owner");
    await seedCustomer({ id: "c_odd", name: "旧番号 花子", phone: "12345678" });

    const answer = await lookup(body);

    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ ok: false, reason: "invalid_request" });
  });

  it("作成が受け付けない形の番号では、お客様の行を読まない", async () => {
    signIn("owner");
    await seedCustomer({ id: "c_odd", name: "旧番号 花子", phone: "12345678" });
    const prepare = vi.spyOn(db, "prepare");

    const answer = await lookup({ phone: "12345678" });

    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ ok: false, reason: "invalid_request" });
    const statements = prepare.mock.calls.map(([sql]) => sql);
    // The request got past authentication, which reads admin_users.
    expect(statements.some((sql) => sql.includes("admin_users"))).toBe(true);
    expect(statements.filter((sql) => /\bFROM customers\b/.test(sql))).toEqual([]);
  });

  it("本文が JSON でなければ 400 invalid_json", async () => {
    signIn("owner");

    const answer = await lookup("{not json");

    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ ok: false, reason: "invalid_json" });
  });

  it("電話番号はクエリから受け取らない", async () => {
    signIn("owner");
    await seedCustomer(ACTIVE);

    const answer = await lookup({}, `?phone=${encodeURIComponent(PHONE)}`);

    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ ok: false, reason: "invalid_request" });
  });

  it("店舗に紐付いていない staff は 403", async () => {
    signIn("staff");
    await seedCustomer(ACTIVE);

    const answer = await lookup({ phone: PHONE });

    expect(answer.status).toBe(403);
    expect(await answer.json()).toEqual({ ok: false, reason: "forbidden" });
  });

  it("管理画面の送信の制限を使い切った後は 429", async () => {
    signIn("owner");
    await seedCustomer(ACTIVE);
    const context = { req: { method: "POST" } } as unknown as Parameters<typeof isAdminMutationRateLimited>[0];
    for (let i = 0; i < 300; i += 1) {
      expect(await isAdminMutationRateLimited(context, db as unknown as D1Database, ADMIN_ID)).toBe(false);
    }

    const answer = await lookup({ phone: PHONE });

    expect(answer.status).toBe(429);
    expect(await answer.json()).toEqual({ ok: false, reason: "rate_limited" });
  });
});
