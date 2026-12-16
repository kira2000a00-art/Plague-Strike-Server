-- Separate the lifetime provider-operation claim count from the current automatic retry window.
-- Migration 039 is shared with the termination retry audit and must remain checksum-stable.
ALTER TABLE provider_operations
  ADD COLUMN IF NOT EXISTS failure_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (failure_attempts >= 0);

UPDATE provider_operations
SET failure_attempts = attempts
WHERE failure_attempts = 0 AND attempts > 0;
