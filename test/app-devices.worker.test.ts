import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hotPathMigrations, migrationStatements } from "./helpers/hot-path-indexes";

// specs/030-operator-app-api. app-devices-migration.test.ts covers the rules on node:sqlite. What it cannot show: that
// D1 accepts the trigger SQL, and that a refusal undoes the whole batch and says why.
const at = new Date().toISOString(), soon = new Date(Date.now() + 10 * 60_000).toISOString();
const update = (set: string) => env.DB.prepare(`UPDATE app_devices SET ${set} WHERE id = 'phone'`);
const device = () => env.DB.prepare("SELECT paired_at, stopped_at, push_token, updated_at FROM app_devices WHERE id = 'phone'").first();

beforeAll(async () => {
  for (const name of Object.keys(hotPathMigrations).sort()) {
    await env.DB.batch(migrationStatements(hotPathMigrations[name]).map((sql) => env.DB.prepare(sql)));
  }
  const insertPerson = "INSERT INTO admin_users (id, email, access_subject, role, active, is_service_token) VALUES (?1, ?1 || '@example.invalid', ?1, ?2, 1, 0)";
  await env.DB.batch([
    env.DB.prepare(insertPerson).bind("operator", "system_admin"),
    env.DB.prepare(insertPerson).bind("store", "staff"),
    env.DB.prepare(`
      INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      VALUES ('phone', 'operator', 'phone.access', 'phone-token', 'iPhone', ?1, ?2, ?3, ?3)
    `).bind("0".repeat(64), soon, at)
  ]);
});

describe("app_devices on D1", () => {
  it("moves forward only, and stops for good with its person", async () => {
    await expect(env.DB.batch([
      update(`updated_at = '${soon}'`),
      env.DB.prepare(`
        INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
        VALUES ('other', 'store', 'other.access', 'other-token', 'iPad', ?1, ?2, ?3, ?3)
      `).bind("1".repeat(64), soon, at)
    ])).rejects.toThrow("app_device_owner");
    expect(await device()).toMatchObject({ updated_at: at });

    await expect(update(`paired_at = '${at}'`).run()).rejects.toThrow("app_device_forward_only");
    await update(`public_key = '${"B".repeat(87)}'`).run();
    await update(`paired_at = '${at}', push_token = 'ab', push_environment = 'sandbox'`).run();
    await expect(update(`public_key = '${"C".repeat(87)}'`).run()).rejects.toThrow("app_device_forward_only");
    await expect(env.DB.prepare(`
      INSERT OR REPLACE INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      VALUES ('phone', 'operator', 'phone.access', 'phone-token', 'iPhone', ?1, ?2, ?3, ?3)
    `).bind("0".repeat(64), soon, at).run()).rejects.toThrow("app_device_forward_only");
    await expect(env.DB.prepare(`
      INSERT OR REPLACE INTO app_devices (rowid, id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      SELECT rowid, 'tablet', 'operator', 'tablet.access', 'tablet-token', 'iPad', ?1, ?2, ?3, ?3 FROM app_devices
    `).bind("2".repeat(64), soon, at).run()).rejects.toThrow("app_device_forward_only");
    // The SQLite of the unit tests already refuses this hour without the rule.
    await expect(env.DB.prepare(`
      INSERT INTO app_devices (id, admin_user_id, access_client_id, access_token_id, label, pair_code_hash, pair_expires_at, created_at, updated_at)
      VALUES ('tablet', 'operator', 'tablet.access', 'tablet-token', 'iPad', ?1, '2099-01-07T24:00:00.000Z', ?2, ?2)
    `).bind("3".repeat(64), at).run()).rejects.toThrow("CHECK constraint failed");

    await env.DB.prepare("UPDATE admin_users SET active = 0 WHERE id = 'operator'").run();
    await env.DB.prepare("UPDATE admin_users SET active = 1 WHERE id = 'operator'").run();
    expect(await device()).toMatchObject({ paired_at: at, stopped_at: expect.stringMatching(/Z$/), push_token: null });
    await expect(update("stopped_at = NULL").run()).rejects.toThrow("app_device_forward_only");
  });
});
