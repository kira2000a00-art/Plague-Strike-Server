-- Allow an owner pairing challenge to target an existing server for atomic credential rotation.
ALTER TABLE community_agent_pairing_challenges
  ADD COLUMN target_community_server_id UUID
  REFERENCES community_servers(community_server_id) ON DELETE RESTRICT;

CREATE INDEX community_agent_pairing_rotation_target_idx
  ON community_agent_pairing_challenges (target_community_server_id, expires_at)
  WHERE target_community_server_id IS NOT NULL
    AND consumed_at IS NULL AND revoked_at IS NULL;
