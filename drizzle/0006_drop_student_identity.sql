-- ============================================================================
-- 0006_drop_student_identity.sql · 彻底移除学号 / 校园邮箱
--
-- 背景：站点不再有「学号 / 工号 / 校园邮箱」概念。登录标识改为
--   手机号 或 用户名（username，注册时由用户自定义）。
--
-- 变更：
--   1. users 新增 username VARCHAR(32) NOT NULL UNIQUE
--      存量数据回填：优先取旧 student_id；为空或冲突时退化为 'u_' || id
--   2. 删除 users.student_id / users.email 两列及其 trigram 索引
--
-- 幂等：可重复执行；0001 仍会先建出旧列，本迁移随后将其删除。
-- ============================================================================

-- 1. 新增 username 列（先可空，便于回填存量数据）
ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(32);

-- 2. 回填存量数据
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'users' AND column_name = 'student_id'
  ) THEN
    -- 优先沿用旧学号作为用户名；重复或超长时退化为 u_<id>
    UPDATE users
       SET username = LEFT(COALESCE(NULLIF(student_id, ''), 'u_' || id), 32)
     WHERE username IS NULL;

    -- 回填后仍为 NULL（极端情况）兜底
    UPDATE users SET username = 'u_' || id WHERE username IS NULL;
  ELSE
    UPDATE users SET username = 'u_' || id WHERE username IS NULL;
  END IF;
END $$;

-- 3. 去重：同名冲突时保留最早的一条，其余追加 id 后缀
DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT username
      FROM users
     GROUP BY username
    HAVING COUNT(*) > 1
  LOOP
    UPDATE users
       SET username = LEFT(username, 32 - 22) || '_' || SUBSTRING(id FROM GREATEST(1, CHAR_LENGTH(id) - 20))
     WHERE username = rec.username
       AND id <> (
         SELECT id FROM users WHERE username = rec.username ORDER BY created_at, id LIMIT 1
       );
  END LOOP;
END $$;

-- 4. 收紧约束：NOT NULL + UNIQUE
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'users' AND column_name = 'username' AND is_nullable = 'YES'
  ) THEN
    ALTER TABLE users ALTER COLUMN username SET NOT NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_users_username'
  ) THEN
    ALTER TABLE users ADD CONSTRAINT uq_users_username UNIQUE (username);
  END IF;
END $$;

-- 5. 删除学号 / 邮箱相关索引
DROP INDEX IF EXISTS idx_users_student_id_trgm;
DROP INDEX IF EXISTS uq_users_student_id;
DROP INDEX IF EXISTS uq_users_email;

-- 6. 删除两列（连同其 UNIQUE 约束）
ALTER TABLE users DROP COLUMN IF EXISTS student_id;
ALTER TABLE users DROP COLUMN IF EXISTS email;

-- 7. 用户名 trigram 索引（pg_trgm 可用时）
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS idx_users_username_trgm ON users USING GIN (username gin_trgm_ops);
  END IF;
END
$$;
