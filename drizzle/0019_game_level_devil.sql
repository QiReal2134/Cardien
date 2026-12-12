-- ============================================================================
-- 0019_game_level_devil.sql · 游戏板块（Level Devil 排行榜 + 在线双人对战记录）
-- ============================================================================

CREATE TABLE IF NOT EXISTS game_level_devil_stats (
  user_id varchar(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  completed_count integer NOT NULL DEFAULT 0,
  keys_count integer NOT NULL DEFAULT 0,
  total_deaths integer NOT NULL DEFAULT 0,
  play_seconds integer NOT NULL DEFAULT 0,
  completed_levels_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  collected_keys_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  versus_wins integer NOT NULL DEFAULT 0,
  versus_losses integer NOT NULL DEFAULT 0,
  versus_rating integer NOT NULL DEFAULT 1000,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_game_ld_stats_nonneg CHECK (
    completed_count >= 0 AND keys_count >= 0 AND total_deaths >= 0
    AND play_seconds >= 0 AND versus_wins >= 0 AND versus_losses >= 0
  )
);

CREATE INDEX IF NOT EXISTS idx_game_ld_stats_campaign
  ON game_level_devil_stats (completed_count DESC, keys_count DESC, total_deaths ASC, play_seconds ASC, updated_at ASC);

CREATE INDEX IF NOT EXISTS idx_game_ld_stats_versus
  ON game_level_devil_stats (versus_rating DESC, versus_wins DESC, versus_losses ASC, updated_at ASC);

CREATE TABLE IF NOT EXISTS game_level_devil_matches (
  id varchar(64) PRIMARY KEY,
  p1_user_id varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p2_user_id varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p1_score integer NOT NULL DEFAULT 0,
  p2_score integer NOT NULL DEFAULT 0,
  winner_user_id varchar(64) REFERENCES users(id) ON DELETE SET NULL,
  finish_reason varchar(24) NOT NULL DEFAULT 'score',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_game_ld_matches_scores_nonneg CHECK (p1_score >= 0 AND p2_score >= 0)
);

CREATE INDEX IF NOT EXISTS idx_game_ld_matches_created_at
  ON game_level_devil_matches (created_at DESC);
