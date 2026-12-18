-- Owner credential rotation idempotency and dedicated credential lifecycle rate-limit actions.
-- Provisional migration number: renumber during the cross-branch 057-066 reconciliation.
-- Only token digests are persisted. The caller supplies a cryptographically random
-- replacement token and retains it for safe retry after a lost HTTP response.
CREATE TABLE IF NOT EXISTS community_agent_credential_rotation_requests (
  community_server_id UUID NOT NULL REFERENCES community_servers(community_server_id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  credential_id UUID NOT NULL UNIQUE REFERENCES community_agent_credentials(credential_id) ON DELETE RESTRICT,
  token_digest BYTEA NOT NULL CHECK (octet_length(token_digest) = 32),
  actor_account_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (community_server_id, idempotency_key)
);

ALTER TABLE community_agent_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS community_agent_rate_limit_buckets_action_check;

ALTER TABLE community_agent_rate_limit_buckets
  ADD CONSTRAINT community_agent_rate_limit_buckets_action_check
  CHECK (action IN (
    'pairing_create', 'pairing_redeem', 'heartbeat', 'poll', 'ack', 'result',
    'owner_command', 'owner_credential_revoke', 'owner_credential_rotate'
  ));

CREATE INDEX IF NOT EXISTS community_agent_credential_rotation_created_idx
  ON community_agent_credential_rotation_requests (created_at);

-- Credential lifecycle and command cancellation audit records must remain append-only.
CREATE OR REPLACE FUNCTION community_server_audit_events_reject_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'community_server_audit_events is append-only'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS community_server_audit_events_append_only
  ON community_server_audit_events;

CREATE TRIGGER community_server_audit_events_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON community_server_audit_events
  FOR EACH STATEMENT
  EXECUTE FUNCTION community_server_audit_events_reject_mutation();
