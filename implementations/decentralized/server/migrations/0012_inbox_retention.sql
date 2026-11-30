-- This migration rebuilds the inbox_messages table to introduce AUTOINCREMENT
-- for message_seq, which prevents reuse of deleted sequence numbers.
-- This is important for keeping cursors valid after collection
-- of expired messages.

-- Preserve child rows before rebuilding the parent table, otherwise
-- they will be automatically deleted by foreign keys.
CREATE TABLE inbox_message_tags_backup AS SELECT * FROM inbox_message_tags;
CREATE TABLE inbox_message_pins_backup AS SELECT * FROM inbox_message_pins;

-- Add AUTOINCREMENT to the table
CREATE TABLE inbox_messages_new (
    message_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id TEXT NOT NULL,
    inbox_seq INTEGER NOT NULL,
    hash BLOB NOT NULL UNIQUE,
    tags BLOB NOT NULL,
    object TEXT NOT NULL,
    metadata BLOB NOT NULL,
    created_at INTEGER,

    UNIQUE (inbox_seq, message_id),
    FOREIGN KEY (inbox_seq) REFERENCES inboxes(inbox_seq) ON DELETE CASCADE
) STRICT;
-- Copy the old table in
INSERT INTO inbox_messages_new SELECT * FROM inbox_messages;

-- Drop the old tables
DROP TABLE inbox_message_tags;
DROP TABLE inbox_messages;
ALTER TABLE inbox_messages_new RENAME TO inbox_messages;

-- Add WITHOUT ROWID to inbox_message_tags to avoid a separate rowid
-- and primary-key index. This saves one index write for each tag inserted.
CREATE TABLE inbox_message_tags (
    message_seq INTEGER NOT NULL,
    tag BLOB NOT NULL,
    inbox_seq INTEGER NOT NULL,

    PRIMARY KEY (message_seq, tag),
    FOREIGN KEY (message_seq) REFERENCES inbox_messages(message_seq) ON DELETE CASCADE,
    FOREIGN KEY (inbox_seq) REFERENCES inboxes(inbox_seq) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

INSERT INTO inbox_message_tags SELECT * FROM inbox_message_tags_backup;
INSERT INTO inbox_message_pins SELECT * FROM inbox_message_pins_backup;
DROP TABLE inbox_message_tags_backup;
DROP TABLE inbox_message_pins_backup;

-- Restore the indexes
CREATE INDEX idx_inbox_messages_by_seq ON inbox_messages(inbox_seq, message_seq ASC);
CREATE INDEX idx_expiring_messages ON inbox_messages(created_at, message_seq);
CREATE INDEX idx_inbox_message_tags ON inbox_message_tags(inbox_seq, tag, message_seq ASC);
