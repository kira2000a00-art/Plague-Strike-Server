-- Durable, immutable PSZH v1 envelope bytes for retry-safe helper delivery.
-- The envelope is created once by the leased credential-rotation worker and then
-- replayed byte-for-byte after transport timeouts or worker restarts.

ALTER TABLE server_credential_rotation_operations
  ADD COLUMN delivery_envelope BYTEA,
  ADD COLUMN delivery_envelope_sha256 CHAR(64),
  ADD COLUMN delivery_envelope_issued_at_unix_seconds BIGINT,
  ADD COLUMN delivery_envelope_expires_at_unix_seconds BIGINT,
  ADD COLUMN backend_signing_key_id TEXT;

ALTER TABLE server_credential_rotation_operations
  ADD CONSTRAINT server_credential_rotation_delivery_envelope_bundle_ck
  CHECK (
    (
      delivery_envelope IS NULL
      AND delivery_envelope_sha256 IS NULL
      AND delivery_envelope_issued_at_unix_seconds IS NULL
      AND delivery_envelope_expires_at_unix_seconds IS NULL
      AND backend_signing_key_id IS NULL
    )
    OR
    (
      delivery_envelope IS NOT NULL
      AND octet_length(delivery_envelope) BETWEEN 1 AND 65536
      AND delivery_envelope_sha256 IS NOT NULL
      AND delivery_envelope_sha256 ~ '^[0-9a-f]{64}$'
      AND delivery_envelope_issued_at_unix_seconds IS NOT NULL
      AND delivery_envelope_issued_at_unix_seconds >= 0
      AND delivery_envelope_expires_at_unix_seconds IS NOT NULL
      AND delivery_envelope_expires_at_unix_seconds > delivery_envelope_issued_at_unix_seconds
      AND delivery_envelope_expires_at_unix_seconds - delivery_envelope_issued_at_unix_seconds <= 300
      AND backend_signing_key_id IS NOT NULL
      AND backend_signing_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'
    )
  );

CREATE FUNCTION enforce_server_credential_rotation_delivery_envelope()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_bundle ROWTYPE;
  new_bundle ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.delivery_envelope IS NOT NULL
       OR NEW.delivery_envelope_sha256 IS NOT NULL
       OR NEW.delivery_envelope_issued_at_unix_seconds IS NOT NULL
       OR NEW.delivery_envelope_expires_at_unix_seconds IS NOT NULL
       OR NEW.backend_signing_key_id IS NOT NULL THEN
      RAISE EXCEPTION 'delivery envelope must be persisted after operation creation under a worker lease'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.delivery_envelope IS NOT NULL THEN
    IF ROW(
      NEW.delivery_envelope,
      NEW.delivery_envelope_sha256,
      NEW.delivery_envelope_issued_at_unix_seconds,
      NEW.delivery_envelope_expires_at_unix_seconds,
      NEW.backend_signing_key_id
    ) IS DISTINCT FROM ROW(
      OLD.delivery_envelope,
      OLD.delivery_envelope_sha256,
      OLD.delivery_envelope_issued_at_unix_seconds,
      OLD.delivery_envelope_expires_at_unix_seconds,
      OLD.backend_signing_key_id
    ) THEN
      RAISE EXCEPTION 'persisted credential rotation delivery envelope is immutable'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.delivery_envelope IS NOT NULL THEN
    IF OLD.phase <> 'prepared'
       OR NEW.phase <> 'prepared'
       OR NEW.status <> 'processing'
       OR NEW.worker_id IS NULL
       OR NEW.locked_by IS NULL
       OR NEW.locked_until IS NULL
       OR NEW.locked_until <= clock_timestamp()
       OR NEW.lease_epoch <> OLD.lease_epoch THEN
      RAISE EXCEPTION 'delivery envelope can only be persisted by the current live worker lease before external side effects'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_delivery_envelope_insert_guard
  BEFORE INSERT ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_delivery_envelope();

CREATE TRIGGER server_credential_rotation_delivery_envelope_update_guard
  BEFORE UPDATE ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_delivery_envelope();

CREATE INDEX server_credential_rotation_envelope_expiry_idx
  ON server_credential_rotation_operations (delivery_envelope_expires_at_unix_seconds)
  WHERE delivery_envelope IS NOT NULL
    AND status IN ('pending', 'processing', 'retry_wait', 'dead_letter', 'recovery_required');

COMMENT ON COLUMN server_credential_rotation_operations.delivery_envelope IS
  'Exact immutable PSZH v1 bytes; retry workers must send these bytes and must never reseal the candidate.';
COMMENT ON COLUMN server_credential_rotation_operations.delivery_envelope_sha256 IS
  'Lowercase SHA-256 hex digest over the exact persisted PSZH v1 bytes, including the backend Ed25519 signature.';
COMMENT ON COLUMN server_credential_rotation_operations.backend_signing_key_id IS
  'Backend Ed25519 signing-key identifier embedded in the persisted PSZH v1 envelope; no private key material is stored.';
