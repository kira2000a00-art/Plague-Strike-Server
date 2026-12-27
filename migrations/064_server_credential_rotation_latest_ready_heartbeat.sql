-- Permit the marker to follow the latest ready heartbeat. A later non-ready
-- heartbeat advances server_instances.heartbeat_sequence without advancing this
-- marker, so finalization can require exact sequence equality.

CREATE OR REPLACE FUNCTION enforce_server_credential_rotation_ready_heartbeat()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.helper_inspection_ready_heartbeat_sequence IS NOT DISTINCT FROM
     NEW.helper_inspection_ready_heartbeat_sequence THEN
    RETURN NEW;
  END IF;

  IF NEW.helper_inspection_ready_heartbeat_sequence IS NULL
     OR OLD.helper_inspection_id IS NULL
     OR OLD.phase <> 'start_requested'
     OR NEW.phase <> 'start_requested'
     OR OLD.status <> 'processing'
     OR NEW.status <> 'processing'
     OR OLD.worker_id IS NULL
     OR OLD.worker_id IS DISTINCT FROM NEW.worker_id
     OR OLD.locked_by IS NULL
     OR OLD.locked_by IS DISTINCT FROM NEW.locked_by
     OR OLD.lease_epoch IS DISTINCT FROM NEW.lease_epoch
     OR OLD.locked_until IS NULL
     OR OLD.locked_until <= clock_timestamp()
     OR NEW.locked_until IS DISTINCT FROM OLD.locked_until
     OR NEW.helper_inspection_ready_heartbeat_sequence <=
        COALESCE(OLD.helper_inspection_ready_heartbeat_sequence, OLD.helper_inspection_heartbeat_sequence)
     OR NEW.helper_inspection_ready_heartbeat_sequence <= OLD.helper_inspection_heartbeat_sequence THEN
    RAISE EXCEPTION 'ready heartbeat marker requires the unchanged live operation lease and a strictly newer post-inspection heartbeat'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION enforce_server_credential_rotation_ready_heartbeat() IS
  'Allows only strictly increasing post-inspection ready heartbeat markers under the unchanged live operation lease; finalization must match the latest registry heartbeat sequence.';

COMMENT ON COLUMN server_credential_rotation_operations.helper_inspection_ready_heartbeat_sequence IS
  'Latest authenticated zero-player ready heartbeat sequence strictly after durable Helper inspection; finalization requires exact equality with the current registry heartbeat sequence.';
