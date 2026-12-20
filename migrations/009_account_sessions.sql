-- Opaque PSZ account sessions. Store only SHA-256 hashes of 256-bit random tokens.
CREATE TABLE IF NOT EXISTS account_sessions (
  id UUID PRIMARY KEY,
  account_id TEXT NOT NULL CHECK (
    length(account_id) BETWEEN 1 AND 256 AND account_id !~ '[^A-Za-z0-9._:-]'
  ),
  token_hash CHAR(64) NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (absolute_expires_at >= expires_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX IF NOT EXISTS account_sessions_account_active_idx
  ON account_sessions (account_id, expires_at) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS account_sessions_expiry_idx
  ON account_sessions (GREATEST(expires_at, absolute_expires_at, COALESCE(revoked_at, expires_at)));
