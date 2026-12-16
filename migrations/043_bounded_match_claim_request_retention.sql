-- Keep claim-request replay protection bounded to the latest accepted batch per worker.
-- When a newer non-empty batch supersedes an older request, historical match
-- references are cleared instead of preventing deletion of the old request row.
DO $$
DECLARE
  existing_constraint TEXT;
BEGIN
  SELECT constraint_row.conname
    INTO existing_constraint
  FROM pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = 'matchmaking_matches'::regclass
    AND constraint_row.contype = 'f'
    AND constraint_row.conkey = ARRAY[
      (SELECT attribute.attnum
       FROM pg_attribute AS attribute
       WHERE attribute.attrelid = 'matchmaking_matches'::regclass
         AND attribute.attname = 'claim_request_id'
         AND NOT attribute.attisdropped)
    ]
  LIMIT 1;

  IF existing_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE matchmaking_matches DROP CONSTRAINT %I', existing_constraint);
  END IF;
END
$$;

ALTER TABLE matchmaking_matches
  ADD CONSTRAINT matchmaking_matches_claim_request_id_fkey
  FOREIGN KEY (claim_request_id)
  REFERENCES matchmaking_match_claim_requests(claim_request_id)
  ON DELETE SET NULL;

-- Supports per-worker compaction without scanning the complete request history.
CREATE INDEX IF NOT EXISTS matchmaking_match_claim_requests_worker_idx
  ON matchmaking_match_claim_requests (worker_id, claim_request_id);
