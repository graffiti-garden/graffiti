// Use the same 30-day window for entry retention and cursor validity, so a
// continuation cannot silently skip unread entries that have expired.
export const INBOX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Compare arrival and expiry using the same database clock, in milliseconds.
export const DATABASE_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

// Only shared-inbox entries (inbox_seq = 0) expire;
// personal inboxes are exempt for now.
// A pin from any account keeps an entry alive, regardless of its age.
export const EXPIRED_MESSAGE_SQL = `
  m.inbox_seq = 0
  AND m.created_at <= ${DATABASE_NOW_MS} - ${INBOX_RETENTION_MS}
  AND NOT EXISTS (
    SELECT 1
    FROM inbox_message_pins p
    WHERE p.message_seq = m.message_seq
  )
`;

// This is a function that will be periodically called to expire
// unpinned messages from inboxes.
// It is used in the worker's scheduled() handler.
export async function collectExpiredMessages(database: D1Database) {
  while (true) {
    // Select and delete eligible entries in batches of 1000.
    const result = await database
      .prepare(`
        DELETE FROM inbox_messages
        WHERE message_seq IN (
          SELECT m.message_seq
          FROM inbox_messages m
          WHERE ${EXPIRED_MESSAGE_SQL}
          LIMIT 1000
        )
      `)
      .run();

    // Keep draining batches until done.
    if (result.meta.changes === 0) return;
  }
}
