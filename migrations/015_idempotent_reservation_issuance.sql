-- Persist encrypted admission grants so retries recover the exact original response.
ALTER TABLE admission_reservations
  ADD COLUMN IF NOT EXISTS issuance_fingerprint CHAR(64)
    CHECK (issuance_fingerprint IS NULL OR issuance_fingerprint ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS protected_grant_token TEXT;
