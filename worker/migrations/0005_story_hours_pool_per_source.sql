-- 1) How long a posted story stays up. Telegram allows 6 / 12 / 24 / 48 hours
--    (the longer/shorter choices are a Premium feature, 24 h is the free default).
ALTER TABLE uploaders ADD COLUMN story_hours INT NOT NULL DEFAULT 12;
-- Filled by the sync runner from Telegram (NULL = not checked yet).
ALTER TABLE uploaders ADD COLUMN is_premium INT;

-- 2) A pool is "everything one source account posted", so it is shown by the
--    source's Telegram name. The downloader reports the name on each run.
ALTER TABLE sources ADD COLUMN display_name TEXT;

-- One pool per source: name it after the source and give every source its pool.
UPDATE pools
   SET name = '@' || (SELECT telegram_username FROM sources WHERE sources.id = pools.source_id)
 WHERE source_id IS NOT NULL;

INSERT INTO pools (name, source_id, created_at)
SELECT '@' || s.telegram_username, s.id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM sources s
 WHERE NOT EXISTS (SELECT 1 FROM pools p WHERE p.source_id = s.id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pools_one_per_source ON pools(source_id) WHERE source_id IS NOT NULL;
