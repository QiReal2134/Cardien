-- Existing titled posts and older clients retain the article format.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS post_kind VARCHAR(16) NOT NULL DEFAULT 'article';
--> statement-breakpoint
DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'posts'::regclass AND conname = 'chk_posts_kind') THEN
    ALTER TABLE posts ADD CONSTRAINT chk_posts_kind CHECK (post_kind IN ('moment', 'article'));
  END IF;
END $migration$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_posts_kind_feed
  ON posts (post_kind, COALESCE(published_at, created_at) DESC, id ASC)
  WHERE parent_id IS NULL AND is_deleted = FALSE AND is_archived = FALSE AND status = 'published';
