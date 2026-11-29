-- 「話して注文」の使いすぎを防ぐ回数の記録（お客さまごと・お店全体の1日分）
CREATE TABLE usage_counters (
  key TEXT PRIMARY KEY,
  window_started_at TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0)
);
