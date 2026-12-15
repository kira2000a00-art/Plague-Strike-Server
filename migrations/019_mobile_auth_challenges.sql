-- Short-lived, one-use OIDC login challenges prevent ID-token replay.
CREATE TABLE IF NOT EXISTS mobile_auth_challenges (
  challenge_id UUID PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('apple', 'google')),
  nonce TEXT NOT NULL CHECK (length(nonce) BETWEEN 32 AND 128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (expires_at <= created_at + INTERVAL '10 minutes')
);

CREATE INDEX IF NOT EXISTS mobile_auth_challenges_expiry_idx
  ON mobile_auth_challenges (expires_at)
  WHERE consumed_at IS NULL;
