-- ============================================================================
-- 0004_perf_indexes.sql · High-Concurrency Query Indexes (Partial + GIN + DM)
-- Idempotent indexes tuned for feed, comments, chat polling, DMs & private media.
-- ============================================================================

-- 1. Partial index for live published root posts (much smaller & faster than full-table index)
CREATE INDEX IF NOT EXISTS idx_posts_live_root_created
  ON posts (created_at DESC)
  WHERE parent_id IS NULL AND is_deleted = FALSE AND is_archived = FALSE AND status = 'published';

CREATE INDEX IF NOT EXISTS idx_posts_live_block_created
  ON posts (block_id, is_pinned DESC, created_at DESC)
  WHERE parent_id IS NULL AND is_deleted = FALSE AND is_archived = FALSE AND status = 'published';

-- 2. Partial index for live published comments ordered chronologically
CREATE INDEX IF NOT EXISTS idx_posts_live_comments
  ON posts (parent_id, created_at ASC)
  WHERE parent_id IS NOT NULL AND is_deleted = FALSE AND status = 'published';

-- 3. GIN index on JSONB media_ids for O(log N) private media ownership/reference lookup
CREATE INDEX IF NOT EXISTS idx_posts_media_ids_gin
  ON posts USING GIN (media_ids);

-- 4. Partial indexes for hot chat room delta-polling & recall checks
CREATE INDEX IF NOT EXISTS idx_chat_messages_room_live_poll
  ON chat_messages (room_id, created_at DESC, id DESC)
  WHERE is_deleted = FALSE AND moderation_status = 'approved';

CREATE INDEX IF NOT EXISTS idx_chat_messages_room_recalled
  ON chat_messages (room_id, created_at DESC)
  WHERE is_deleted = TRUE;

-- 5. Reverse pair index for bidirectional DM threads & marking unread messages read
CREATE INDEX IF NOT EXISTS idx_dm_recipient_sender_created
  ON direct_messages (recipient_id, sender_id, created_at DESC);

-- 6. Chronological notifications feed index per user (avoids sort when not filtering is_read)
CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON notifications (user_id, created_at DESC);
