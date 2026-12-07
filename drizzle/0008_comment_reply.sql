-- ============================================================================
-- 0008_comment_reply.sql · 评论回复（楼中楼）
-- Idempotent migration for fresh and existing PostgreSQL databases.
--
-- 背景：评论与根帖共用 `posts` 表（parent_id 指向根帖）。回复评论需要额外记录
-- 「回复的是哪条评论」，因此新增可空列 `reply_to_id`：
--   - 根帖评论：reply_to_id IS NULL
--   - 回复：reply_to_id 指向被回复的评论（同一帖子内，可指向评论或另一条回复）
-- parent_id 语义不变（始终指向根帖），既有评论计数、审核、举报逻辑全部不受影响。
-- ============================================================================

ALTER TABLE posts ADD COLUMN IF NOT EXISTS reply_to_id VARCHAR(64);

DO $$
BEGIN
  ALTER TABLE posts
    ADD CONSTRAINT fk_posts_reply_to
    FOREIGN KEY (reply_to_id) REFERENCES posts(id) ON DELETE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_posts_reply_to ON posts (reply_to_id);

CREATE INDEX IF NOT EXISTS idx_posts_parent_reply
  ON posts (parent_id, reply_to_id, is_deleted, created_at);
