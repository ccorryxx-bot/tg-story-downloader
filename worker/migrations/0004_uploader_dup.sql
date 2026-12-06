-- One Telegram account can sit under several keys of the UPLOADER_SESSIONS secret.
-- The sync keeps a single canonical row per account and points the extra key rows here.
ALTER TABLE uploaders ADD COLUMN dup_of INT;
