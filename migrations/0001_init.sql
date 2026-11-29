-- LINEモバイルオーダー プラグイン専用D1。L Harness本体のD1は変更しません。
-- 時刻は UTC の ISO 8601 文字列。営業日（business_date）は日本時間の YYYY-MM-DD。
-- 金額はすべて税込の円（整数）。

-- ---- スタッフ・ログイン（会員カードと同じ作り） ----
CREATE TABLE staff (
  id TEXT PRIMARY KEY,
  login_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE staff_sessions (
  id_hash TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES staff(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_staff_sessions_staff ON staff_sessions(staff_id);

CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  window_started_at TEXT NOT NULL,
  locked_until TEXT
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  staff_id TEXT,
  staff_login_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_created ON audit_logs(created_at);

-- ---- メニュー ----
CREATE TABLE images (
  id TEXT PRIMARY KEY,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  data BLOB NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 1000000),
  created_at TEXT NOT NULL
);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- available_from / available_to: 販売する時間帯（日本時間 HH:MM。NULL は終日）。from > to なら日をまたぐ。
CREATE TABLE menu_items (
  id TEXT PRIMARY KEY,
  category_id TEXT NOT NULL REFERENCES categories(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_yen INTEGER NOT NULL CHECK (price_yen >= 0 AND price_yen <= 1000000),
  image_id TEXT REFERENCES images(id),
  allergens TEXT NOT NULL DEFAULT '[]',
  is_recommended INTEGER NOT NULL DEFAULT 0 CHECK (is_recommended IN (0, 1)),
  for_dine_in INTEGER NOT NULL DEFAULT 1 CHECK (for_dine_in IN (0, 1)),
  for_takeout INTEGER NOT NULL DEFAULT 1 CHECK (for_takeout IN (0, 1)),
  available_from TEXT,
  available_to TEXT,
  sold_out INTEGER NOT NULL DEFAULT 0 CHECK (sold_out IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_menu_items_category ON menu_items(category_id, sort_order);

-- オプション（サイズ・トッピングなど）。min_select=1 なら必須。
CREATE TABLE option_groups (
  id TEXT PRIMARY KEY,
  menu_item_id TEXT NOT NULL REFERENCES menu_items(id),
  name TEXT NOT NULL,
  min_select INTEGER NOT NULL DEFAULT 0 CHECK (min_select >= 0 AND min_select <= 20),
  max_select INTEGER NOT NULL DEFAULT 1 CHECK (max_select >= 1 AND max_select <= 20),
  sort_order INTEGER NOT NULL DEFAULT 0,
  CHECK (min_select <= max_select)
);
CREATE INDEX idx_option_groups_item ON option_groups(menu_item_id, sort_order);

CREATE TABLE option_choices (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES option_groups(id),
  name TEXT NOT NULL,
  price_delta_yen INTEGER NOT NULL DEFAULT 0 CHECK (price_delta_yen >= 0 AND price_delta_yen <= 100000),
  sold_out INTEGER NOT NULL DEFAULT 0 CHECK (sold_out IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_option_choices_group ON option_choices(group_id, sort_order);

-- ---- テーブル ----
-- qr_version を上げると、印刷済みの古いQRは使えなくなる（QRの作り直し）。
CREATE TABLE tables (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,
  seats INTEGER NOT NULL DEFAULT 4 CHECK (seats >= 1 AND seats <= 100),
  qr_version INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- ---- 伝票（会計の単位） ----
-- 店内: テーブルごとに開いている伝票は1枚だけ（部分ユニークインデックス）。
-- テイクアウト: 注文ごとに1枚。pickup_at は受け取り予定時刻。
-- status: open（注文受付中）/ paid（会計済み）/ cancelled（取り消し）/ refunded（会計後の取り消し）
CREATE TABLE checks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('dine_in', 'takeout')),
  table_id TEXT REFERENCES tables(id),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'cancelled', 'refunded')),
  business_date TEXT NOT NULL,
  check_no INTEGER NOT NULL,
  customer_name TEXT,
  customer_phone TEXT,
  pickup_at TEXT,
  subtotal_yen INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_yen >= 0),
  discount_yen INTEGER NOT NULL DEFAULT 0 CHECK (discount_yen >= 0),
  total_yen INTEGER NOT NULL DEFAULT 0 CHECK (total_yen >= 0),
  -- ポイントを付ける相手: NULL は「注文した人それぞれに、その人の注文分」。LINEユーザーIDなら全額をその人に。
  points_recipient TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  opened_at TEXT NOT NULL,
  paid_at TEXT,
  paid_by TEXT REFERENCES staff(id),
  closed_reason TEXT,
  updated_at TEXT NOT NULL,
  CHECK (subtotal_yen - discount_yen = total_yen),
  CHECK ((kind = 'dine_in' AND table_id IS NOT NULL) OR (kind = 'takeout' AND table_id IS NULL))
);
CREATE UNIQUE INDEX idx_checks_open_table ON checks(table_id) WHERE status = 'open' AND table_id IS NOT NULL;
CREATE UNIQUE INDEX idx_checks_no ON checks(business_date, check_no);
CREATE INDEX idx_checks_status ON checks(status, opened_at);
CREATE INDEX idx_checks_pickup ON checks(kind, pickup_at);

-- 伝票を同時に更新したとき、後の処理を丸ごと失敗させる（主キー重複で batch 全体が取り消される）
CREATE TABLE check_locks (
  check_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (check_id, version)
);

-- その伝票で注文した（またはテーブルに参加した）LINEユーザー
CREATE TABLE check_customers (
  check_id TEXT NOT NULL REFERENCES checks(id),
  line_user_id TEXT NOT NULL,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (check_id, line_user_id)
);

-- ---- 注文 ----
-- source: customer（お客さまのLINE）/ staff（ハンディ注文・電話注文）
-- status: new → accepted → cooking → ready → served（テイクアウトは受け渡し）/ cancelled
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  check_id TEXT NOT NULL REFERENCES checks(id),
  order_no INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('customer', 'staff')),
  line_user_id TEXT,
  staff_id TEXT REFERENCES staff(id),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'accepted', 'cooking', 'ready', 'served', 'cancelled')),
  subtotal_yen INTEGER NOT NULL CHECK (subtotal_yen >= 0),
  note TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  cancel_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((source = 'customer' AND line_user_id IS NOT NULL) OR (source = 'staff' AND staff_id IS NOT NULL))
);
CREATE INDEX idx_orders_check ON orders(check_id, created_at);
CREATE INDEX idx_orders_status ON orders(status, created_at);
CREATE INDEX idx_orders_user ON orders(line_user_id, created_at);

