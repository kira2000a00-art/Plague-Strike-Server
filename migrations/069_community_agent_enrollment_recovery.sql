-- Idempotent Community Agent enrollment recovery.
-- The Agent generates and durably stores its credential before calling enroll.
-- PostgreSQL stores only digests; the idempotency row binds the challenge,
-- client-generated token digest, and resulting server/credential identities.
CREATE TABLE IF NOT EXISTS community_agent_enrollment_requests (
  idempotency_key UUID PRIMARY KEY,
  challenge_id UUID NOT NULL UNIQUE
    REFERENCES community_agent_pairing_challenges(challenge_id) ON DELETE RESTRICT,
  code_digest BYTEA NOT NULL CHECK (octet_length(code_digest) = 32),
  token_digest BYTEA NOT NULL CHECK (octet_length(token_digest) = 32),
  community_server_id UUID NOT NULL UNIQUE
    REFERENCES community_servers(community_server_id) ON DELETE RESTRICT,
  credential_id UUID NOT NULL UNIQUE
    REFERENCES community_agent_credentials(credential_id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS community_agent_enrollment_created_idx
  ON community_agent_enrollment_requests (created_at);
