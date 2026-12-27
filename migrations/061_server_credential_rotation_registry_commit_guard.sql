-- A registry phase marker is valid only after the authoritative server row has
-- the exact candidate digest and target generation under the same live operation lease.

CREATE FUNCTION enforce_server_credential_rotation_registry_commit()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  registry_generation BIGINT;
  registry_credential_hash CHAR(64);
  registry_heartbeat_sequence BIGINT;
  registry_status TEXT;
  registry_current_players INTEGER;
  helper_key_status TEXT;
BEGIN
  IF OLD.phase <> 'secrets_staged' OR NEW.phase <> 'registry_committed' THEN
    RETURN NEW;
  END IF;

  IF OLD.status <> 'processing'
     OR NEW.status <> 'processing'
     OR OLD.worker_id IS NULL OR NEW.worker_id IS DISTINCT FROM OLD.worker_id
     OR OLD.locked_by IS NULL OR NEW.locked_by IS DISTINCT FROM OLD.locked_by
     OR OLD.lease_epoch <> NEW.lease_epoch
     OR OLD.locked_until IS NULL OR OLD.locked_until <= clock_timestamp()
     OR NEW.locked_until IS DISTINCT FROM OLD.locked_until THEN
    RAISE EXCEPTION 'registry commit requires the unchanged live operation worker lease'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.delivery_envelope IS NULL
     OR NEW.process_fenced_receipt_id IS NULL
     OR NEW.secrets_staged_receipt_id IS NULL THEN
    RAISE EXCEPTION 'registry commit requires the immutable envelope and both prerequisite helper receipts'
      USING ERRCODE = '23514';
  END IF;

  SELECT status
    INTO helper_key_status
    FROM server_credential_helper_keys
   WHERE server_instance_id = OLD.server_instance_id
     AND key_id = OLD.helper_signing_key_id
     AND key_purpose = 'receipt_ed25519'
   FOR SHARE;

  IF helper_key_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'registry commit requires the pinned active helper receipt signing key'
      USING ERRCODE = '23514';
  END IF;

  SELECT process_generation, admission_credential_hash, heartbeat_sequence, status, current_players
    INTO registry_generation, registry_credential_hash, registry_heartbeat_sequence,
         registry_status, registry_current_players
    FROM server_instances
   WHERE server_instance_id = OLD.server_instance_id
   FOR SHARE;

  IF NOT FOUND
     OR registry_generation <> NEW.target_process_generation
     OR registry_credential_hash IS DISTINCT FROM NEW.admission_credential_hash
     OR registry_heartbeat_sequence <> 0
     OR registry_status NOT IN ('provisioning', 'offline')
     OR registry_current_players <> 0 THEN
    RAISE EXCEPTION 'registry commit marker requires the exact target generation and candidate digest on an idle server'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM match_allocations
     WHERE server_instance_id = OLD.server_instance_id::text
       AND status = 'allocated' AND expires_at > clock_timestamp()
  ) OR EXISTS (
    SELECT 1 FROM admission_reservations
     WHERE server_instance_id = OLD.server_instance_id::text
       AND status = 'reserved' AND expires_at > clock_timestamp()
  ) OR EXISTS (
    SELECT 1 FROM matchmaking_matches
     WHERE server_instance_id = OLD.server_instance_id
       AND status IN ('allocated', 'in_progress')
  ) THEN
    RAISE EXCEPTION 'registry commit is blocked by active allocations, reservations, or unresolved matches'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM provider_provisioning_operations
     WHERE server_instance_id = OLD.server_instance_id
  ) AND NOT EXISTS (
    SELECT 1 FROM server_process_bootstrap_operations
     WHERE server_instance_id = OLD.server_instance_id
       AND process_generation = 1 AND status = 'ready'
  ) THEN
    RAISE EXCEPTION 'registry commit is blocked until initial provider bootstrap is ready'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_registry_commit_guard
  BEFORE UPDATE OF phase ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_registry_commit();

COMMENT ON FUNCTION enforce_server_credential_rotation_registry_commit() IS
  'Allows secrets_staged -> registry_committed only under a live unchanged worker lease and after server_instances contains the exact candidate digest and target generation with no active use.';
