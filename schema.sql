
CREATE TABLE IF NOT EXISTS contents (
  code TEXT PRIMARY KEY,
  source_chat_id INTEGER NOT NULL,
  source_message_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_contents_created_at
ON contents(created_at);
