-- ============================================================================
-- 0001_initial_pg.sql · Cardien v2.0 PostgreSQL Initial DDL Migration
-- Idempotent, transaction-safe schema matching server/db/schema.ts
-- Supports Supabase PostgreSQL (with pg_trgm GIN indexes) AND PGlite tests.
-- ============================================================================

-- Gracefully enable pg_trgm when available (Supabase / standard PG);
-- falls back cleanly in minimal WASM PGlite environments without aborting the tx.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION
  WHEN undefined_file OR feature_not_supported OR insufficient_privilege THEN
    RAISE NOTICE 'pg_trgm extension unavailable in this environment; skipping trigram GIN indexes';
END
$$;

-- 1. site_config
CREATE TABLE IF NOT EXISTS site_config (
  key         VARCHAR(64) PRIMARY KEY,
  value       JSONB NOT NULL DEFAULT '{}'::jsonb,
  initialized BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. users (renamed from reserved keyword `user`)
CREATE TABLE IF NOT EXISTS users (
  id                VARCHAR(64) PRIMARY KEY,
  student_id        VARCHAR(64) NOT NULL UNIQUE,
  email             VARCHAR(191) NOT NULL UNIQUE,
  name              VARCHAR(128) NOT NULL,
  password_hash     TEXT NOT NULL,
  role              VARCHAR(32) NOT NULL DEFAULT 'user',
  level             SMALLINT NOT NULL DEFAULT 1,
  exp               INTEGER NOT NULL DEFAULT 0,
  name_color        VARCHAR(32) NOT NULL DEFAULT '#5E5E5E',
  badge             VARCHAR(64),
  special_title     VARCHAR(64),
  permissions       BIGINT NOT NULL DEFAULT 31,
  is_banned         BOOLEAN NOT NULL DEFAULT FALSE,
  last_checkin_date VARCHAR(32),
  checkin_streak    INTEGER NOT NULL DEFAULT 0,
  total_checkins    INTEGER NOT NULL DEFAULT 0,
  invite_used_count INTEGER NOT NULL DEFAULT 0,
  invited_by        VARCHAR(64),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_users_level_range CHECK (level >= 1 AND level <= 6),
  CONSTRAINT chk_users_exp_nonneg CHECK (exp >= 0),
  CONSTRAINT chk_users_permissions_nonneg CHECK (permissions >= 0)
);

CREATE INDEX IF NOT EXISTS idx_users_created_at ON users (created_at DESC);

-- 3. sessions (stores SHA-256 hex token_hash only; never plaintext tokens)
CREATE TABLE IF NOT EXISTS sessions (
  id         VARCHAR(64) PRIMARY KEY,
  token_hash CHAR(64) NOT NULL UNIQUE,
  user_id    VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip_address VARCHAR(64),
  user_agent VARCHAR(512),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_created ON sessions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

-- 4. auth_lockout (keyed by account_hash:ip_hash)
CREATE TABLE IF NOT EXISTS auth_lockout (
  lock_key   VARCHAR(128) PRIMARY KEY,
  failures   INTEGER NOT NULL DEFAULT 0,
  lock_until TIMESTAMPTZ,
  reset_at   TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_lockout_reset_at ON auth_lockout (reset_at ASC);

-- 5. blocks
CREATE TABLE IF NOT EXISTS blocks (
  id           VARCHAR(64) PRIMARY KEY,
  slug         VARCHAR(64) NOT NULL UNIQUE,
  name         VARCHAR(128) NOT NULL,
  description  VARCHAR(500) NOT NULL DEFAULT '',
  is_anonymous BOOLEAN NOT NULL DEFAULT FALSE,
  is_private   BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_blocks_sort_order ON blocks (sort_order ASC, created_at ASC);

-- 6. block_members
CREATE TABLE IF NOT EXISTS block_members (
  block_id    VARCHAR(64) NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  user_id     VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permissions BIGINT NOT NULL DEFAULT 1,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (block_id, user_id),
  CONSTRAINT chk_block_members_permissions_nonneg CHECK (permissions >= 0)
);

CREATE INDEX IF NOT EXISTS idx_block_members_user_id ON block_members (user_id);

-- 7. posts (root posts have parent_id IS NULL; comments reference parent_id)
CREATE TABLE IF NOT EXISTS posts (
  id            VARCHAR(64) PRIMARY KEY,
  author_id     VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  block_id      VARCHAR(64) REFERENCES blocks(id) ON DELETE SET NULL,
  parent_id     VARCHAR(64),
  title         VARCHAR(255) NOT NULL DEFAULT '',
  content       TEXT NOT NULL,
  media_ids     JSONB NOT NULL DEFAULT '[]'::jsonb,
  poll_json     JSONB,
  is_anonymous  BOOLEAN NOT NULL DEFAULT FALSE,
  visibility    VARCHAR(32) NOT NULL DEFAULT 'public',
  is_pinned     BOOLEAN NOT NULL DEFAULT FALSE,
  status        VARCHAR(32) NOT NULL DEFAULT 'published',
  review_reason TEXT,
  like_count    INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  report_count  INTEGER NOT NULL DEFAULT 0,
  is_deleted    BOOLEAN NOT NULL DEFAULT FALSE,
  is_archived   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_posts_parent FOREIGN KEY (parent_id) REFERENCES posts(id) ON DELETE CASCADE,
  CONSTRAINT chk_posts_visibility CHECK (visibility IN ('public', 'private', 'selected')),
  CONSTRAINT chk_posts_status CHECK (status IN ('published', 'pending', 'rejected', 'folded')),
  CONSTRAINT chk_posts_counts_nonneg CHECK (like_count >= 0 AND comment_count >= 0 AND report_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_posts_feed
  ON posts (parent_id, is_deleted, is_archived, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_block_feed
  ON posts (block_id, parent_id, is_deleted, is_archived, status, is_pinned DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_pinned
  ON posts (is_pinned, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_parent_live
  ON posts (parent_id, is_deleted, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_posts_author
  ON posts (author_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_status_created
  ON posts (status, parent_id, is_deleted, created_at DESC);

-- 8. post_visibility_allow
CREATE TABLE IF NOT EXISTS post_visibility_allow (
  post_id VARCHAR(64) NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_post_vis_allow_user_id ON post_visibility_allow (user_id);

-- 9. post_likes
CREATE TABLE IF NOT EXISTS post_likes (
  user_id     VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type VARCHAR(32) NOT NULL DEFAULT 'post',
  target_id   VARCHAR(64) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, target_type, target_id)
);

CREATE INDEX IF NOT EXISTS idx_post_likes_target ON post_likes (target_type, target_id);

-- 10. bookmarks
CREATE TABLE IF NOT EXISTS bookmarks (
  user_id    VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id    VARCHAR(64) NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, post_id)
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_user_created ON bookmarks (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bookmarks_post_id ON bookmarks (post_id);

-- 11. follows
CREATE TABLE IF NOT EXISTS follows (
  follower_id  VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  following_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (follower_id, following_id)
);

CREATE INDEX IF NOT EXISTS idx_follows_following_id ON follows (following_id);

-- 12. votes
CREATE TABLE IF NOT EXISTS votes (
  id           VARCHAR(64) PRIMARY KEY,
  author_id    VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id      VARCHAR(64) REFERENCES posts(id) ON DELETE CASCADE,
  title        VARCHAR(255) NOT NULL,
  options_json JSONB NOT NULL,
  expires_at   TIMESTAMPTZ,
  is_deleted   BOOLEAN NOT NULL DEFAULT FALSE,
  is_archived  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_votes_post_id ON votes (post_id);

-- 13. vote_records
CREATE TABLE IF NOT EXISTS vote_records (
  vote_id      VARCHAR(64) NOT NULL REFERENCES votes(id) ON DELETE CASCADE,
  user_id      VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option_index INTEGER NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (vote_id, user_id),
  CONSTRAINT chk_vote_records_option_nonneg CHECK (option_index >= 0)
);

-- 14. pinned_items
CREATE TABLE IF NOT EXISTS pinned_items (
  id          VARCHAR(64) PRIMARY KEY,
  target_type VARCHAR(32) NOT NULL,
  target_id   VARCHAR(64) NOT NULL,
  pinned_by   VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  expires_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pinned_items_target ON pinned_items (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_pinned_items_expires ON pinned_items (expires_at, created_at DESC);

-- 15. chat_messages
CREATE TABLE IF NOT EXISTS chat_messages (
  id                VARCHAR(64) PRIMARY KEY,
  room_id           VARCHAR(64) NOT NULL DEFAULT 'public',
  author_id         VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reply_to_id       VARCHAR(64),
  content           TEXT NOT NULL,
  moderation_status VARCHAR(32) NOT NULL DEFAULT 'approved',
  is_deleted        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_chat_messages_mod_status CHECK (moderation_status IN ('approved', 'pending', 'recalled', 'blocked'))
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_room_time
  ON chat_messages (room_id, is_deleted, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_author
  ON chat_messages (author_id);
CREATE INDEX IF NOT EXISTS idx_chat_messages_active_time
  ON chat_messages (is_deleted, created_at DESC, room_id, author_id);

-- 16. user_checkins
CREATE TABLE IF NOT EXISTS user_checkins (
  id           VARCHAR(64) PRIMARY KEY,
  user_id      VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  checkin_date VARCHAR(32) NOT NULL,
  streak       INTEGER NOT NULL DEFAULT 1,
  exp_gained   INTEGER NOT NULL DEFAULT 15,
  luck_value   INTEGER,
  daily_quote  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_checkins_user_date ON user_checkins (user_id, checkin_date);
CREATE INDEX IF NOT EXISTS idx_user_checkins_user_date ON user_checkins (user_id, checkin_date DESC);

-- 17. forbidden_words
CREATE TABLE IF NOT EXISTS forbidden_words (
  id         VARCHAR(64) PRIMARY KEY,
  word       VARCHAR(128) NOT NULL UNIQUE,
  category   VARCHAR(32) NOT NULL DEFAULT 'general',
  action     VARCHAR(32) NOT NULL DEFAULT 'review',
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_forbidden_words_action CHECK (action IN ('block', 'review', 'replace'))
);

CREATE INDEX IF NOT EXISTS idx_forbidden_words_enabled ON forbidden_words (is_enabled, action);

-- 18. ip_access_logs
CREATE TABLE IF NOT EXISTS ip_access_logs (
  ip              VARCHAR(64) PRIMARY KEY,
  hit_count       INTEGER NOT NULL DEFAULT 1,
  blocked_count   INTEGER NOT NULL DEFAULT 0,
  last_method     VARCHAR(16) NOT NULL DEFAULT 'GET',
  last_path       VARCHAR(255) NOT NULL DEFAULT '/',
  last_user_agent VARCHAR(255) NOT NULL DEFAULT '',
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ip_access_logs_last_seen ON ip_access_logs (last_seen_at DESC);

-- 19. audit_logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id          VARCHAR(64) PRIMARY KEY,
  actor_id    VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  actor_name  VARCHAR(128) NOT NULL DEFAULT '系统',
  action      VARCHAR(64) NOT NULL,
  target_type VARCHAR(64) NOT NULL,
  target_id   VARCHAR(64),
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_target ON audit_logs (target_type, target_id);

-- 20. media_assets (Cloudflare R2 quarantine -> approved + SHA-256 dedup)
CREATE TABLE IF NOT EXISTS media_assets (
  id           VARCHAR(64) PRIMARY KEY,
  uploader_id  VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  r2_key       VARCHAR(512) NOT NULL UNIQUE,
  sha256       CHAR(64) NOT NULL,
  mime_type    VARCHAR(64) NOT NULL,
  size_bytes   BIGINT NOT NULL,
  visibility   VARCHAR(16) NOT NULL DEFAULT 'public',
  status       VARCHAR(16) NOT NULL DEFAULT 'quarantine',
  mod_provider VARCHAR(32),
  mod_detail   JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_media_assets_visibility CHECK (visibility IN ('public', 'private')),
  CONSTRAINT chk_media_assets_status CHECK (status IN ('quarantine', 'approved', 'review', 'blocked')),
  CONSTRAINT chk_media_assets_size_nonneg CHECK (size_bytes >= 0)
);

CREATE INDEX IF NOT EXISTS idx_media_assets_sha256_status ON media_assets (sha256, status);
CREATE INDEX IF NOT EXISTS idx_media_assets_uploader ON media_assets (uploader_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_assets_status_created ON media_assets (status, created_at ASC);

-- 21. content_reports (deduplicated community reports for auto-fold circuit breaker)
CREATE TABLE IF NOT EXISTS content_reports (
  id          VARCHAR(64) PRIMARY KEY,
  target_type VARCHAR(32) NOT NULL,
  target_id   VARCHAR(64) NOT NULL,
  reporter_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason_code VARCHAR(64) NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  status      VARCHAR(32) NOT NULL DEFAULT 'open',
  resolved_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_content_reports_target_type CHECK (target_type IN ('post', 'comment', 'chat_message')),
  CONSTRAINT chk_content_reports_status CHECK (status IN ('open', 'resolved', 'dismissed'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_content_reports_target_reporter
  ON content_reports (target_type, target_id, reporter_id);
CREATE INDEX IF NOT EXISTS idx_content_reports_target_status
  ON content_reports (target_type, target_id, status);
CREATE INDEX IF NOT EXISTS idx_content_reports_status_created
  ON content_reports (status, created_at DESC);

-- 22. moderation_logs (four-layer moderation audit trail)
CREATE TABLE IF NOT EXISTS moderation_logs (
  id           VARCHAR(64) PRIMARY KEY,
  target_type  VARCHAR(32) NOT NULL,
  target_id    VARCHAR(64) NOT NULL,
  stage        VARCHAR(32) NOT NULL,
  decision     VARCHAR(32) NOT NULL,
  risk_tags    JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_snapshot TEXT,
  detail       JSONB,
  operator_id  VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_moderation_logs_stage CHECK (stage IN ('local_ac', 'tms', 'ims', 'llm', 'human', 'report_fold')),
  CONSTRAINT chk_moderation_logs_decision CHECK (decision IN ('pass', 'review', 'block', 'replace', 'fold', 'approve', 'reject'))
);

CREATE INDEX IF NOT EXISTS idx_moderation_logs_target
  ON moderation_logs (target_type, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_moderation_logs_created_at
  ON moderation_logs (created_at DESC);

-- 23. direct_messages (1-to-1 private messages)
CREATE TABLE IF NOT EXISTS direct_messages (
  id           VARCHAR(64) PRIMARY KEY,
  sender_id    VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content      TEXT NOT NULL,
  is_read      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dm_pair_created
  ON direct_messages (sender_id, recipient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dm_recipient_unread
  ON direct_messages (recipient_id, is_read, created_at DESC);

-- 24. notifications (in-app notifications)
CREATE TABLE IF NOT EXISTS notifications (
  id         VARCHAR(64) PRIMARY KEY,
  user_id    VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id   VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  type       VARCHAR(32) NOT NULL DEFAULT 'system',
  title      VARCHAR(200) NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  link       VARCHAR(255),
  is_read    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read
  ON notifications (user_id, is_read, created_at DESC);

ALTER TABLE posts ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_used_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by VARCHAR(64);

-- 24. invite_codes
CREATE TABLE IF NOT EXISTS invite_codes (
  id         VARCHAR(64) PRIMARY KEY,
  code       VARCHAR(32) NOT NULL UNIQUE,
  creator_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  max_uses   INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  note       VARCHAR(64),
  is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_invite_codes_max_uses_pos CHECK (max_uses >= 1),
  CONSTRAINT chk_invite_codes_used_nonneg CHECK (used_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_invite_codes_creator_created
  ON invite_codes (creator_id, created_at DESC);

-- Trigram GIN indexes for millisecond Chinese & substring ILIKE search
-- Guarded on pg_extension so PGlite tests stay 100% compatible.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS idx_posts_title_trgm ON posts USING GIN (title gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_posts_content_trgm ON posts USING GIN (content gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS idx_users_name_trgm ON users USING GIN (name gin_trgm_ops);
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'student_id'
    ) THEN
      CREATE INDEX IF NOT EXISTS idx_users_student_id_trgm ON users USING GIN (student_id gin_trgm_ops);
    END IF;
  END IF;
END
$$;
