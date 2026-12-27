-- Durable, lease-fenced Helper generation inspection for credential rotation.
-- This is an authenticated read-only observation, not a fifth PSZR action.
-- The heartbeat sequence is snapshotted when the observation is persisted; readiness
-- must require a later authenticated heartbeat for the same target generation.

ALTER TABLE server_credential_rotation_operations
  ADD COLUMN helper_inspection_id TEXT,
  ADD COLUMN helper_inspection_sha256 CHAR(64),
  ADD COLUMN helper_inspection_target_generation BIGINT,
  ADD COLUMN helper_inspection_observed_generation BIGINT,
  ADD COLUMN helper_inspection_process_state TEXT,
  ADD COLUMN helper_inspection_healthy BOOLEAN,
  ADD COLUMN helper_inspection_observed_at TIMESTAMPTZ,
  ADD COLUMN helper_inspection_received_at TIMESTAMPTZ,
  ADD COLUMN helper_inspection_heartbeat_sequence BIGINT;

ALTER TABLE server_credential_rotation_operations
  ADD CONSTRAINT server_credential_rotation_helper_inspection_bundle_ck
  CHECK (
    (
      helper_inspection_id IS NULL
      AND helper_inspection_sha256 IS NULL
      AND helper_inspection_target_generation IS NULL
      AND helper_inspection_observed_generation IS NULL
      AND helper_inspection_process_state IS NULL
      AND helper_inspection_healthy IS NULL
      AND helper_inspection_observed_at IS NULL
      AND helper_inspection_received_at IS NULL
      AND helper_inspection_heartbeat_sequence IS NULL
    )
    OR
    (
      helper_inspection_id IS NOT NULL
      AND length(helper_inspection_id) BETWEEN 1 AND 128
      AND helper_inspection_id ~ '^[A-Za-z0-9._:-]+$'
      AND helper_inspection_sha256 IS NOT NULL
      AND helper_inspection_sha256 ~ '^[0-9a-f]{64}$'
      AND helper_inspection_target_generation IS NOT NULL
      AND helper_inspection_target_generation = target_process_generation
      AND helper_inspection_observed_generation IS NOT NULL
      AND helper_inspection_observed_generation = target_process_generation
      AND helper_inspection_process_state = 'running'
      AND helper_inspection_healthy IS TRUE
      AND helper_inspection_observed_at IS NOT NULL
      AND helper_inspection_received_at IS NOT NULL
      AND helper_inspection_heartbeat_sequence IS NOT NULL
      AND helper_inspection_heartbeat_sequence >= 0
      AND helper_inspection_observed_at <= helper_inspection_received_at + INTERVAL '30 seconds'
      AND helper_inspection_observed_at >= helper_inspection_received_at - INTERVAL '5 minutes'
    )
  );

CREATE FUNCTION enforce_server_credential_rotation_helper_inspection()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  registry_generation BIGINT;
  registry_heartbeat_sequence BIGINT;
BEGIN
  IF ROW(
    NEW.helper_inspection_id,
    NEW.helper_inspection_sha256,
    NEW.helper_inspection_target_generation,
    NEW.helper_inspection_observed_generation,
    NEW.helper_inspection_process_state,
    NEW.helper_inspection_healthy,
    NEW.helper_inspection_observed_at,
    NEW.helper_inspection_received_at,
    NEW.helper_inspection_heartbeat_sequence
  ) IS NOT DISTINCT FROM ROW(
    OLD.helper_inspection_id,
    OLD.helper_inspection_sha256,
    OLD.helper_inspection_target_generation,
    OLD.helper_inspection_observed_generation,
    OLD.helper_inspection_process_state,
    OLD.helper_inspection_healthy,
    OLD.helper_inspection_observed_at,
    OLD.helper_inspection_received_at,
    OLD.helper_inspection_heartbeat_sequence
  ) THEN
    RETURN NEW;
  END IF;

  IF OLD.helper_inspection_id IS NOT NULL THEN
    RAISE EXCEPTION 'persisted Helper generation inspection is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.helper_inspection_id IS NULL
     OR NEW.phase <> 'start_requested'
     OR OLD.phase <> 'start_requested'
     OR OLD.status <> 'processing'
     OR NEW.status <> 'processing'
     OR OLD.worker_id IS NULL
     OR NEW.worker_id IS DISTINCT FROM OLD.worker_id
     OR OLD.locked_by IS NULL
     OR NEW.locked_by IS DISTINCT FROM OLD.locked_by
     OR OLD.lease_epoch <> NEW.lease_epoch
     OR OLD.locked_until IS NULL
     OR OLD.locked_until <= clock_timestamp()
     OR NEW.locked_until IS DISTINCT FROM OLD.locked_until THEN
    RAISE EXCEPTION 'Helper generation inspection requires the unchanged live operation worker lease at start_requested'
      USING ERRCODE = '23514';
  END IF;

  -- The backend receipt time is assigned by PostgreSQL, never supplied by the worker.
  NEW.helper_inspection_received_at := clock_timestamp();

  IF NEW.helper_inspection_target_generation IS DISTINCT FROM NEW.target_process_generation
     OR NEW.helper_inspection_observed_generation IS DISTINCT FROM NEW.target_process_generation
     OR NEW.helper_inspection_process_state IS DISTINCT FROM 'running'
     OR NEW.helper_inspection_healthy IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Helper inspection must confirm a healthy running process at the exact target generation'
      USING ERRCODE = '23514';
  END IF;

  SELECT process_generation, heartbeat_sequence
    INTO registry_generation, registry_heartbeat_sequence
    FROM server_instances
   WHERE server_instance_id = OLD.server_instance_id
   FOR SHARE;

  IF NOT FOUND
     OR registry_generation <> NEW.target_process_generation
     OR NEW.helper_inspection_heartbeat_sequence IS DISTINCT FROM registry_heartbeat_sequence THEN
    RAISE EXCEPTION 'Helper inspection heartbeat snapshot must match the current registry generation and sequence'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.helper_inspection_observed_at > NEW.helper_inspection_received_at + INTERVAL '30 seconds'
     OR NEW.helper_inspection_observed_at < NEW.helper_inspection_received_at - INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'Helper inspection observation timestamp is outside the accepted freshness window'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_helper_inspection_guard
  BEFORE UPDATE ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_helper_inspection();

COMMENT ON COLUMN server_credential_rotation_operations.helper_inspection_sha256 IS
  'SHA-256 of the exact canonical Helper inspection response; response bytes are not retained.';
COMMENT ON COLUMN server_credential_rotation_operations.helper_inspection_heartbeat_sequence IS
  'Registry heartbeat sequence captured atomically with inspection persistence; readiness requires a later authenticated heartbeat.';
COMMENT ON FUNCTION enforce_server_credential_rotation_helper_inspection() IS
  'Persists one immutable healthy target-generation inspection under the unchanged live worker lease and snapshots the registry heartbeat sequence.';
