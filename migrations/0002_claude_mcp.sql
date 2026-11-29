-- Claude との連携（MCP）。OAuth 2.1（PKCE・動的クライアント登録）でオーナーが許可したときだけ使える。
-- トークン・認可コードはハッシュで保存する（DBが漏れても再現できない）。

-- Claude などの接続元（動的クライアント登録）
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 認可コード（5分・1回だけ）
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  staff_id TEXT NOT NULL REFERENCES staff(id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- アクセストークン（1時間）と更新トークン（90日・使うたびに入れ替え）
CREATE TABLE oauth_tokens (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  staff_id TEXT NOT NULL REFERENCES staff(id),
  access_hash TEXT NOT NULL UNIQUE,
  refresh_hash TEXT NOT NULL UNIQUE,
  access_expires_at TEXT NOT NULL,
  refresh_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_oauth_tokens_staff ON oauth_tokens(staff_id);
