-- Capture the post-inspection ready heartbeat without publishing matchmaking readiness.
-- The worker performs the final operation/server ready transition atomically.

ALTER TABLE server_credential_rotation_operations
  ADD COLUMN helper_inspection_ready_heartbeat_sequence BIGINT;

ALTER TABLE server_credential_rotation_operations
  ADD CONSTRAINT server_credential_rotation_ready_heartbeat_sequence_ck
  CHECK (
    helper_inspection_ready_heartbeat_sequence IS NULL
    OR (
      helper_inspection_id IS NOT NULL
      AND helper_inspection_heartbeat_sequence IS NOT NULL
      AND helper_inspection_ready_heartbeat_sequence > helper_inspection_heartbeat_sequence
    )
  );

CREATE FUNCTION enforce_server_credential_rotation_ready_heartbeat()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.helper_inspection_ready_heartbeat_sequence IS NOT DISTINCT FROM
     NEW.helper_inspection_ready_heartbeat_sequence THEN
    RETURN NEW;
  END IF;

  IF OLD.helper_inspection_ready_heartbeat_sequence IS NOT NULL
     OR NEW.helper_inspection_ready_heartbeat_sequence IS NULL
     OR OLD.helper_inspection_id IS NULL
     OR OLD.phase <> 'start_requested'
     OR NEW.phase <> 'start_requested'
     OR OLD.status <> 'processing'
     OR NEW.status <> 'processing'
     OR OLD.worker_id IS DISTINCT FROM NEW.worker_id
     OR OLD.locked_by IS DISTINCT FROM NEW.locked_by
     OR OLD.lease_epoch IS DISTINCT FROM NEW.lease_epoch
     OR OLD.locked_until IS NULL
     OR OLD.locked_until <= clock_timestamp()
     OR NEW.locked_until IS DISTINCT FROM OLD.locked_until
     OR NEW.helper_inspection_ready_heartbeat_sequence <= OLD.helper_inspection_heartbeat_sequence THEN
    RAISE EXCEPTION 'ready heartbeat marker requires the unchanged live operation lease and a post-inspection heartbeat'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_ready_heartbeat_guard
  BEFORE UPDATE ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_ready_heartbeat();

COMMENT ON COLUMN server_credential_rotation_operations.helper_inspection_ready_heartbeat_sequence IS
  'First authenticated ready heartbeat sequence strictly after durable Helper inspection; does not itself make the server matchmaking-ready.';
