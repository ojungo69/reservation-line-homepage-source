// Menu order shared by the booking page (public-options.ts) and the admin
// settings response (admin/operations.ts). Both queries put `store_id ASC`
// first and append this fragment, so both get the same order. The booking page
// then groups it by category in first-seen order (public/app.js renderServices),
// so what customers see differs from the admin list where one rank here holds
// several categories (rank 90: no prefix and unknown prefixes) or one category
// spans ranks (a name this CASE does not place with its category, such as
// 「脱毛 ｜」 with spaces or 「メンズ｜」 without mens_menu, ranks 90).
// Columns are unqualified: use it on `services` only.
export const SERVICE_ORDER_SQL = `
  CASE
    -- Checked before the name prefixes: the flag is what actually gates
    -- the booking window, and menus the owner adds from the admin screen
    -- get a UUID id and a free-form name. Men's menus group right after
    -- 脱毛 either way, but flagging an existing menu now moves it too.
    WHEN mens_menu = 1 THEN 15
    WHEN name LIKE '脱毛｜%' THEN 10
    WHEN name LIKE 'フェイシャル｜%' THEN 20
    WHEN name LIKE 'マッサージ｜%' THEN 30
    WHEN name LIKE 'ネイル・フットケア｜%' THEN 40
    ELSE 90
  END ASC,
  CASE
    WHEN id LIKE '%hair_removal_full_60' THEN 11
    WHEN id LIKE '%hair_removal_upper_focus_45' THEN 12
    WHEN id LIKE '%hair_removal_lower_focus_45' THEN 13
    WHEN id LIKE '%hair_removal_growth_45' THEN 14
    WHEN id LIKE '%hair_removal_beard_30' THEN 15
    WHEN id LIKE '%hair_removal_face_photo_45' THEN 16
    WHEN id LIKE '%hair_removal_vio_women_45' THEN 17
    WHEN id LIKE '%hair_removal_vio_men_45' THEN 18
    WHEN id LIKE '%hair_removal_legs_45' THEN 19
    WHEN id LIKE '%hair_removal_arms_15' THEN 20
    WHEN id LIKE '%hair_removal_kids_full_60' THEN 21
    WHEN id LIKE '%hair_removal_partial_armpits_5' THEN 22
    WHEN id LIKE '%hair_removal_partial_nape_5' THEN 23
    WHEN id LIKE '%hair_removal_partial_stomach_5' THEN 24
    WHEN id LIKE '%hair_removal_partial_chest_5' THEN 25
    WHEN id LIKE '%hair_removal_partial_back_5' THEN 26
    WHEN id LIKE '%hair_removal_partial_forearms_10' THEN 27
    WHEN id LIKE '%hair_removal_partial_lower_legs_10' THEN 28
    WHEN id LIKE '%facial_hydra_photo_60' THEN 31
    WHEN id LIKE '%facial_hydra_45' THEN 32
    WHEN id LIKE '%facial_photo_30' THEN 33
    WHEN id LIKE '%default_60' THEN 41
    WHEN id LIKE '%massage_back_long_90' THEN 42
    WHEN id LIKE '%massage_upper_30' THEN 43
    WHEN id LIKE '%massage_lower_30' THEN 44
    WHEN id LIKE '%massage_kassa_60' THEN 45
    WHEN id LIKE '%foot_korean_care_45' THEN 51
    WHEN id LIKE '%foot_nail_one_color_60' THEN 52
    ELSE 90
  END ASC,
  name ASC
`;
