-- The maintenance retention predicate includes consumed and unconsumed challenges.
-- The older partial index cannot support cleanup of consumed rows.
CREATE INDEX IF NOT EXISTS account_identity_link_challenges_retention_idx
  ON account_identity_link_challenges (expires_at);
