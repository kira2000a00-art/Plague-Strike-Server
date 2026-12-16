-- Idempotency keys for worker match-claim batches.
-- The request row is committed atomically with all leases claimed by it.
CREATE TABLE IF NOT EXISTS matchmaking_match_claim_requests (
  claim_request_id UUID PRIMARY KEY,
  worker_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE matchmaking_matches
  ADD COLUMN IF NOT EXISTS claim_request_id UUID
  REFERENCES matchmaking_match_claim_requests(claim_request_id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS matchmaking_matches_claim_request_idx
  ON matchmaking_matches (claim_request_id, worker_id, locked_until)
  WHERE claim_request_id IS NOT NULL;
