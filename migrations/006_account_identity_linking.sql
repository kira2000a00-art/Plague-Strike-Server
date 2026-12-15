-- Short-lived, single-use challenges for linking a verified platform identity
-- to an already-authenticated canonical PSZ account.
CREATE TABLE IF NOT EXISTS account_identity_link_challenges (
  challenge_id UUID PRIMARY KEY,
  token_hash BYTEA NOT NULL CHECK (octet_length(token_hash) = 32),
  account_id TEXT NOT NULL,
  session_binding_hash CHAR(64) NOT NULL
    CHECK (session_binding_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE INDEX IF NOT EXISTS account_identity_link_challenges_expiry_idx
  ON account_identity_link_challenges (expires_at)
  WHERE consumed_at IS NULL;

-- Append-only record of successful identity-link operations.
CREATE TABLE IF NOT EXISTS account_identity_audit_events (
  event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('steam', 'eos')),
  provider_subject TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('linked')),
  challenge_id UUID NOT NULL UNIQUE,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS account_identity_audit_events_account_time_idx
  ON account_identity_audit_events (account_id, occurred_at DESC);
