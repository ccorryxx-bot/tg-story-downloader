-- How many stories an uploader posts per local day: a fixed number (min = max)
-- or a random pick in [min, max] made once per day. New schedules default to 2-3.
ALTER TABLE schedules ADD COLUMN posts_min INT NOT NULL DEFAULT 2;
ALTER TABLE schedules ADD COLUMN posts_max INT NOT NULL DEFAULT 3;

-- Schedules that already exist fired exactly one post per time slot
-- (posts_per_day = number of slots): keep that behaviour for them.
UPDATE schedules SET posts_min = MAX(1, posts_per_day), posts_max = MAX(1, posts_per_day);
