-- Retain only token digests so rotated-token reuse can be detected.
-- Existing sessions are backfilled as the current, unconsumed token.
CREATE TABLE IF NOT EXISTS account_session_tokens (
  token_hash CHAR(64) PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  session_id UUID NOT NULL REFERENCES account_sessions(id) ON DELETE CASCADE,
  issued_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  replaced_by_hash CHAR(64) REFERENCES account_session_tokens(token_hash)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CHECK (
    (consumed_at IS NULL AND replaced_by_hash IS NULL) OR
    (consumed_at IS NOT NULL AND replaced_by_hash IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS account_session_tokens_one_active_idx
  ON account_session_tokens (session_id) WHERE consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS account_session_tokens_session_idx
  ON account_session_tokens (session_id, issued_at DESC);

INSERT INTO account_session_tokens (token_hash, session_id, issued_at)
SELECT token_hash, id, created_at
FROM account_sessions
ON CONFLICT (token_hash) DO NOTHING;
