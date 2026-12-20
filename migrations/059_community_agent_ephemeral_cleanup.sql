-- Support bounded cleanup of expired pairing challenges.
-- Keep expired challenge digests for 24 hours after expiry for operational diagnosis.
CREATE INDEX IF NOT EXISTS community_agent_pairing_cleanup_idx
  ON community_agent_pairing_challenges (expires_at);

-- The existing rate-limit expiry index supports bounded pruning of old windows.
