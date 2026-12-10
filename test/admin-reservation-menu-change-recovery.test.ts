import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import {
  createAccessJwksFetchMock,
  createAccessJwtFixture,
  createAccessSigningKey,
  insertAdminUser,
  type AdminRole,
} from "./helpers/admin-access";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Replay, key conflicts, the result check and the loss of authorization or of the batch
// (specs/011, T038 and T039; research D15 and D16; ADR 0001 invariants). The model is
// admin-reschedule-commit.test.ts.

const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const ACCESS_AUD = "admin-menu-change-recovery-aud";
const CONTRACT = "reservation-menu-change-v1";
const RESERVATION = "menu-recovery-reservation";
const OTHER_RESERVATION = "menu-recovery-other-reservation";
const CUSTOMER = "menu-recovery-customer";
const RESOURCE = "resource_kyoto_calendar";
const START = "2026-12-21T01:00:00.000Z"; // Monday 10:00 in Asia/Tokyo
const OLD_END = "2026-12-21T02:05:00.000Z";
const KEY = createAccessSigningKey("menu-recovery-key");
const OWNER = "menu-recovery-owner";

const CUT = "svc_menu_cut_60";
const COLOR = "svc_menu_color_90";
const TRIM = "svc_menu_trim_60";
const SHORT = "svc_menu_short_30";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const makeKey = (previewFingerprint: string) => `menu-v1:${randomUUID()}:${sha256(previewFingerprint)}`;

const pause = () => {
  let release!: () => void;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, wait: async () => { enter(); await released; } };
};

type RequestOptions = { token?: string; reservationId?: string };

const expectError = async (response: Response, status: number, reason: string) => {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toMatchObject({ ok: false, reason });
};

type Saved = {
  ok: true;
  replayed: boolean;
  operationId: string;
  change: { beforeVersion: number; appliedVersion: number };
  reservation: { version: number; serviceIds: string[] };
  effects: { calendar: { jobId: string; status?: string } };
};

const readSuccess = async (response: Response) => {
  expect(response.status).toBe(200);
  return await response.json() as Saved;
};

