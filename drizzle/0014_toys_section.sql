-- ============================================================================
-- 0014_toys_section.sql · 玩具板块（机房极速快传 / 默契考验 / 真心话挑战）
-- ============================================================================

CREATE TABLE IF NOT EXISTS toy_transfers (
  id varchar(64) PRIMARY KEY,
  code varchar(12) NOT NULL UNIQUE,
  creator_id varchar(64) REFERENCES users(id) ON DELETE SET NULL,
  text_content text,
  file_name varchar(255),
  file_mime varchar(128),
  file_size integer,
  file_data bytea,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_toy_transfers_expires_at ON toy_transfers (expires_at);

CREATE TABLE IF NOT EXISTS toy_quizzes (
  id varchar(64) PRIMARY KEY,
  code varchar(16) NOT NULL UNIQUE,
  author_id varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title varchar(120) NOT NULL,
  questions_json jsonb NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_toy_quizzes_author_created ON toy_quizzes (author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_toy_quizzes_created_at ON toy_quizzes (created_at);

CREATE TABLE IF NOT EXISTS toy_quiz_attempts (
  id varchar(64) PRIMARY KEY,
  quiz_id varchar(64) NOT NULL REFERENCES toy_quizzes(id) ON DELETE CASCADE,
  user_id varchar(64) REFERENCES users(id) ON DELETE SET NULL,
  taker_name varchar(64) NOT NULL,
  answers_json jsonb NOT NULL,
  correct_count integer NOT NULL,
  score integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_toy_quiz_attempts_quiz_score ON toy_quiz_attempts (quiz_id, score, created_at);
CREATE INDEX IF NOT EXISTS idx_toy_quiz_attempts_score ON toy_quiz_attempts (score, created_at);

CREATE TABLE IF NOT EXISTS toy_challenges (
  id varchar(64) PRIMARY KEY,
  code varchar(16) NOT NULL UNIQUE,
  author_id varchar(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  theme varchar(120) NOT NULL,
  description text NOT NULL DEFAULT '',
  question_count integer NOT NULL DEFAULT 0,
  answered_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_toy_challenges_author_created ON toy_challenges (author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_toy_challenges_created_at ON toy_challenges (created_at);

CREATE TABLE IF NOT EXISTS toy_challenge_questions (
  id varchar(64) PRIMARY KEY,
  challenge_id varchar(64) NOT NULL REFERENCES toy_challenges(id) ON DELETE CASCADE,
  content text NOT NULL,
  answer text,
  answered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_toy_challenge_questions_challenge_created ON toy_challenge_questions (challenge_id, created_at);
