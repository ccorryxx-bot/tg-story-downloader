-- Reconstructed from the live D1: this migration was applied on 2026-12-05
-- (see d1_migrations) but its file never reached git. Schema only — kept so a
-- fresh database ends up identical to production.
ALTER TABLE schedules ADD COLUMN pool_id INT;          -- optional: draw only from this pool
ALTER TABLE schedules ADD COLUMN last_fired_at TEXT;   -- last time the scheduler queued a post
ALTER TABLE schedules ADD COLUMN last_error TEXT;      -- why the last slot produced no post
