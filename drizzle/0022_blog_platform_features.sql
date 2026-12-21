-- 0022_blog_platform_features.sql
-- Adds blog IA (tags, post_tags, post_revisions, custom_pages, slug, series, drafts, scheduled publish, custom SEO),
-- OAuth2 linked accounts, SMTP email verification & subscriptions, runtime extensions, and rich media kinds.

-- 1. users: email & notification preferences
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email VARCHAR(255),
  ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS email_notify_reply BOOLEAN NOT NULL DEFAULT TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email
  ON users (email)
  WHERE email IS NOT NULL;

-- 2. posts: slug, series, scheduled/published timestamps, TOC flag, custom SEO, draft/scheduled statuses
ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS slug VARCHAR(120),
  ADD COLUMN IF NOT EXISTS series_name VARCHAR(80),
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS toc_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS custom_seo JSONB;

UPDATE posts
SET published_at = created_at
WHERE published_at IS NULL AND status = 'published';

ALTER TABLE posts DROP CONSTRAINT IF EXISTS chk_posts_status;
ALTER TABLE posts
  ADD CONSTRAINT chk_posts_status
  CHECK (status IN ('published', 'pending', 'rejected', 'folded', 'draft', 'scheduled'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_posts_slug
  ON posts (slug)
  WHERE slug IS NOT NULL AND is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_posts_scheduled_due
  ON posts (scheduled_at)
  WHERE parent_id IS NULL AND is_deleted = FALSE AND status = 'scheduled';

CREATE INDEX IF NOT EXISTS idx_posts_published_at
  ON posts (published_at DESC, created_at DESC)
  WHERE parent_id IS NULL AND is_deleted = FALSE AND is_archived = FALSE AND status = 'published';

CREATE INDEX IF NOT EXISTS idx_posts_series
  ON posts (series_name, created_at DESC)
  WHERE parent_id IS NULL AND is_deleted = FALSE AND series_name IS NOT NULL;

-- 3. media_assets: support audio/video/document attachments alongside images
ALTER TABLE media_assets
  ADD COLUMN IF NOT EXISTS media_kind VARCHAR(16) NOT NULL DEFAULT 'image',
  ADD COLUMN IF NOT EXISTS original_name VARCHAR(255);

ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS chk_media_assets_kind;
ALTER TABLE media_assets
  ADD CONSTRAINT chk_media_assets_kind
  CHECK (media_kind IN ('image', 'audio', 'video', 'file'));

-- 4. tags & post_tags
CREATE TABLE IF NOT EXISTS tags (
  id VARCHAR(64) PRIMARY KEY,
  slug VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(64) NOT NULL,
  description VARCHAR(240) NOT NULL DEFAULT '',
  color VARCHAR(16) NOT NULL DEFAULT '#376bb3',
  post_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_tags_post_count_nonneg CHECK (post_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_tags_post_count ON tags (post_count DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS post_tags (
  post_id VARCHAR(64) NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag_id VARCHAR(64) NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_post_tags_tag_id ON post_tags (tag_id);

-- 5. post_revisions (edit history & rollback)
CREATE TABLE IF NOT EXISTS post_revisions (
  id VARCHAR(64) PRIMARY KEY,
  post_id VARCHAR(64) NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  editor_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  version INTEGER NOT NULL,
  title VARCHAR(255) NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  summary VARCHAR(240) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_post_revisions_post_version UNIQUE (post_id, version),
  CONSTRAINT chk_post_revisions_version_pos CHECK (version >= 1)
);

CREATE INDEX IF NOT EXISTS idx_post_revisions_post_created ON post_revisions (post_id, version DESC, created_at DESC);

-- 6. custom_pages (standalone pages such as /page/about, /page/friends)
CREATE TABLE IF NOT EXISTS custom_pages (
  id VARCHAR(64) PRIMARY KEY,
  slug VARCHAR(64) NOT NULL UNIQUE,
  title VARCHAR(120) NOT NULL,
  content TEXT NOT NULL,
  summary VARCHAR(240) NOT NULL DEFAULT '',
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  show_in_nav BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 100,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_custom_pages_nav ON custom_pages (is_published, show_in_nav, sort_order, created_at);

-- 7. user_oauth_accounts (GitHub / Google / OIDC / CAS external logins)
CREATE TABLE IF NOT EXISTS user_oauth_accounts (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider VARCHAR(32) NOT NULL,
  provider_user_id VARCHAR(128) NOT NULL,
  provider_username VARCHAR(128),
  provider_email VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_oauth_provider_uid UNIQUE (provider, provider_user_id)
);

CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user_id ON user_oauth_accounts (user_id);

-- 8. email_verification_codes
CREATE TABLE IF NOT EXISTS email_verification_codes (
  email VARCHAR(255) PRIMARY KEY,
  purpose VARCHAR(32) NOT NULL DEFAULT 'register',
  code_hash CHAR(64) NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_email_verification_attempts_nonneg CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS idx_email_verification_expires_at ON email_verification_codes (expires_at);

-- 9. email_subscriptions (newsletter & notifications)
CREATE TABLE IF NOT EXISTS email_subscriptions (
  id VARCHAR(64) PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  user_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'active',
  unsubscribe_token CHAR(64) NOT NULL UNIQUE,
  confirm_token CHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_email_subscriptions_status CHECK (status IN ('pending', 'active', 'unsubscribed'))
);

CREATE INDEX IF NOT EXISTS idx_email_subscriptions_status ON email_subscriptions (status, created_at DESC);

-- 10. runtime_extensions (dynamic webhooks & declarative widgets)
CREATE TABLE IF NOT EXISTS runtime_extensions (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_status VARCHAR(32),
  last_error TEXT,
  last_triggered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_runtime_extensions_kind CHECK (kind IN ('webhook', 'widget'))
);

CREATE INDEX IF NOT EXISTS idx_runtime_extensions_kind_enabled ON runtime_extensions (kind, enabled, created_at);
