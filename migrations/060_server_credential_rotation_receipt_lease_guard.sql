-- Enforce receipt writes at the database boundary, not only in the worker store.
-- The operation row must carry a live processing lease and exactly one action's
-- receipt bundle must be added with its corresponding one-step phase transition.

CREATE FUNCTION enforce_server_credential_rotation_receipt_lease()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  process_fenced_changed BOOLEAN;
  secrets_staged_changed BOOLEAN;
  credential_activated_changed BOOLEAN;
  start_requested_changed BOOLEAN;
  changed_count INTEGER;
BEGIN
  process_fenced_changed :=
    ROW(NEW.process_fenced_receipt_id, NEW.process_fenced_receipt_digest, NEW.process_fenced_receipt_sequence)
    IS DISTINCT FROM
    ROW(OLD.process_fenced_receipt_id, OLD.process_fenced_receipt_digest, OLD.process_fenced_receipt_sequence);
  secrets_staged_changed :=
    ROW(NEW.secrets_staged_receipt_id, NEW.secrets_staged_receipt_digest, NEW.secrets_staged_receipt_sequence)
    IS DISTINCT FROM
    ROW(OLD.secrets_staged_receipt_id, OLD.secrets_staged_receipt_digest, OLD.secrets_staged_receipt_sequence);
  credential_activated_changed :=
    ROW(NEW.credential_activated_receipt_id, NEW.credential_activated_receipt_digest, NEW.credential_activated_receipt_sequence)
    IS DISTINCT FROM
    ROW(OLD.credential_activated_receipt_id, OLD.credential_activated_receipt_digest, OLD.credential_activated_receipt_sequence);
  start_requested_changed :=
    ROW(NEW.start_requested_receipt_id, NEW.start_requested_receipt_digest, NEW.start_requested_receipt_sequence)
    IS DISTINCT FROM
    ROW(OLD.start_requested_receipt_id, OLD.start_requested_receipt_digest, OLD.start_requested_receipt_sequence);

  changed_count :=
    process_fenced_changed::INTEGER + secrets_staged_changed::INTEGER
    + credential_activated_changed::INTEGER + start_requested_changed::INTEGER;

  IF changed_count = 0 THEN
    RETURN NEW;
  END IF;

  IF changed_count <> 1 THEN
    RAISE EXCEPTION 'one helper receipt action may be persisted per operation update'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'processing'
     OR NEW.status <> 'processing'
     OR OLD.worker_id IS NULL OR NEW.worker_id IS DISTINCT FROM OLD.worker_id
     OR OLD.locked_by IS NULL OR NEW.locked_by IS DISTINCT FROM OLD.locked_by
     OR OLD.lease_epoch <> NEW.lease_epoch
     OR OLD.locked_until IS NULL OR OLD.locked_until <= clock_timestamp()
     OR NEW.locked_until IS DISTINCT FROM OLD.locked_until THEN
    RAISE EXCEPTION 'helper receipt persistence requires the unchanged live operation worker lease'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.delivery_envelope IS NULL THEN
    RAISE EXCEPTION 'helper receipt persistence requires the immutable PSZH delivery envelope'
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM server_credential_helper_keys key_row
     WHERE key_row.server_instance_id = OLD.server_instance_id
       AND key_row.key_id = OLD.helper_signing_key_id
       AND key_row.key_purpose = 'receipt_ed25519'
       AND key_row.status = 'active'
  ) THEN
    RAISE EXCEPTION 'helper receipt signing key must remain active while receipt is persisted'
      USING ERRCODE = '23514';
  END IF;

  IF process_fenced_changed THEN
    IF OLD.phase <> 'prepared' OR NEW.phase <> 'process_fenced'
       OR OLD.process_fenced_receipt_id IS NOT NULL
       OR NEW.process_fenced_receipt_id IS NULL
       OR NEW.process_fenced_receipt_digest !~ '^[0-9a-f]{64}$'
       OR NEW.process_fenced_receipt_sequence IS NULL
       OR NEW.process_fenced_receipt_sequence <= 0
       OR ROW(NEW.secrets_staged_receipt_id, NEW.secrets_staged_receipt_digest, NEW.secrets_staged_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.secrets_staged_receipt_id, OLD.secrets_staged_receipt_digest, OLD.secrets_staged_receipt_sequence)
       OR ROW(NEW.credential_activated_receipt_id, NEW.credential_activated_receipt_digest, NEW.credential_activated_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.credential_activated_receipt_id, OLD.credential_activated_receipt_digest, OLD.credential_activated_receipt_sequence)
       OR ROW(NEW.start_requested_receipt_id, NEW.start_requested_receipt_digest, NEW.start_requested_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.start_requested_receipt_id, OLD.start_requested_receipt_digest, OLD.start_requested_receipt_sequence) THEN
      RAISE EXCEPTION 'process-fenced receipt must atomically advance prepared to process_fenced'
        USING ERRCODE = '23514';
    END IF;
  ELSIF secrets_staged_changed THEN
    IF OLD.phase <> 'process_fenced' OR NEW.phase <> 'secrets_staged'
       OR OLD.secrets_staged_receipt_id IS NOT NULL
       OR NEW.secrets_staged_receipt_id IS NULL
       OR NEW.secrets_staged_receipt_digest !~ '^[0-9a-f]{64}$'
       OR NEW.secrets_staged_receipt_sequence IS NULL
       OR NEW.secrets_staged_receipt_sequence <= OLD.process_fenced_receipt_sequence
       OR ROW(NEW.process_fenced_receipt_id, NEW.process_fenced_receipt_digest, NEW.process_fenced_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.process_fenced_receipt_id, OLD.process_fenced_receipt_digest, OLD.process_fenced_receipt_sequence)
       OR ROW(NEW.credential_activated_receipt_id, NEW.credential_activated_receipt_digest, NEW.credential_activated_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.credential_activated_receipt_id, OLD.credential_activated_receipt_digest, OLD.credential_activated_receipt_sequence)
       OR ROW(NEW.start_requested_receipt_id, NEW.start_requested_receipt_digest, NEW.start_requested_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.start_requested_receipt_id, OLD.start_requested_receipt_digest, OLD.start_requested_receipt_sequence) THEN
      RAISE EXCEPTION 'secrets-staged receipt must atomically advance process_fenced to secrets_staged with a higher sequence'
        USING ERRCODE = '23514';
    END IF;
  ELSIF credential_activated_changed THEN
    IF OLD.phase <> 'registry_committed' OR NEW.phase <> 'credential_activated'
       OR OLD.credential_activated_receipt_id IS NOT NULL
       OR NEW.credential_activated_receipt_id IS NULL
       OR NEW.credential_activated_receipt_digest !~ '^[0-9a-f]{64}$'
       OR NEW.credential_activated_receipt_sequence IS NULL
       OR NEW.credential_activated_receipt_sequence <= OLD.secrets_staged_receipt_sequence
       OR ROW(NEW.process_fenced_receipt_id, NEW.process_fenced_receipt_digest, NEW.process_fenced_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.process_fenced_receipt_id, OLD.process_fenced_receipt_digest, OLD.process_fenced_receipt_sequence)
       OR ROW(NEW.secrets_staged_receipt_id, NEW.secrets_staged_receipt_digest, NEW.secrets_staged_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.secrets_staged_receipt_id, OLD.secrets_staged_receipt_digest, OLD.secrets_staged_receipt_sequence)
       OR ROW(NEW.start_requested_receipt_id, NEW.start_requested_receipt_digest, NEW.start_requested_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.start_requested_receipt_id, OLD.start_requested_receipt_digest, OLD.start_requested_receipt_sequence) THEN
      RAISE EXCEPTION 'credential-activated receipt must atomically advance registry_committed to credential_activated with a higher sequence'
        USING ERRCODE = '23514';
    END IF;
  ELSIF start_requested_changed THEN
    IF OLD.phase <> 'credential_activated' OR NEW.phase <> 'start_requested'
       OR OLD.start_requested_receipt_id IS NOT NULL
       OR NEW.start_requested_receipt_id IS NULL
       OR NEW.start_requested_receipt_digest !~ '^[0-9a-f]{64}$'
       OR NEW.start_requested_receipt_sequence IS NULL
       OR NEW.start_requested_receipt_sequence <= OLD.credential_activated_receipt_sequence
       OR ROW(NEW.process_fenced_receipt_id, NEW.process_fenced_receipt_digest, NEW.process_fenced_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.process_fenced_receipt_id, OLD.process_fenced_receipt_digest, OLD.process_fenced_receipt_sequence)
       OR ROW(NEW.secrets_staged_receipt_id, NEW.secrets_staged_receipt_digest, NEW.secrets_staged_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.secrets_staged_receipt_id, OLD.secrets_staged_receipt_digest, OLD.secrets_staged_receipt_sequence)
       OR ROW(NEW.credential_activated_receipt_id, NEW.credential_activated_receipt_digest, NEW.credential_activated_receipt_sequence)
          IS DISTINCT FROM ROW(OLD.credential_activated_receipt_id, OLD.credential_activated_receipt_digest, OLD.credential_activated_receipt_sequence) THEN
      RAISE EXCEPTION 'start-requested receipt must atomically advance credential_activated to start_requested with a higher sequence'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_receipt_lease_guard
  BEFORE UPDATE ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_receipt_lease();

COMMENT ON FUNCTION enforce_server_credential_rotation_receipt_lease() IS
  'Requires each PSZR receipt bundle to be added once with its matching one-step phase transition under an unchanged, unexpired processing lease and active pinned helper key.';
