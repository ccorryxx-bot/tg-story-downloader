-- Initial dashboard schema.
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY,
  telegram_username TEXT UNIQUE NOT NULL,
  peer_id INTEGER,
  active INT DEFAULT 1,
  poll_minutes INT DEFAULT 30,
  visibility TEXT,
  fail_streak INT DEFAULT 0,
  last_polled_at TEXT,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS stories (
  id INTEGER PRIMARY KEY,
  source_id INT REFERENCES sources(id),
  story_id INT NOT NULL,
  media_type TEXT,
  r2_key TEXT,
  thumb_key TEXT,
  width INT,
  height INT,
  duration REAL,
  size_bytes INT,
  caption TEXT,
  captured_at TEXT,
  expires_at TEXT,
  used_count INT DEFAULT 0,
  last_used_at TEXT,
  status TEXT DEFAULT 'ready',
  UNIQUE(source_id, story_id)
);

CREATE TABLE IF NOT EXISTS pools (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  source_id INT REFERENCES sources(id),
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS uploaders (
  id INTEGER PRIMARY KEY,
  label TEXT UNIQUE NOT NULL,
  tg_user_id INT,
  status TEXT DEFAULT 'active',
  cooldown_days INT DEFAULT 7,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS uploader_pools (
  uploader_id INT,
  pool_id INT,
  weight INT DEFAULT 1,
  PRIMARY KEY (uploader_id, pool_id)
);

CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY,
  uploader_id INT REFERENCES uploaders(id),
  times_local_json TEXT NOT NULL DEFAULT '[]',
  tz TEXT DEFAULT 'Asia/Yangon',
  posts_per_day INT DEFAULT 2,
  jitter_seconds INT DEFAULT 300,
  mode TEXT DEFAULT 'approve',
  active INT DEFAULT 1,
  next_run_at TEXT
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  uploader_id INT,
  story_id INT,
  scheduled_for TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  attempts INT DEFAULT 0,
  error TEXT,
  tg_story_id INT,
  created_at TEXT,
  UNIQUE(uploader_id, scheduled_for)
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  kind TEXT,
  ref_id INT,
  status TEXT,
  detail TEXT,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX IF NOT EXISTS idx_posts_status ON posts(status, scheduled_for);
CREATE INDEX IF NOT EXISTS idx_stories_source ON stories(source_id, status);
