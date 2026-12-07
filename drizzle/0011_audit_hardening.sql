-- ============================================================================
-- 0009_audit_hardening.sql · Chat recall timestamp, comment root_comment_id,
-- and posts.block_id ON DELETE RESTRICT hardening
-- Idempotent migration for fresh and existing PostgreSQL databases.
-- ============================================================================

-- 1. chat_messages.recalled_at — 撤回时间戳，供轮询客户端精准同步历史消息撤回
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS recalled_at TIMESTAMPTZ;

UPDATE chat_messages
   SET recalled_at = created_at
 WHERE is_deleted = TRUE
   AND recalled_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chat_messages_room_recalled_at
  ON chat_messages (room_id, recalled_at DESC)
  WHERE is_deleted = TRUE;

-- 2. posts.root_comment_id — 评论楼中楼所属根评论 ID，避免中间回复删除/折叠后子树消失
ALTER TABLE posts ADD COLUMN IF NOT EXISTS root_comment_id VARCHAR(64);

DO $$
BEGIN
  ALTER TABLE posts
    ADD CONSTRAINT fk_posts_root_comment
    FOREIGN KEY (root_comment_id) REFERENCES posts(id) ON DELETE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 回填存量回复的 root_comment_id（沿 reply_to_id 向上回溯至顶层评论）
WITH RECURSIVE reply_chain AS (
  SELECT id, parent_id, reply_to_id, id AS root_id, 0 AS depth
    FROM posts
   WHERE parent_id IS NOT NULL AND reply_to_id IS NULL
  UNION ALL
  SELECT child.id, child.parent_id, child.reply_to_id, rc.root_id, rc.depth + 1
    FROM posts child
    JOIN reply_chain rc ON child.reply_to_id = rc.id
   WHERE child.parent_id = rc.parent_id
     AND rc.depth < 32
)
UPDATE posts p
   SET root_comment_id = rc.root_id
  FROM reply_chain rc
 WHERE p.id = rc.id
   AND p.reply_to_id IS NOT NULL
   AND p.root_comment_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_posts_parent_root_comment
  ON posts (parent_id, root_comment_id, is_deleted, created_at);

-- 3. posts.block_id 外键收紧为 ON DELETE RESTRICT，防止私密板块被删后帖子因 SET NULL 变为公开
DO $$
DECLARE
  fk_rec RECORD;
  has_restrict BOOLEAN := FALSE;
BEGIN
  FOR fk_rec IN
    SELECT c.conname, c.confdeltype
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.conrelid = 'posts'::regclass
       AND c.contype = 'f'
       AND a.attname = 'block_id'
  LOOP
    IF fk_rec.confdeltype = 'r' THEN
      has_restrict := TRUE;
    ELSE
      EXECUTE format('ALTER TABLE posts DROP CONSTRAINT IF EXISTS %I', fk_rec.conname);
    END IF;
  END LOOP;

  IF NOT has_restrict THEN
    ALTER TABLE posts
      ADD CONSTRAINT fk_posts_block
      FOREIGN KEY (block_id) REFERENCES blocks(id) ON DELETE RESTRICT;
  END IF;
END $$;
