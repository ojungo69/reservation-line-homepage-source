import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getAdminSettingsSnapshot } from "../src/admin/operations";
import { listPublicReservationOptions } from "../src/reservations/public-options";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

// Spec 012 (US3): the admin settings response lists menus in the booking-page order.
// All stores and menus are fictional; expected id lists are written out by hand.

const STORE_A = "order-a";
const STORE_B = "order-b";
const UUID_A1 = "3b1f6c1e-aaaa-4b1e-9c0d-000000000001";
const UUID_A2 = "3b1f6c1e-aaaa-4b1e-9c0d-000000000002";
const UUID_B1 = "7c9e0a52-bbbb-4d3a-8f11-000000000001";

type Row = { id: string; store: string; name: string; active?: 0 | 1; mens?: 0 | 1 };

// Inserted in a scrambled order on purpose; store B goes in before store A.
const ROWS: Row[] = [
  { id: "svc_b_massage_back_long_90", store: STORE_B, name: "マッサージ｜背中" },
  { id: "svc_b_hair_removal_full_60", store: STORE_B, name: "脱毛｜全身", active: 0 },
  { id: UUID_B1, store: STORE_B, name: "Zオリジナル" },
  { id: "svc_b_default_60", store: STORE_B, name: "マッサージ｜基本" },
  { id: "svc_b_facial_photo_30", store: STORE_B, name: "フェイシャル｜フォト" },
  { id: UUID_A1, store: STORE_A, name: "ABCオリジナル" },
  { id: "svc_a_hair_removal_legs_45", store: STORE_A, name: "脱毛｜脚", active: 0 },
  { id: "svc_a_facial_photo_30", store: STORE_A, name: "フェイシャル｜フォト" },
  { id: "svc_a_hair_removal_arms_15", store: STORE_A, name: "脱毛｜腕" },
  { id: "svc_a_hair_removal_vio_men_45", store: STORE_A, name: "脱毛｜メンズVIO", mens: 1 },
  { id: "svc_a_foot_nail_one_color_60", store: STORE_A, name: "ネイル・フットケア｜ワンカラー" },
  { id: "svc_a_hair_removal_full_60", store: STORE_A, name: "脱毛｜全身" },
  { id: "svc_a_custom_hair", store: STORE_A, name: "脱毛｜カスタム" },
  { id: "svc_a_massage_upper_30", store: STORE_A, name: "マッサージ｜上半身" },
  { id: "svc_a_facial_hydra_45", store: STORE_A, name: "フェイシャル｜ハイドラ" },
  { id: "svc_a_foot_korean_care_45", store: STORE_A, name: "ネイル・フットケア｜韓国式", active: 0 },
  { id: "svc_a_mens_extra", store: STORE_A, name: "メンズ｜追加", active: 0, mens: 1 },
  { id: UUID_A2, store: STORE_A, name: "あ特別コース", active: 0 },
  { id: "svc_a_facial_old", store: STORE_A, name: "フェイシャル｜旧", active: 0 }
];

// Every menu of each store, active and inactive, in the booking-page order.
const ADMIN_A = [
  "svc_a_hair_removal_full_60", // 脱毛, id rank 11
  "svc_a_hair_removal_legs_45", // inactive, id rank 19
  "svc_a_hair_removal_arms_15", // id rank 20
  "svc_a_custom_hair", // 脱毛 name, id not in the table
  "svc_a_hair_removal_vio_men_45", // men's flag: after every 脱毛 menu
  "svc_a_mens_extra", // inactive men's menu, id not in the table
  "svc_a_facial_hydra_45",
  "svc_a_facial_photo_30",
  "svc_a_facial_old", // inactive, id not in the table
  "svc_a_massage_upper_30",
  "svc_a_foot_korean_care_45", // inactive
  "svc_a_foot_nail_one_color_60",
  UUID_A1, // no kind in the name: last, name ascending (ASCII before kana)
  UUID_A2
];
const ADMIN_B = [
  "svc_b_hair_removal_full_60", // inactive
  "svc_b_facial_photo_30",
  "svc_b_default_60",
  "svc_b_massage_back_long_90",
  UUID_B1
];
const PUBLIC_A = ADMIN_A.filter((id) => !["svc_a_hair_removal_legs_45", "svc_a_mens_extra", "svc_a_facial_old", "svc_a_foot_korean_care_45", UUID_A2].includes(id));
const PUBLIC_B = ADMIN_B.filter((id) => id !== "svc_b_hair_removal_full_60");

let db: SqliteD1Database;
const asD1 = () => db as unknown as D1Database;

beforeEach(() => {
  db = createMigratedSqliteD1();
  for (const storeId of [STORE_A, STORE_B]) {
    db.sqlite.prepare("INSERT INTO stores (id, name, timezone) VALUES (?, ?, 'Asia/Tokyo')").run(storeId, `Store ${storeId}`);
  }
  const insert = db.sqlite.prepare(
    "INSERT INTO services (id, store_id, name, duration_minutes, active, mens_menu) VALUES (?, ?, ?, 30, ?, ?)"
  );
  for (const row of ROWS) insert.run(row.id, row.store, row.name, row.active ?? 1, row.mens ?? 0);
});
afterEach(() => db.sqlite.close());

const adminIds = async (storeId: string, activeOnly: boolean) => {
  const { settings } = await getAdminSettingsSnapshot({ db: asD1() });
  return settings.services.filter((s) => s.storeId === storeId && (!activeOnly || s.active)).map((s) => s.id);
};
const publicIds = async (storeId: string) => {
  const options = await listPublicReservationOptions({ db: asD1(), env: {} });
  if (!options.ok) throw new Error(options.reason);
  return options.services.filter((s) => s.storeId === storeId).map((s) => s.id);
};

describe("admin settings menu order follows the booking page", () => {
  it.each([STORE_A, STORE_B])("lists the active menus of %s in the booking-page order", async (storeId) => {
    expect(await adminIds(storeId, true)).toEqual(await publicIds(storeId));
  });

  it("keeps store_id as the first key, so two stores never mix", async () => {
    const { settings } = await getAdminSettingsSnapshot({ db: asD1() });
    const ours = settings.services.filter((s) => s.storeId === STORE_A || s.storeId === STORE_B);
    expect(ours.map((s) => s.id)).toEqual([...ADMIN_A, ...ADMIN_B]);
  });

  it("puts inactive menus at their rule position, not after the active ones", async () => {
    expect(await adminIds(STORE_A, false)).toEqual(ADMIN_A);
    expect(await adminIds(STORE_B, false)).toEqual(ADMIN_B);
  });
});

describe("booking page menu order is unchanged", () => {
  it.each([[STORE_A, PUBLIC_A], [STORE_B, PUBLIC_B]])("returns %s menus in the pinned order", async (storeId, expected) => {
    expect(await publicIds(storeId)).toEqual(expected);
  });
});
