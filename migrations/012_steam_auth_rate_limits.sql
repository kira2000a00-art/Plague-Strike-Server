-- Shared fixed-window rate limiting for unauthenticated Steam login attempts.
-- Only a keyed digest of the trusted client key is stored.
CREATE TABLE IF NOT EXISTS steam_auth_rate_limit_buckets (
  client_hash CHAR(64) NOT NULL CHECK (client_hash ~ '^[0-9a-f]{64}$'),
  window_started_at TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (client_hash, window_started_at)
);

CREATE INDEX IF NOT EXISTS steam_auth_rate_limit_buckets_expiry_idx
  ON steam_auth_rate_limit_buckets (window_started_at);
