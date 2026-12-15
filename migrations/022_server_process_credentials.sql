-- One active admission workload credential per Dedicated Server process generation.
-- The raw credential is returned only to the trusted orchestrator; PostgreSQL stores its SHA-256 digest.
ALTER TABLE server_instances
  ADD COLUMN IF NOT EXISTS process_generation BIGINT NOT NULL DEFAULT 0
    CHECK (process_generation >= 0),
  ADD COLUMN IF NOT EXISTS admission_credential_hash CHAR(64)
    CHECK (admission_credential_hash IS NULL OR admission_credential_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS admission_credential_issued_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS server_instances_admission_credential_hash_idx
  ON server_instances (admission_credential_hash)
  WHERE admission_credential_hash IS NOT NULL;

-- Existing instances have no enrolled process credential. Their generation is 0
-- until the orchestrator rotates/enrolls a credential for the running process.
