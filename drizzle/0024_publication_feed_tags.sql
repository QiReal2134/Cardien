-- The editor and the tag manager resolve names independently from URL slugs.
-- Existing boards may have changed visibility since their tags were counted.
DO $migration$
BEGIN
  IF to_regclass('public.idx_tags_lower_name') IS NULL THEN
    WITH counts AS (
      SELECT pt.tag_id, count(*)::integer AS n
      FROM post_tags pt JOIN posts p ON p.id = pt.post_id
      LEFT JOIN blocks b ON b.id = p.block_id
      WHERE p.parent_id IS NULL AND p.status = 'published' AND p.visibility = 'public'
        AND NOT p.is_deleted AND NOT p.is_archived AND (p.block_id IS NULL OR NOT b.is_private)
      GROUP BY pt.tag_id
    )
    UPDATE tags t SET post_count = COALESCE(c.n, 0)
      FROM tags existing LEFT JOIN counts c ON c.tag_id = existing.id
      WHERE existing.id = t.id AND t.post_count IS DISTINCT FROM COALESCE(c.n, 0);
    CREATE INDEX idx_tags_lower_name ON tags (LOWER(name));
  END IF;
END $migration$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_posts_publication_feed
  ON posts (is_pinned DESC, COALESCE(published_at, created_at) DESC, id ASC)
  WHERE parent_id IS NULL AND is_deleted = FALSE AND is_archived = FALSE AND status = 'published';
