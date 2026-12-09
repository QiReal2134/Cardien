-- ============================================================================
-- 0015_audit_remediation.sql · Toy non-negative CHECKs & secondary indexes
-- Idempotent migration for fresh and existing PostgreSQL databases.
-- ============================================================================

DO $$
BEGIN
  ALTER TABLE toy_transfers
    ADD CONSTRAINT chk_toy_transfers_file_size_nonneg
    CHECK (file_size IS NULL OR file_size >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE toy_quizzes
    ADD CONSTRAINT chk_toy_quizzes_attempt_count_nonneg
    CHECK (attempt_count >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE toy_quiz_attempts
    ADD CONSTRAINT chk_toy_quiz_attempts_counts_nonneg
    CHECK (correct_count >= 0 AND score >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE toy_challenges
    ADD CONSTRAINT chk_toy_challenges_counts_nonneg
    CHECK (question_count >= 0 AND answered_count >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to
  ON chat_messages (reply_to_id);

CREATE INDEX IF NOT EXISTS idx_users_invited_by
  ON users (invited_by);

CREATE INDEX IF NOT EXISTS idx_pinned_items_created_at
  ON pinned_items (created_at DESC);
