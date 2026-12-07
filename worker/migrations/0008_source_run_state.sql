-- Live state of the latest download run of a source, for the Sources page.
--   run_state        queued (Worker dispatched it) -> running (runner started)
--                    -> done | failed (runner reported back)
--   run_detail       short human note, e.g. "3 new stories stored" / "session not authorized"
--   run_started_at   dispatch time, then runner start time
--   run_finished_at  when done / failed was reported
-- NULL run_state = no run since this column existed. A queued/running row older than
-- ~25 min is treated as stale (the job timeout is 20 min), so a lost runner can never
-- block the Download now button for good.
ALTER TABLE sources ADD COLUMN run_state TEXT;
ALTER TABLE sources ADD COLUMN run_detail TEXT;
ALTER TABLE sources ADD COLUMN run_started_at TEXT;
ALTER TABLE sources ADD COLUMN run_finished_at TEXT;
