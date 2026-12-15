-- Shared fixed-window rate-limit buckets for account-link HTTP endpoints.
-- Scope hashes are SHA-256 digests; raw client network identifiers are not stored.
CREATE TABLE IF NOT EXISTS account_link_rate_limit_buckets (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('account', 'client')),
  scope_hash CHAR(64) NOT NULL CHECK (scope_hash ~ '^[0-9a-f]{64}$'),
  action TEXT NOT NULL CHECK (action IN ('start', 'finish')),
  window_started_at TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (scope_type, scope_hash, action, window_started_at)
);

CREATE INDEX IF NOT EXISTS account_link_rate_limit_buckets_expiry_idx
  ON account_link_rate_limit_buckets (window_started_at);
