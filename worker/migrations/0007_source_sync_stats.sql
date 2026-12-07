-- What the last whole-account download run saw on a source, reported by the
-- Actions runner (POST /api/ingest/source/:id/sync). Drives the "up to date"
-- badge on the Sources page.
--   last_seen_count    stories visible on Telegram (live + pinned archive)
--   last_new_count     stories newly stored by that run
--   last_missing_count visible stories that still are NOT stored (failed uploads)
--   last_synced_at     when that run finished
-- NULL = the source has not been checked since this column existed.
ALTER TABLE sources ADD COLUMN last_seen_count INT;
ALTER TABLE sources ADD COLUMN last_new_count INT;
ALTER TABLE sources ADD COLUMN last_missing_count INT;
ALTER TABLE sources ADD COLUMN last_synced_at TEXT;
