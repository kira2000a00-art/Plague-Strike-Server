-- Retain expired Community Agent pairing challenges for a 24-hour investigation/retry grace period.
-- The full expiry index supports cleanup of both consumed and unconsumed challenge rows.
CREATE INDEX IF NOT EXISTS community_agent_pairing_retention_idx
  ON community_agent_pairing_challenges (expires_at);
