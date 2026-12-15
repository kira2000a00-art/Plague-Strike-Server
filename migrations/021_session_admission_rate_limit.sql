-- Add player admission grant issuance to the shared account/client rate-limit buckets.
ALTER TABLE session_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS session_rate_limit_buckets_action_check;

ALTER TABLE session_rate_limit_buckets
  ADD CONSTRAINT session_rate_limit_buckets_action_check
  CHECK (action IN ('extend', 'rotate', 'revoke', 'admission'));
