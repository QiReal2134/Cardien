-- ============================================================================
-- 0015_perf_user_follow_indexes.sql · B-Tree Indexes for Exact Nickname Lookup
-- and Sorted Follower/Following Pagination
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_users_name_created
  ON users (name, created_at, id);

CREATE INDEX IF NOT EXISTS idx_follows_follower_created
  ON follows (follower_id, created_at);

CREATE INDEX IF NOT EXISTS idx_follows_following_created
  ON follows (following_id, created_at);