describe("admin reservation menu change recovery", () => {
  let db: SqliteD1Database;
  let ownerToken: string;

  const seedActor = (id: string, role: AdminRole = "owner", staffMemberId?: string) => {
    const email = `${id}@example.com`;
    const sub = `${id}-subject`;
    insertAdminUser(db, { id, email, accessSubject: sub, role, staffMemberId });
    return createAccessJwtFixture({
      issuer: TEAM_DOMAIN, audience: ACCESS_AUD, keyId: KEY.jwk.kid, signingKey: KEY,
      claims: { email, sub, exp: Date.parse("2026-12-10T00:00:00Z") / 1000 },
    }).token;
  };

  const post = (endpoint: "preview" | "commit" | "commit?mode=check", body: unknown, {
    token = ownerToken, reservationId = RESERVATION,
  }: RequestOptions = {}) => createApp().request(
    `/api/admin/reservations/${reservationId}/menu-change/${endpoint}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": token },
      body: JSON.stringify(body),
    },
    { DB: db, ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, ACCESS_AUD, ENVIRONMENT: "staging" },
  );

  const confirm = async (serviceIds: string[], expectedVersion = 3, options?: RequestOptions) => {
    const preview = await post("preview", { contractVersion: CONTRACT, expectedVersion, serviceIds }, options);
    expect(preview.status).toBe(200);
    const { previewFingerprint } = await preview.json() as { previewFingerprint: string };
    return {
      contractVersion: CONTRACT, expectedVersion, serviceIds, previewFingerprint,
      idempotencyKey: makeKey(previewFingerprint),
    };
  };

  // Everything a menu change may write, so "nothing written" is one comparison.
  const domainState = () => Object.fromEntries([
    ["reservations", "rowid"], ["reservation_services", "reservation_id, display_order"], ["slot_locks", "rowid"],
    ["customer_time_locks", "rowid"], ["slot_lock_history", "rowid"], ["audit_logs", "rowid"],
    ["calendar_sync_jobs", "rowid"], ["notification_jobs", "rowid"],
  ].map(([table, order]) => [table, db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()]));

  const operations = () => db.sqlite.prepare("SELECT * FROM reservation_menu_change_operations ORDER BY rowid").all();

  const holdNextBatch = () => {
    const batch = db.batch.bind(db);
    const held = pause();
    let waited = false;
    // The read batches of the checks pass; the save's batch is the one with the audit mark (it follows the claim).
    vi.spyOn(db, "batch").mockImplementation(async (statements) => {
      const writes = statements.some((statement) => (statement as unknown as { sql: string }).sql.includes("INSERT INTO audit_logs"));
      if (writes && !waited) { waited = true; await held.wait(); }
      return batch(statements);
    });
    return held;
  };

  // Holds the first statement whose text matches, just before it runs (the same device as 008's test).
  const holdNextStatement = (matches: (sql: string) => boolean) => {
    const prepare = db.prepare.bind(db);
    const held = pause();
    let intercepted = false;
    // Run inside a batch, the same statement waits for the batch. Patched now: a caller reads db.batch before it binds.
    const batchHeld = new Set<D1PreparedStatement>();
    const batch = db.batch.bind(db);
    db.batch = async (statements) => {
      if (statements.some((statement) => batchHeld.has(statement))) await held.wait();
      return batch(statements);
    };
    db.prepare = (sql) => {
      const statement = prepare(sql);
      if (intercepted || !matches(sql)) return statement;
      intercepted = true;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        const bound = bind(...values);
        const run = bound.run.bind(bound);
        bound.run = async <T>() => { await held.wait(); return run<T>(); };
        const all = bound.all.bind(bound);
        bound.all = async <T>() => { await held.wait(); return all<T>(); };
        batchHeld.add(bound);
        return bound;
      };
      return statement;
    };
    return held;
  };
  // The menus read inside the checks: the reservation and the key's row were read just before.
  const holdMenuRead = () => holdNextStatement((sql) => sql.includes("FROM reservation_services WHERE reservation_id"));
  const holdOperationInsert = () =>
    holdNextStatement((sql) => sql.includes("INSERT INTO reservation_menu_change_operations"));
  const holdOperationNotApplied = () => holdNextStatement((sql) =>
    sql.includes("UPDATE reservation_menu_change_operations") && sql.includes("'not_applied'"));

  // The first lookup of this actor's row for the key comes back empty although the row exists: the commit it belongs to
  // landed after the lookup (contracts §3 step 4). Only that read lies; the data stays as it is.
  const missNextOperationLookup = () => {
    const prepare = db.prepare.bind(db);
    const state = { used: false };
    db.prepare = (sql) => {
      const statement = prepare(sql);
      if (state.used || !sql.includes("FROM reservation_menu_change_operations WHERE actor_id")) return statement;
      state.used = true;
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        const bound = bind(...values);
        bound.first = async <T>() => null as T | null;
        return bound;
      };
      return statement;
    };
    return state;
  };

  const insertExternalBlock = (startAt: string, endAt: string) => db.sqlite.prepare(`
    INSERT INTO external_blocks (id, store_id, resource_id, source, status, start_at, end_at, title_snapshot)
    VALUES ('menu-recovery-block', 'kyoto', ?, 'admin_block', 'active', ?, ?, 'Private appointment')
  `).run(RESOURCE, startAt, endAt);

  // The store-reference trigger would refuse a move that leaves the menus and the seat behind.
  const moveReservationToOsaka = () => {
    db.sqlite.exec("DROP TRIGGER trg_reservations_store_reference_update");
    db.sqlite.prepare("UPDATE reservations SET store_id = 'osaka' WHERE id = ?").run(RESERVATION);
  };

  const moveStaff = (id: string) =>
    db.sqlite.prepare("UPDATE admin_users SET staff_member_id = 'staff_owner_osaka' WHERE id = ?").run(id);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
    db = createMigratedSqliteD1();
    ownerToken = seedActor(OWNER);
    vi.stubGlobal("fetch", createAccessJwksFetchMock(TEAM_DOMAIN, KEY.jwk));

    const insertService = db.sqlite.prepare(
      "INSERT INTO services (id, store_id, name, duration_minutes) VALUES (?, 'kyoto', ?, ?)"
    );
    insertService.run(CUT, "カット", 60);
    insertService.run(COLOR, "カラー", 90);
    insertService.run(TRIM, "トリム", 60);
    insertService.run(SHORT, "ショート", 30);

    db.sqlite.exec(`
      INSERT INTO customers (id, display_name, phone_normalized, phone_hash, block_status)
        VALUES ('${CUSTOMER}', 'Menu Recovery Customer', '0750000004', 'menu-recovery-phone', 'active');
      INSERT INTO line_identities (id, customer_id, channel_id, line_user_id)
        VALUES ('menu-recovery-line', '${CUSTOMER}', 'menu-recovery-channel', 'menu-recovery-line-user');
    `);
    // A confirmed 65-minute reservation (60-minute menu plus the 5-minute turnover): 13 slots from 10:00.
    for (const [id, offsetDays] of [[RESERVATION, 0], [OTHER_RESERVATION, 1]] as const) {
      const startAt = new Date(Date.parse(START) + offsetDays * 86_400_000).toISOString();
      const endAt = new Date(Date.parse(OLD_END) + offsetDays * 86_400_000).toISOString();
      db.sqlite.prepare(`
        INSERT INTO reservations (
          id, store_id, service_id, customer_id, resource_id, line_identity_id, source, status,
          start_at, end_at, duration_minutes, created_by, updated_by,
          idempotency_key, google_sync_state, version, updated_at
        ) VALUES (?, 'kyoto', ?, ?, ?, 'menu-recovery-line', 'admin', 'confirmed', ?, ?, 65, 'fixture', 'fixture',
          ?, 'synced', 3, '2026-12-01 00:00:00')
      `).run(id, CUT, CUSTOMER, RESOURCE, startAt, endAt, `${id}-fixture`);
      db.sqlite.prepare(`
        INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
        VALUES (?, ?, 0, 'カット', 60)
      `).run(id, CUT);
      for (let slot = 0; slot < 13; slot += 1) {
        const slotAt = new Date(Date.parse(startAt) + slot * 5 * 60_000).toISOString();
        db.sqlite.prepare(`
          INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status)
          VALUES (?, 'kyoto', ?, ?, 'reservation', ?, 'confirmed')
        `).run(`${id}-slot-${slot}`, RESOURCE, slotAt, id);
        db.sqlite.prepare(`
          INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status, phone_hash)
          VALUES (?, ?, ?, 'reservation', ?, 'confirmed', 'menu-recovery-phone')
        `).run(`${id}-customer-slot-${slot}`, CUSTOMER, slotAt, id);
      }
    }
  });

  afterEach(() => {
    db.sqlite.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("replay of the same key", () => {
    it("answers a saved change again without writing: the version rose once, one Google job, one audit row", async () => {
      const request = await confirm([COLOR]);
      const saved = await readSuccess(await post("commit", request));
      const before = domainState();
      const savedOperations = operations();

      const replay = await readSuccess(await post("commit", request));

      expect(replay).toMatchObject({
        replayed: true, operationId: saved.operationId, change: saved.change, reservation: saved.reservation,
        effects: { calendar: { jobId: saved.effects.calendar.jobId } },
      });
      expect(replay.change).toMatchObject({ beforeVersion: 3, appliedVersion: 4 });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
      expect(db.sqlite.prepare("SELECT version FROM reservations WHERE id = ?").get(RESERVATION)).toEqual({ version: 4 });
      expect(before.calendar_sync_jobs).toHaveLength(1);
      expect(before.audit_logs).toHaveLength(1);
    });

    it("keeps the original change but shows the reservation and the Google job as they are now", async () => {
      const first = await confirm([COLOR]);
      const saved = await readSuccess(await post("commit", first));
      db.sqlite.prepare("UPDATE calendar_sync_jobs SET status = 'retryable' WHERE id = ?").run(saved.effects.calendar.jobId);
      const later = await confirm([SHORT], 4);
      await readSuccess(await post("commit", later));
      const before = domainState();

      const replay = await readSuccess(await post("commit", first));

      expect(replay).toMatchObject({
        replayed: true,
        change: saved.change,
        reservation: { version: 5, serviceIds: [SHORT] },
        effects: { calendar: { jobId: saved.effects.calendar.jobId, status: "retryable" } },
      });
      expect(domainState()).toEqual(before);
    });
  });

  describe("a key that does not belong to the request", () => {
    it.each([
      ["another version", (request: Record<string, unknown>) => ({ ...request, expectedVersion: 2 })],
      ["other menus", (request: Record<string, unknown>) => ({ ...request, serviceIds: [SHORT] })],
      ["another preview fingerprint", (request: Record<string, unknown>) => ({ ...request, previewFingerprint: "b".repeat(64) })],
    ])("answers idempotency_conflict for the saved key with %s", async (_name, change) => {
      const request = await confirm([COLOR]);
      await readSuccess(await post("commit", request));
      const before = domainState();
      const savedOperations = operations();

      for (const endpoint of ["commit", "commit?mode=check"] as const) {
        await expectError(await post(endpoint, change(request)), 409, "idempotency_conflict");
      }
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it("answers idempotency_conflict for the saved key on another reservation", async () => {
      const request = await confirm([COLOR]);
      await readSuccess(await post("commit", request));
      const before = domainState();
      const savedOperations = operations();

      for (const endpoint of ["commit", "commit?mode=check"] as const) {
        await expectError(await post(endpoint, request, { reservationId: OTHER_RESERVATION }), 409, "idempotency_conflict");
      }
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it("answers idempotency_conflict for a new key whose last part is not the preview fingerprint's SHA-256, and writes nothing", async () => {
      const request = await confirm([COLOR]);
      const wrongKey = { ...request, idempotencyKey: `menu-v1:${randomUUID()}:${"0".repeat(64)}` };
      const before = domainState();

      for (const endpoint of ["commit", "commit?mode=check"] as const) {
        await expectError(await post(endpoint, wrongKey), 409, "idempotency_conflict");
      }
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual([]);
    });
  });

  describe("a commit still in progress", () => {
    it("answers idempotency_in_progress or idempotency_conflict from the started row and leaves it alone", async () => {
      const request = await confirm([COLOR]);
      const before = domainState();
      const held = holdNextBatch();
      const original = post("commit", request);
      try {
        await held.entered;
        const started = operations();
        expect(started).toEqual([expect.objectContaining({ status: "started", reservation_id: RESERVATION })]);

        await expectError(await post("commit", request), 409, "idempotency_in_progress");
        await expectError(await post("commit", { ...request, serviceIds: [SHORT] }), 409, "idempotency_conflict");
        await expectError(await post("commit", request, { reservationId: OTHER_RESERVATION }), 409, "idempotency_conflict");
        expect(domainState()).toEqual(before);
        expect(operations()).toEqual(started);
      } finally {
        held.release();
      }

      const saved = await readSuccess(await original);
      expect(await readSuccess(await post("commit", request))).toMatchObject({ replayed: true, operationId: saved.operationId });
      expect(operations()).toEqual([expect.objectContaining({ status: "succeeded", applied_version: 4 })]);
    });
  });

  describe("the result check (?mode=check)", () => {
    it("settles a key with no row as not applied, and the same key then writes nothing", async () => {
      const request = await confirm([COLOR]);
      const before = domainState();

      await expectError(await post("commit?mode=check", request), 409, "operation_not_applied");
      const settled = operations();
      expect(settled).toEqual([expect.objectContaining({
        status: "not_applied", actor_id: OWNER, reservation_id: RESERVATION,
        idempotency_key: request.idempotencyKey, applied_version: null,
      })]);

      await expectError(await post("commit", request), 409, "operation_not_applied");
      await expectError(await post("commit?mode=check", request), 409, "operation_not_applied");
      expect(operations()).toEqual(settled);
      expect(domainState()).toEqual(before);
    });

    it("replays a saved change and writes nothing", async () => {
      const request = await confirm([COLOR]);
      const saved = await readSuccess(await post("commit", request));
      const before = domainState();
      const savedOperations = operations();

      expect(await readSuccess(await post("commit?mode=check", request)))
        .toMatchObject({ replayed: true, operationId: saved.operationId, change: saved.change });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it("settles a started row as not applied between the claim and the batch: the late batch writes nothing", async () => {
      const request = await confirm([COLOR]);
      const before = domainState();
      const held = holdNextBatch();
      const commit = post("commit", request);
      try {
        await held.entered;
        expect(operations()).toEqual([expect.objectContaining({ status: "started" })]);
        await expectError(await post("commit?mode=check", request), 409, "operation_not_applied");
        expect(operations()).toEqual([expect.objectContaining({ status: "not_applied", applied_version: null })]);
      } finally {
        held.release();
      }

      await expectError(await commit, 409, "operation_not_applied");
      expect(operations()).toEqual([expect.objectContaining({ status: "not_applied", applied_version: null })]);
      expect(domainState()).toEqual(before);
      await expectError(await post("commit", request), 409, "operation_not_applied");
      expect(domainState()).toEqual(before);
    });
  });

  describe("a batch that loses", () => {
    it("writes nothing when another write raised the version between the claim and the batch", async () => {
      const first = await confirm([COLOR]);
      const secondToken = seedActor("menu-recovery-second-owner");
      const second = await confirm([SHORT], 3, { token: secondToken });
      const held = holdNextBatch();
      const loser = post("commit", first);
      let afterWinner;
      try {
        await held.entered;
        await readSuccess(await post("commit", second, { token: secondToken }));
        afterWinner = domainState();
      } finally {
        held.release();
      }

      await expectError(await loser, 409, "operation_not_applied");
      expect(domainState()).toEqual(afterWinner);
      expect(afterWinner.reservations).toEqual([
        expect.objectContaining({ id: RESERVATION, version: 4, service_id: SHORT }),
        expect.objectContaining({ id: OTHER_RESERVATION, version: 3 }),
      ]);
      expect(afterWinner.reservation_services.filter((row) => (row as { reservation_id: string }).reservation_id === RESERVATION))
        .toEqual([expect.objectContaining({ service_id: SHORT })]);
      expect(afterWinner.calendar_sync_jobs).toHaveLength(1);
      expect(afterWinner.audit_logs).toHaveLength(1);
      expect(operations()).toEqual([
        expect.objectContaining({ actor_id: OWNER, status: "not_applied", applied_version: null }),
        expect.objectContaining({ actor_id: "menu-recovery-second-owner", status: "succeeded", applied_version: 4 }),
      ]);
      await expectError(await post("commit?mode=check", first), 409, "operation_not_applied");
    });

    describe("when a menu row goes missing inside the batch", () => {
      beforeEach(() => {
        // A test-only trigger that deletes the second menu row of a reservation as it is inserted.
        db.sqlite.exec(`
          CREATE TRIGGER test_menu_row_vanishes AFTER INSERT ON reservation_services
          WHEN NEW.display_order = 1
          BEGIN
            DELETE FROM reservation_services WHERE reservation_id = NEW.reservation_id AND display_order = 1;
          END
        `);
      });

      it("rolls the whole batch back and answers write_failed without writing the operation row", async () => {
        const request = await confirm([COLOR, SHORT]);
        const before = domainState();

        await expectError(await post("commit", request), 500, "write_failed");

        expect(domainState()).toEqual(before);
        expect(db.sqlite.prepare("SELECT version FROM reservations WHERE id = ?").get(RESERVATION)).toEqual({ version: 3 });
        // The code cannot tell what the batch did: the claimed row stays as it is.
        expect(operations()).toEqual([expect.objectContaining({ status: "started", applied_version: null })]);
      });

      it("leaves the claimed row to the same key: a commit is still in progress and a check settles it as not applied", async () => {
        const request = await confirm([COLOR, SHORT]);
        await expectError(await post("commit", request), 500, "write_failed");
        const before = domainState();

        await expectError(await post("commit", request), 409, "idempotency_in_progress");
        await expectError(await post("commit?mode=check", request), 409, "operation_not_applied");
        expect(operations()).toEqual([expect.objectContaining({ status: "not_applied", applied_version: null })]);
        expect(domainState()).toEqual(before);
      });
    });
  });

  describe("an external block that arrives between the claim and the batch (T069)", () => {
    it("answers operation_not_applied and writes nothing when the new length runs into the block", async () => {
      const request = await confirm([COLOR]);
      const held = holdNextBatch();
      const commit = post("commit", request);
      let afterBlock;
      try {
        await held.entered;
        insertExternalBlock("2026-12-21T02:10:00.000Z", "2026-12-21T02:20:00.000Z"); // inside the new end, past the old
        afterBlock = domainState();
      } finally {
        held.release();
      }

      await expectError(await commit, 409, "operation_not_applied");

      expect(domainState()).toEqual(afterBlock);
      expect(db.sqlite.prepare("SELECT service_id, duration_minutes, version FROM reservations WHERE id = ?").get(RESERVATION))
        .toEqual({ service_id: CUT, duration_minutes: 65, version: 3 });
      expect(operations()).toEqual([expect.objectContaining({ status: "not_applied", applied_version: null })]);
      await expectError(await post("commit", request), 409, "operation_not_applied");
      await expectError(await post("commit?mode=check", request), 409, "operation_not_applied");
      expect(domainState()).toEqual(afterBlock);
    });

    it("saves a change that keeps the length in the same situation, whatever the block overlaps", async () => {
      const request = await confirm([TRIM]);
      const held = holdNextBatch();
      const commit = post("commit", request);
      try {
        await held.entered;
        insertExternalBlock("2026-12-21T01:30:00.000Z", "2026-12-21T01:50:00.000Z"); // over the kept range
      } finally {
        held.release();
      }

      const saved = await readSuccess(await commit);

      expect(saved).toMatchObject({ replayed: false, reservation: { version: 4, serviceIds: [TRIM] } });
      expect(operations()).toEqual([expect.objectContaining({ status: "succeeded", applied_version: 4 })]);
    });
  });

  describe("the replay after a version check that failed before the claim (T071, contracts §3 step 4)", () => {
    it("answers the saved change again, not version_conflict, when the key's row was missed at the first lookup", async () => {
      const request = await confirm([COLOR]);
      const saved = await readSuccess(await post("commit", request));
      const before = domainState();
      const savedOperations = operations();
      const lookup = missNextOperationLookup();

      const replay = await readSuccess(await post("commit", request));

      expect(lookup.used).toBe(true);
      expect(replay).toMatchObject({ replayed: true, operationId: saved.operationId, change: saved.change });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it("still answers version_conflict when the first lookup missed and no row exists for the key", async () => {
      const request = await confirm([COLOR]);
      db.sqlite.prepare("UPDATE reservations SET version = 4 WHERE id = ?").run(RESERVATION);
      const before = domainState();
      const lookup = missNextOperationLookup();

      await expectError(await post("commit", request), 409, "version_conflict");

      expect(lookup.used).toBe(true);
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual([]);
    });
  });

  // Every refusal of the commit's own re-validation resolves the key's row first (contracts §3 step 4), not only the
  // reasons a resend most often meets. The fixtures put the reservation back at version 3 with its old menu, so the
  // second send's checks run in full against the state each case sets up after the first send saved.
  describe("any refusal of the re-validation on a resend of a saved key", () => {
    const putBackBeforeTheSave = () => db.sqlite.exec(`
      UPDATE reservations SET service_id = '${CUT}', version = 3 WHERE id = '${RESERVATION}';
      UPDATE reservation_services SET service_id = '${CUT}', name_snapshot = 'カット', duration_minutes = 60
        WHERE reservation_id = '${RESERVATION}';
    `);
    const refusals: Array<[string, number, () => void]> = [
      ["outside_business_hours", 400, () => db.sqlite.exec(
        "UPDATE store_business_hours SET closes_at = '11:00' WHERE store_id = 'kyoto' AND weekday = 1"
      )],
      ["store_closed", 400, () => {
        db.sqlite.exec("DROP TRIGGER IF EXISTS trg_store_closures_reject_active_reservation_insert");
        db.sqlite.exec(`
          INSERT INTO store_closures (id, store_id, starts_at, ends_at, source)
          VALUES ('menu-recovery-closure', 'kyoto', '2026-12-21T02:20:00.000Z', '2026-12-21T03:00:00.000Z', 'admin')
        `);
      }],
      ["slot_unavailable", 409, () => insertExternalBlock("2026-12-21T02:10:00.000Z", "2026-12-21T02:30:00.000Z")],
      ["service_not_available", 400, () => db.sqlite.prepare("UPDATE services SET active = 0 WHERE id = ?").run(COLOR)],
    ];

    it.each(refusals)("answers the saved change, not %s, when the first send saved after the second's reads", async (_reason, _status, arrange) => {
      const request = await confirm([COLOR]);
      const held = holdMenuRead();
      const second = post("commit", request);
      let first!: Awaited<ReturnType<typeof readSuccess>>;
      let before!: ReturnType<typeof domainState>;
      let savedOperations!: ReturnType<typeof operations>;
      try {
        await held.entered;
        first = await readSuccess(await post("commit", request));
        putBackBeforeTheSave();
        arrange();
        before = domainState();
        savedOperations = operations();
      } finally {
        held.release();
      }

      expect(await readSuccess(await second)).toMatchObject({
        replayed: true, operationId: first.operationId, change: first.change,
      });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it.each(refusals)("still answers %s when no row exists for the key", async (reason, status, arrange) => {
      const request = await confirm([COLOR]);
      arrange();
      const before = domainState();

      await expectError(await post("commit", request), status, reason);

      expect(domainState()).toEqual(before);
      expect(operations()).toEqual([]);
    });
  });

  describe("two sends of one key at the same time", () => {
    it("answers the saved change to the second send, not no_change, when the first commits after the second's reads", async () => {
      const request = await confirm([COLOR]);
      const held = holdMenuRead();
      const second = post("commit", request);
      let first!: Awaited<ReturnType<typeof readSuccess>>;
      let before!: ReturnType<typeof domainState>;
      let savedOperations!: ReturnType<typeof operations>;
      try {
        await held.entered;
        first = await readSuccess(await post("commit", request));
        expect(first.replayed).toBe(false);
        before = domainState();
        savedOperations = operations();
      } finally {
        held.release();
      }

      expect(await readSuccess(await second)).toMatchObject({
        replayed: true, operationId: first.operationId, change: first.change,
      });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it("answers the saved change, not version_conflict, when the first send saved and a later save moved the version on after the second's reads", async () => {
      const request = await confirm([COLOR]);
      const held = holdMenuRead();
      const second = post("commit", request);
      let first!: Awaited<ReturnType<typeof readSuccess>>;
      let before!: ReturnType<typeof domainState>;
      let savedOperations!: ReturnType<typeof operations>;
      try {
        await held.entered;
        first = await readSuccess(await post("commit", request));
        // Another save (a different key) moves the menus on, so the second send reads menus the fingerprint does not match.
        await readSuccess(await post("commit", await confirm([SHORT], 4)));
        before = domainState();
        savedOperations = operations();
      } finally {
        held.release();
      }

      expect(await readSuccess(await second)).toMatchObject({
        replayed: true, operationId: first.operationId, change: first.change,
      });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    // The version stays what the second send read, so its check reaches the fingerprint comparison itself.
    it("answers the saved change, not preview_stale, when the first send saved and the menus differ from the preview at an unchanged version", async () => {
      const request = await confirm([COLOR]);
      const held = holdMenuRead();
      const second = post("commit", request);
      let first!: Awaited<ReturnType<typeof readSuccess>>;
      try {
        await held.entered;
        first = await readSuccess(await post("commit", request));
        db.sqlite.exec(`
          UPDATE reservations SET service_id = '${SHORT}', version = 3 WHERE id = '${RESERVATION}';
          UPDATE reservation_services SET service_id = '${SHORT}' WHERE reservation_id = '${RESERVATION}';
        `);
      } finally {
        held.release();
      }
      const before = domainState();
      const savedOperations = operations();

      expect(await readSuccess(await second)).toMatchObject({
        replayed: true, operationId: first.operationId, change: first.change,
      });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it("answers preview_stale when no send of the key saved and the menus differ from the preview at an unchanged version", async () => {
      const request = await confirm([COLOR]);
      const held = holdMenuRead();
      const second = post("commit", request);
      try {
        await held.entered;
        db.sqlite.exec(`
          UPDATE reservations SET service_id = '${SHORT}' WHERE id = '${RESERVATION}';
          UPDATE reservation_services SET service_id = '${SHORT}' WHERE reservation_id = '${RESERVATION}';
        `);
      } finally {
        held.release();
      }
      const before = domainState();

      await expectError(await second, 409, "preview_stale");

      expect(domainState()).toEqual(before);
      expect(operations()).toEqual([]);
    });

    it("answers one snapshot of the reservation and its menus when another write lands while the saved change is read again", async () => {
      const request = await confirm([COLOR]);
      const saved = await readSuccess(await post("commit", request));
      const held = holdMenuRead();
      const replay = post("commit", request);
      try {
        await held.entered;
        db.sqlite.exec(`
          UPDATE reservations SET service_id = '${SHORT}', version = 5 WHERE id = '${RESERVATION}';
          UPDATE reservation_services SET service_id = '${SHORT}' WHERE reservation_id = '${RESERVATION}';
        `);
      } finally {
        held.release();
      }

      expect(await readSuccess(await replay)).toMatchObject({
        replayed: true, operationId: saved.operationId, reservation: { version: 5, serviceIds: [SHORT] },
      });
    });

    it("still answers no_change when no row exists for the key", async () => {
      const previewFingerprint = "a".repeat(64);
      const request = {
        contractVersion: CONTRACT, expectedVersion: 3, serviceIds: [CUT], previewFingerprint,
        idempotencyKey: makeKey(previewFingerprint),
      };
      const before = domainState();

      await expectError(await post("commit", request), 409, "no_change");

      expect(domainState()).toEqual(before);
      expect(operations()).toEqual([]);
    });
  });

  describe("authorization lost after the request was checked (T039)", () => {
    it("answers forbidden and writes nothing when the staff member loses the store between the claim and the batch", async () => {
      const token = seedActor("menu-recovery-revoked-staff", "staff", "staff_owner_kyoto");
      const request = await confirm([COLOR], 3, { token });
      const before = domainState();
      const held = holdNextBatch();
      const commit = post("commit", request, { token });
      try {
        await held.entered;
        moveStaff("menu-recovery-revoked-staff");
      } finally {
        held.release();
      }

      await expectError(await commit, 403, "forbidden");
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual([expect.objectContaining({ status: "started", applied_version: null })]);
    });

    it("answers forbidden and writes no operation row when the staff member loses the store just before the claim", async () => {
      const token = seedActor("menu-recovery-claim-staff", "staff", "staff_owner_kyoto");
      const request = await confirm([COLOR], 3, { token });
      const before = domainState();
      const held = holdOperationInsert();
      const commit = post("commit", request, { token });
      try {
        await held.entered;
        moveStaff("menu-recovery-claim-staff");
      } finally {
        held.release();
      }

      await expectError(await commit, 403, "forbidden");
      expect(operations()).toEqual([]);
      expect(domainState()).toEqual(before);
    });

    it("answers forbidden and writes no operation row when the reservation moves to another store just before the claim", async () => {
      const request = await confirm([COLOR]);
      const held = holdOperationInsert();
      const commit = post("commit", request);
      try {
        await held.entered;
        // The store-reference trigger would refuse a move that leaves the menus and the seat behind.
        db.sqlite.exec("DROP TRIGGER trg_reservations_store_reference_update");
        db.sqlite.prepare("UPDATE reservations SET store_id = 'osaka' WHERE id = ?").run(RESERVATION);
      } finally {
        held.release();
      }
      const moved = domainState();

      await expectError(await commit, 403, "forbidden");
      expect(operations()).toEqual([]);
      expect(domainState()).toEqual(moved);
    });

    it("gives a staff member who changed store neither the replay nor the check of a saved change", async () => {
      const token = seedActor("menu-recovery-moving-staff", "staff", "staff_owner_kyoto");
      const request = await confirm([COLOR], 3, { token });
      await readSuccess(await post("commit", request, { token }));
      moveStaff("menu-recovery-moving-staff");
      const before = domainState();
      const savedOperations = operations();

      for (const endpoint of ["commit", "commit?mode=check"] as const) {
        const response = await post(endpoint, request, { token });
        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toEqual({ ok: false, reason: "forbidden" });
      }
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it.each([
      ["loses the store", () => moveStaff("menu-recovery-replay-staff")],
      ["is turned off", () => db.sqlite.prepare("UPDATE admin_users SET active = 0 WHERE id = ?").run("menu-recovery-replay-staff")],
    ])("answers forbidden, not the saved snapshot, when the actor %s while the replay reads the reservation", async (_name, revoke) => {
      const token = seedActor("menu-recovery-replay-staff", "staff", "staff_owner_kyoto");
      const request = await confirm([COLOR], 3, { token });
      await readSuccess(await post("commit", request, { token }));
      const before = domainState();
      const savedOperations = operations();
      const held = holdMenuRead();
      const replay = post("commit", request, { token });
      try {
        await held.entered;
        revoke();
      } finally {
        held.release();
      }

      const response = await replay;
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ ok: false, reason: "forbidden" });
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(savedOperations);
    });

    it.each(["insert", "update"] as const)("checks the actor again in the check's not_applied %s", async (method) => {
      const token = seedActor("menu-recovery-check-staff", "staff", "staff_owner_kyoto");
      const request = await confirm([COLOR], 3, { token });
      const before = domainState();
      const held = method === "update" ? holdNextBatch() : undefined;
      const original = held && post("commit", request, { token });
      await held?.entered;
      const beforeOperations = operations();
      const checkWrite = method === "insert" ? holdOperationInsert() : holdOperationNotApplied();
      const check = post("commit?mode=check", request, { token });
      try {
        await checkWrite.entered;
        moveStaff("menu-recovery-check-staff");
      } finally {
        checkWrite.release();
        held?.release();
      }

      await expectError(await check, 403, "forbidden");
      if (original) await expectError(await original, 403, "forbidden");
      expect(domainState()).toEqual(before);
      expect(operations()).toEqual(beforeOperations);
    });
  });

  describe("the reservation's store moves after the request was checked (T070, research D15)", () => {
    it("gives the owner operation_not_applied with the row not_applied when the move comes after the claim", async () => {
      const request = await confirm([COLOR]);
      const held = holdNextBatch();
      const commit = post("commit", request);
      let moved;
      try {
        await held.entered;
        moveReservationToOsaka();
        moved = domainState();
      } finally {
        held.release();
      }

      await expectError(await commit, 409, "operation_not_applied");

      expect(operations()).toEqual([expect.objectContaining({ status: "not_applied", applied_version: null })]);
      expect(domainState()).toEqual(moved);
      expect(db.sqlite.prepare("SELECT version FROM reservations WHERE id = ?").get(RESERVATION)).toEqual({ version: 3 });
    });

    it("gives a store staff member forbidden with the row still started when the move comes after the claim", async () => {
      const token = seedActor("menu-recovery-store-staff", "staff", "staff_owner_kyoto");
      const request = await confirm([COLOR], 3, { token });
      const held = holdNextBatch();
      const commit = post("commit", request, { token });
      let moved;
      try {
        await held.entered;
        moveReservationToOsaka();
        moved = domainState();
      } finally {
        held.release();
      }

      const response = await commit;
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ ok: false, reason: "forbidden" });

      expect(operations()).toEqual([expect.objectContaining({ status: "started", applied_version: null })]);
      expect(domainState()).toEqual(moved);
    });

    it("gives a store staff member forbidden and no operation row when the move comes before the claim", async () => {
      const token = seedActor("menu-recovery-early-staff", "staff", "staff_owner_kyoto");
      const request = await confirm([COLOR], 3, { token });
      const held = holdOperationInsert();
      const commit = post("commit", request, { token });
      let moved;
      try {
        await held.entered;
        moveReservationToOsaka();
        moved = domainState();
      } finally {
        held.release();
      }

      const response = await commit;
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ ok: false, reason: "forbidden" });

      expect(operations()).toEqual([]);
      expect(domainState()).toEqual(moved);
    });

    it("answers write_failed and leaves no row when the move comes between the owner's check and its not_applied insert", async () => {
      const request = await confirm([COLOR]);
      const held = holdOperationInsert();
      const check = post("commit?mode=check", request);
      let moved;
      try {
        await held.entered;
        moveReservationToOsaka();
        moved = domainState();
      } finally {
        held.release();
      }

      await expectError(await check, 500, "write_failed");

      expect(operations()).toEqual([]);
      expect(domainState()).toEqual(moved);
    });
  });
});
