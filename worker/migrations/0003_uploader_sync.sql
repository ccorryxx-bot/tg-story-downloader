-- Uploader accounts now come from the UPLOADER_SESSIONS GitHub secret. A sync
-- workflow reports who each session belongs to; these columns hold the result.
ALTER TABLE uploaders ADD COLUMN username TEXT;
ALTER TABLE uploaders ADD COLUMN display_name TEXT;
ALTER TABLE uploaders ADD COLUMN session_ok INT;                      -- NULL unchecked, 1 alive, 0 dead
ALTER TABLE uploaders ADD COLUMN session_error TEXT;
ALTER TABLE uploaders ADD COLUMN checked_at TEXT;
ALTER TABLE uploaders ADD COLUMN secret_missing INT NOT NULL DEFAULT 0; -- label no longer in the secret
ALTER TABLE uploaders ADD COLUMN post_visibility TEXT NOT NULL DEFAULT 'public'; -- public | contacts | close_friends
