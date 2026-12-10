-- ============================================================================
-- 0018_reply_fk_set_null.sql · posts.reply_to_id ON DELETE SET NULL
-- 避免用户或中间回复硬删除时经由 fk_posts_reply_to 级联删除其他用户的楼中楼回复并导致
-- comment_count 失同步；下游回复仍通过 parent_id 与 root_comment_id 保留在评论树中。
-- 幂等：可重复执行。
-- ============================================================================

DO $$
DECLARE
  fk_rec RECORD;
  has_set_null BOOLEAN := FALSE;
BEGIN
  FOR fk_rec IN
    SELECT c.conname, c.confdeltype
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
     WHERE c.conrelid = 'posts'::regclass
       AND c.contype = 'f'
       AND a.attname = 'reply_to_id'
  LOOP
    IF fk_rec.confdeltype = 'n' THEN
      has_set_null := TRUE;
    ELSE
      EXECUTE format('ALTER TABLE posts DROP CONSTRAINT IF EXISTS %I', fk_rec.conname);
    END IF;
  END LOOP;

  IF NOT has_set_null THEN
    ALTER TABLE posts
      ADD CONSTRAINT fk_posts_reply_to
      FOREIGN KEY (reply_to_id) REFERENCES posts(id) ON DELETE SET NULL;
  END IF;
END $$;