-- 注文の品目。名前と価格は注文した時点のものを残す（あとでメニューが変わっても伝票は変わらない）。
CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  menu_item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  unit_price_yen INTEGER NOT NULL CHECK (unit_price_yen >= 0),
  options_json TEXT NOT NULL DEFAULT '[]',
  quantity INTEGER NOT NULL CHECK (quantity >= 1 AND quantity <= 99),
  line_total_yen INTEGER NOT NULL CHECK (line_total_yen >= 0),
  kitchen_done INTEGER NOT NULL DEFAULT 0 CHECK (kitchen_done IN (0, 1)),
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
  cancel_reason TEXT,
  CHECK (line_total_yen = unit_price_yen * quantity)
);
CREATE INDEX idx_order_items_order ON order_items(order_id);

-- 注文した人（お客さまの一覧はオーナーだけが見られる）
CREATE TABLE customers (
  line_user_id TEXT PRIMARY KEY,
  display_name TEXT,
  order_count INTEGER NOT NULL DEFAULT 0,
  first_order_at TEXT,
  last_order_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 伝票番号・注文番号の連番（営業日ごと）
CREATE TABLE counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- ---- 外への送信（送信待ちと結果） ----
-- kind: customer_message（L Harness経由のLINE通知）/ points_earn・points_reverse（会員カードへのポイント）
-- status: pending / processing / sent / dry_run（確認モードで記録のみ）/ skipped（友だちにいない等）/ failed
CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('customer_message', 'points_earn', 'points_reverse')),
  check_id TEXT REFERENCES checks(id),
  line_user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'sent', 'dry_run', 'skipped', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  claimed_at TEXT,
  last_error TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_outbox_status ON outbox(status, next_attempt_at);
CREATE INDEX idx_outbox_check ON outbox(check_id);
