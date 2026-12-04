-- No running Worker reads or writes entry_window_truncated since the
-- previous deploy. Its own CHECK goes with it; nothing else references it.
ALTER TABLE feeds DROP COLUMN entry_window_truncated;
