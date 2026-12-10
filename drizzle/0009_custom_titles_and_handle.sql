-- ============================================================================
-- 0007_custom_titles_and_handle.sql · 自定义称号库 + @handle 改名限频
--
-- 变更：
--   1. 新增 custom_titles（管理员自建称号：名称 + 颜色）
--   2. 新增 user_custom_titles（称号授予关系，支持批量授予 / 收回）
--   3. users 新增 username_changed_at（@handle 改名 30 天冷却）
--   4. 存量数据回填：username := 昵称（去空白、剔除非法字符、冲突自动加序号）
--
-- 幂等：可重复执行。
-- ============================================================================

-- 1. @handle 改名时间戳 + 存量回填（仅首次添加 username_changed_at 列时执行回填，确保重复执行真正幂等）
--    规则：去空白 → 仅保留字母/数字/下划线/中文 → 小写；
--    空值、超长或手机号形态则保持原 username 不动；重名自动追加 _序号。
DO $$
DECLARE
  did_add_col BOOLEAN := FALSE;
  rec         RECORD;
  base        TEXT;
  candidate   TEXT;
  n           INT;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'username_changed_at'
  ) THEN
    ALTER TABLE users ADD COLUMN username_changed_at TIMESTAMPTZ;
    did_add_col := TRUE;
  END IF;

  IF did_add_col THEN
    FOR rec IN SELECT id, name FROM users WHERE username_changed_at IS NULL ORDER BY created_at, id LOOP
      base := lower(regexp_replace(COALESCE(rec.name, ''), '\s+', '', 'g'));
      base := regexp_replace(base, '[^a-z0-9_一-龥]', '', 'g');

      IF base = '' OR char_length(base) > 32 OR base ~ '^1[3-9][0-9]{9}$' THEN
        CONTINUE;
      END IF;

      candidate := base;
      n := 0;
      WHILE EXISTS (SELECT 1 FROM users WHERE username = candidate AND id <> rec.id) LOOP
        n := n + 1;
        IF n > 9999 THEN
          EXIT;
        END IF;
        candidate := left(base, 32 - char_length(n::text) - 1) || '_' || n::text;
      END LOOP;

      IF n <= 9999
         AND NOT EXISTS (SELECT 1 FROM users WHERE username = candidate AND id <> rec.id) THEN
        UPDATE users SET username = candidate WHERE id = rec.id AND username <> candidate;
      END IF;
    END LOOP;
  END IF;
END $$;

-- 2. 称号库
CREATE TABLE IF NOT EXISTS custom_titles (
  id          VARCHAR(64)  PRIMARY KEY,
  name        VARCHAR(32)  NOT NULL,
  color       VARCHAR(16)  NOT NULL DEFAULT '#0052D9',
  created_by  VARCHAR(64)  REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_custom_titles_name'
  ) THEN
    ALTER TABLE custom_titles ADD CONSTRAINT uq_custom_titles_name UNIQUE (name);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_custom_titles_created_at ON custom_titles (created_at);

-- 3. 称号授予关系
CREATE TABLE IF NOT EXISTS user_custom_titles (
  user_id     VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_id    VARCHAR(64) NOT NULL REFERENCES custom_titles(id) ON DELETE CASCADE,
  granted_by  VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  granted_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, title_id)
);

CREATE INDEX IF NOT EXISTS idx_user_custom_titles_title ON user_custom_titles (title_id);
