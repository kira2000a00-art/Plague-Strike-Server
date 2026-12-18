-- Idempotent Community Agent enrollment recovery.
-- The Agent generates and durably stores its credential before calling enroll.
-- PostgreSQL stores only digests; the idempotency row binds the challenge,
-- client-generated token digest, and resulting server/credential identities.
CREATE UNIQUE INDEX IF NOT EXISTS community_agent_pairing_challenge_id_digest_idx
  ON community_agent_pairing_challenges (challenge_id, code_digest);

CREATE UNIQUE INDEX IF NOT EXISTS community_agent_credentials_id_server_idx
  ON community_agent_credentials (credential_id, community_server_id);

CREATE TABLE IF NOT EXISTS community_agent_enrollment_requests (
  idempotency_key UUID PRIMARY KEY,
  challenge_id UUID NOT NULL UNIQUE,
  code_digest BYTEA NOT NULL CHECK (octet_length(code_digest) = 32),
  token_digest BYTEA NOT NULL CHECK (octet_length(token_digest) = 32),
  community_server_id UUID NOT NULL UNIQUE,
  credential_id UUID NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (challenge_id, code_digest)
    REFERENCES community_agent_pairing_challenges(challenge_id, code_digest) ON DELETE RESTRICT,
  FOREIGN KEY (credential_id, community_server_id)
    REFERENCES community_agent_credentials(credential_id, community_server_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS community_agent_enrollment_created_idx
  ON community_agent_enrollment_requests (created_at);
