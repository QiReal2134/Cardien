-- ============================================================================
-- 0002_phone_verification.sql · Registration phone verification
-- Idempotent migration for existing and fresh PostgreSQL databases.
-- ============================================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(20);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_phone ON users (phone) WHERE phone IS NOT NULL;

CREATE TABLE IF NOT EXISTS phone_verification_codes (
  phone       VARCHAR(20) PRIMARY KEY,
  code_hash   CHAR(64) NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  expires_at  TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_phone_verification_attempts_nonneg CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS idx_phone_verification_expires_at
  ON phone_verification_codes (expires_at);
