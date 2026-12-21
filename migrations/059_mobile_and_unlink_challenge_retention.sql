-- Maintenance removes expired challenges regardless of whether they were consumed.
-- The existing partial indexes only cover unconsumed rows, so add full expiry indexes.
CREATE INDEX IF NOT EXISTS mobile_auth_challenges_retention_idx
  ON mobile_auth_challenges (expires_at);

CREATE INDEX IF NOT EXISTS account_identity_unlink_challenges_retention_idx
  ON account_identity_unlink_challenges (expires_at);
