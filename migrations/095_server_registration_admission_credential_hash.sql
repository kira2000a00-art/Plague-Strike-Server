-- Stage 1 of reducing registration-worker access to the admission credential.
-- Nullable for compatibility with outbox rows created before this migration.
ALTER TABLE server_registration_outbox
  ADD COLUMN IF NOT EXISTS admission_credential_hash TEXT;

ALTER TABLE server_registration_outbox
  DROP CONSTRAINT IF EXISTS server_registration_outbox_admission_credential_hash_format;

ALTER TABLE server_registration_outbox
  ADD CONSTRAINT server_registration_outbox_admission_credential_hash_format
  CHECK (
    admission_credential_hash IS NULL
    OR admission_credential_hash ~ '^[0-9a-f]{64}$'
  );
