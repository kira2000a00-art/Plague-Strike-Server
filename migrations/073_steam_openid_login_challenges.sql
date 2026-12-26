-- One-use browser state and replay protection for Steam OpenID 2.0.
-- Keep this separate from mobile_auth_challenges: OpenID has a browser
-- return_to/realm binding and provider response_nonce replay semantics.
CREATE TABLE IF NOT EXISTS steam_openid_login_challenges (
  challenge_id UUID PRIMARY KEY,
  state_hash CHAR(64) NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  return_to TEXT NOT NULL CHECK (length(return_to) BETWEEN 1 AND 2048),
  realm TEXT NOT NULL CHECK (length(realm) BETWEEN 1 AND 512),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (expires_at <= created_at + INTERVAL '5 minutes')
);

-- The maintenance job also removes consumed challenges, so this index
-- intentionally covers all rows rather than only unconsumed challenges.
CREATE INDEX IF NOT EXISTS steam_openid_login_challenges_expiry_idx
  ON steam_openid_login_challenges (expires_at);

CREATE TABLE IF NOT EXISTS steam_openid_response_nonces (
  response_nonce TEXT PRIMARY KEY CHECK (length(response_nonce) BETWEEN 1 AND 255),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS steam_openid_response_nonces_expiry_idx
  ON steam_openid_response_nonces (expires_at);
