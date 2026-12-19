-- Cloudflare D1 schema for SweepDeck.
-- Profile PII is intentionally NEVER stored here; it lives strictly on-device.

CREATE TABLE IF NOT EXISTS sweeps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  rules_url TEXT,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  sponsor TEXT DEFAULT '',
  prize_summary TEXT DEFAULT '',
  arv_usd INTEGER,
  categories TEXT NOT NULL DEFAULT '[]',
  difficulty TEXT NOT NULL DEFAULT 'easy',
  platform TEXT NOT NULL DEFAULT 'generic',
  frequency TEXT NOT NULL DEFAULT 'once',
  ends_at INTEGER,
  status TEXT NOT NULL DEFAULT 'queued',
  entered_count INTEGER NOT NULL DEFAULT 0,
  last_action_at INTEGER,
  next_entry_at INTEGER,
  prev_state TEXT,
  instructions TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sweeps_queue ON sweeps(status, difficulty, ends_at);
CREATE INDEX IF NOT EXISTS idx_sweeps_next ON sweeps(status, next_entry_at);

CREATE TABLE IF NOT EXISTS recipes (
  host TEXT PRIMARY KEY,
  recipe_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS source_state (
  source TEXT PRIMARY KEY,
  last_run_at INTEGER DEFAULT 0,
  last_ok_at INTEGER DEFAULT 0,
  backoff_until INTEGER DEFAULT 0,
  last_error TEXT DEFAULT '',
  items_added INTEGER DEFAULT 0
);
