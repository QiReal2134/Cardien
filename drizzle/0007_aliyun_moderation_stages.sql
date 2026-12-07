-- ============================================================================
-- 0007_aliyun_moderation_stages.sql · 放宽 moderation_logs.stage 约束
--
-- 背景：新增阿里云内容安全增强版（Green）provider，pipeline 需要记录
--   `aliyun_text` / `aliyun_image` 两个 stage。0001 的 CHECK 约束不含这两个值，
--   不放宽会导致写入 moderation_logs 时触发约束失败。
--
-- 幂等：可重复执行。
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_moderation_logs_stage'
  ) THEN
    ALTER TABLE moderation_logs DROP CONSTRAINT chk_moderation_logs_stage;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_moderation_logs_stage'
  ) THEN
    ALTER TABLE moderation_logs
      ADD CONSTRAINT chk_moderation_logs_stage
      CHECK (stage IN (
        'local_ac', 'tms', 'ims', 'aliyun_text', 'aliyun_image',
        'llm', 'human', 'report_fold'
      ));
  END IF;
END $$;
