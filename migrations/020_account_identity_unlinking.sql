-- One-use, provider-bound challenges for unlinking a verified identity.
-- A fresh provider proof is required; the PSZ session alone is insufficient.
CREATE TABLE IF NOT EXISTS account_identity_unlink_challenges (
  challenge_id UUID PRIMARY KEY,
  token_hash BYTEA NOT NULL CHECK (octet_length(token_hash) = 32),
  account_id TEXT NOT NULL,
  session_binding_hash CHAR(64) NOT NULL
    CHECK (session_binding_hash ~ '^[0-9a-f]{64}$'),
  provider TEXT NOT NULL CHECK (provider IN ('steam', 'eos', 'apple', 'google')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE INDEX IF NOT EXISTS account_identity_unlink_challenges_expiry_idx
  ON account_identity_unlink_challenges (expires_at)
  WHERE consumed_at IS NULL;

ALTER TABLE account_identity_audit_events
  DROP CONSTRAINT account_identity_audit_events_action_check;

ALTER TABLE account_identity_audit_events
  ADD CONSTRAINT account_identity_audit_events_action_check
  CHECK (action IN ('linked', 'unlinked'));
