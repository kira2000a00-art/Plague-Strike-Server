-- Replay protection for authenticated backend-to-backend HTTP requests.
CREATE TABLE IF NOT EXISTS service_request_nonces (
  principal_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (principal_id, nonce)
);

CREATE INDEX IF NOT EXISTS service_request_nonces_expiry_idx
  ON service_request_nonces (expires_at);
