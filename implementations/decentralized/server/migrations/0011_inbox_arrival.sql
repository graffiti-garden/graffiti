-- Record inbox arrival times in milliseconds.
ALTER TABLE inbox_messages ADD COLUMN created_at INTEGER;
