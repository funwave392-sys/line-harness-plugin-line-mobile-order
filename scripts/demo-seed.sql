-- ローカル確認用のデモデータ（店名・メニュー・テーブル）。本番のD1には流さないでください。
--   npx wrangler d1 execute line-mobile-order --local --file=scripts/demo-seed.sql
-- スタッフ・オーナーのアカウントは含みません（npm run create-owner で作ります）。

INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES
  ('config', '{"serviceMode":"both","storeName":"デモ食堂","openTime":"00:00","closeTime":"23:59","lastOrderTime":null}', '2026-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO categories (id, name, sort_order, is_active, created_at, updated_at) VALUES
  ('demo-cat-food', 'お食事', 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-cat-side', '一品料理', 2, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-cat-drink', 'ドリンク', 3, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO menu_items (id, category_id, name, description, price_yen, allergens, is_recommended, for_dine_in, for_takeout, sort_order, created_at, updated_at) VALUES
  ('demo-karaage', 'demo-cat-food', '唐揚げ定食', '国産鶏のジューシーな唐揚げ。ごはん・味噌汁つき。', 980, '["小麦","大豆","鶏肉"]', 1, 1, 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-saba', 'demo-cat-food', '焼き鯖定食', '脂ののった鯖の塩焼き。', 1080, '["さば","大豆"]', 0, 1, 1, 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-edamame', 'demo-cat-side', '枝豆', '', 380, '["大豆"]', 0, 1, 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-beer', 'demo-cat-drink', '生ビール', '店内でのみご提供します。', 600, '["小麦"]', 1, 1, 0, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-oolong', 'demo-cat-drink', 'ウーロン茶', '', 300, '[]', 0, 1, 1, 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

INSERT OR IGNORE INTO option_groups (id, menu_item_id, name, min_select, max_select, sort_order) VALUES
  ('demo-og-rice', 'demo-karaage', 'ごはんの量', 1, 1, 0),
  ('demo-og-top', 'demo-karaage', 'トッピング', 0, 2, 1),
  ('demo-og-size', 'demo-beer', 'サイズ', 1, 1, 0);

INSERT OR IGNORE INTO option_choices (id, group_id, name, price_delta_yen, sold_out, sort_order) VALUES
  ('demo-oc-normal', 'demo-og-rice', '普通', 0, 0, 0),
  ('demo-oc-large', 'demo-og-rice', '大盛り', 100, 0, 1),
  ('demo-oc-egg', 'demo-og-top', '温玉', 80, 0, 0),
  ('demo-oc-negi', 'demo-og-top', 'ネギ', 50, 0, 1),
  ('demo-oc-medium', 'demo-og-size', '中', 0, 0, 0),
  ('demo-oc-big', 'demo-og-size', '大', 250, 0, 1);

INSERT OR IGNORE INTO tables (id, label, seats, sort_order, created_at, updated_at) VALUES
  ('demo-table-a1', 'A1', 4, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-table-a2', 'A2', 2, 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('demo-table-b1', 'B1', 6, 3, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
