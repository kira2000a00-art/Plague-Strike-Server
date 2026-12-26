-- Stage 2 of registration-worker secret isolation.
-- The registration worker will consume digests only; the bootstrap worker
-- remains responsible for decrypting the original credentials. Existing rows
-- intentionally remain nullable until the trusted application-level backfill
-- decrypts each ciphertext and verifies the resulting SHA-256 digests.
ALTER TABLE server_registration_outbox
  ADD COLUMN IF NOT EXISTS heartbeat_token_hash TEXT;

ALTER TABLE server_registration_outbox
  DROP CONSTRAINT IF EXISTS server_registration_outbox_heartbeat_token_hash_format;

ALTER TABLE server_registration_outbox
  ADD CONSTRAINT server_registration_outbox_heartbeat_token_hash_format
  CHECK (
    heartbeat_token_hash IS NULL
    OR heartbeat_token_hash ~ '^[0-9a-f]{64}$'
  );

-- Do not make either digest NOT NULL here: SQL cannot derive the hashes from
-- AES-GCM ciphertext. A later cutover migration must first prove that every
-- row, including dead-letter/completed rows, has been safely backfilled.
