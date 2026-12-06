-- ============================================================================
-- 0004_review_hardening.sql · Schema Integrity Constraints & Index Cleanup
-- Idempotent migration for fresh and existing PostgreSQL databases.
-- ============================================================================

-- 1. GIN index on posts.media_ids for fast JSONB containment queries
CREATE INDEX IF NOT EXISTS idx_posts_media_ids_gin
  ON posts USING GIN (media_ids);

-- 2. Drop redundant non-unique index superseded by uq_user_checkins_user_date
DROP INDEX IF EXISTS idx_user_checkins_user_date;

-- 3. Integrity CHECK constraints (guarded for idempotency)
DO $$
BEGIN
  ALTER TABLE posts
    ADD CONSTRAINT chk_posts_view_count_nonneg CHECK (view_count >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE invite_codes
    ADD CONSTRAINT chk_invite_codes_used_lte_max CHECK (used_count <= max_uses);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE users
    ADD CONSTRAINT chk_users_role_valid CHECK (role IN ('user', 'admin', 'super_admin'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE follows
    ADD CONSTRAINT chk_follows_not_self CHECK (follower_id <> following_id);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
