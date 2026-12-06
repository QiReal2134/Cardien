-- ============================================================================
-- 0005_poll_vote_option.sql · Persist poll ballot option index
-- Idempotent migration for fresh and existing PostgreSQL databases.
--
-- 背景：投票记录此前只写入 `post_likes (user_id, target_type='poll', target_id)`，
-- 没有保存用户选了第几项，导致列表/详情刷新后无法还原 `hasVoted` / `votedIndex`，
-- 前端投票结果不展示且重复点击反复 409。
-- 现有 `vote_records` 表外键指向旧 `votes` 表，与 `posts.poll_json` 投票模型不匹配，
-- 因此在 `post_likes` 上增加可空列（仅 target_type='poll' 时有值）。
-- ============================================================================

ALTER TABLE post_likes ADD COLUMN IF NOT EXISTS option_index INTEGER;

DO $$
BEGIN
  ALTER TABLE post_likes
    ADD CONSTRAINT chk_post_likes_poll_option_nonneg
    CHECK (option_index IS NULL OR option_index >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- 投票态批量回填查询（user_id + target_type='poll' + target_id IN (...)）已由
-- 主键 (user_id, target_type, target_id) 覆盖，无需额外索引。
