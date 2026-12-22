-- PGlite replays the migration chain on startup. Repair legacy state only once.
DO $migration$
BEGIN
  IF to_regclass('public.publication_outbox') IS NULL THEN
    UPDATE posts SET published_at = COALESCE(published_at, created_at), scheduled_at = NULL
      WHERE parent_id IS NULL AND status = 'published'
        AND (published_at IS NULL OR scheduled_at IS NOT NULL);

    UPDATE posts p SET status = 'pending', review_reason = COALESCE(review_reason, '定时内容待复核')
      WHERE p.parent_id IS NULL AND p.status = 'scheduled' AND NOT p.is_deleted AND (
        EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.media_ids) m(id)
          JOIN media_assets a ON a.id = m.id WHERE a.status <> 'approved')
        OR EXISTS (SELECT 1 FROM moderation_logs l
          WHERE l.target_type = 'post' AND l.target_id = p.id AND l.decision = 'review'
            AND NOT EXISTS (SELECT 1 FROM moderation_logs approved
              WHERE approved.target_type = 'post' AND approved.target_id = p.id
                AND approved.decision = 'approve' AND approved.created_at >= l.created_at))
      );

    WITH counts AS (
      SELECT pt.tag_id, count(*)::integer AS n FROM post_tags pt JOIN posts p ON p.id = pt.post_id
      LEFT JOIN blocks b ON b.id = p.block_id
      WHERE p.parent_id IS NULL AND p.status = 'published' AND p.visibility = 'public'
        AND NOT p.is_deleted AND NOT p.is_archived AND (p.block_id IS NULL OR NOT b.is_private)
      GROUP BY pt.tag_id
    )
    UPDATE tags t SET post_count = COALESCE(c.n, 0)
      FROM tags existing LEFT JOIN counts c ON c.tag_id = existing.id
      WHERE existing.id = t.id AND t.post_count IS DISTINCT FROM COALESCE(c.n, 0);
  END IF;
END $migration$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS publication_outbox (
  id VARCHAR(64) PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
  exp_awarded BOOLEAN NOT NULL DEFAULT FALSE,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  progress JSONB NOT NULL DEFAULT '{}'
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_publication_outbox_due ON publication_outbox (available_at)
  WHERE completed_at IS NULL;
