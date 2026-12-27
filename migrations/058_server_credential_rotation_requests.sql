-- Durable ingress inbox for official Dedicated Server credential rotation.
-- The API stores intent only. Credential candidates and Operational KEK access remain worker-only.
-- Operation creation and inbox acceptance are committed together by the worker.

CREATE TABLE server_credential_rotation_requests (
  operation_id UUID PRIMARY KEY,
  server_instance_id UUID NOT NULL
    REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  expected_process_generation BIGINT NOT NULL
    CHECK (expected_process_generation >= 0
      AND expected_process_generation < 9223372036854775807),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending', 'processing', 'retry_wait',
      'accepted', 'rejected', 'dead_letter', 'cancelled'
    )),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  last_error_code TEXT
    CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  accepted_at TIMESTAMPTZ,
  rejected_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,

  CONSTRAINT server_credential_rotation_request_lease_ck
    CHECK (
      (status = 'processing'
        AND worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
      OR
      (status <> 'processing'
        AND worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    ),
  CONSTRAINT server_credential_rotation_request_terminal_ck
    CHECK (
      (status = 'accepted'
        AND accepted_at IS NOT NULL AND rejected_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'rejected'
        AND accepted_at IS NULL AND rejected_at IS NOT NULL AND cancelled_at IS NULL)
      OR
      (status = 'cancelled'
        AND accepted_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NOT NULL)
      OR
      (status IN ('pending', 'processing', 'retry_wait', 'dead_letter')
        AND accepted_at IS NULL AND rejected_at IS NULL AND cancelled_at IS NULL)
    )
);

CREATE UNIQUE INDEX server_credential_rotation_request_one_unresolved_per_server_idx
  ON server_credential_rotation_requests (server_instance_id)
  WHERE status IN ('pending', 'processing', 'retry_wait', 'dead_letter');

CREATE INDEX server_credential_rotation_request_claim_idx
  ON server_credential_rotation_requests (available_at, created_at)
  WHERE status IN ('pending', 'retry_wait');

CREATE INDEX server_credential_rotation_request_expired_lease_idx
  ON server_credential_rotation_requests (locked_until, created_at)
  WHERE status = 'processing';

CREATE INDEX server_credential_rotation_request_history_idx
  ON server_credential_rotation_requests (server_instance_id, created_at DESC);

-- Serialize request admission against both other requests and existing rotation operations.
-- The server row is the common lock used by migration 057's operation INSERT guard.
CREATE FUNCTION validate_server_credential_rotation_request_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  current_generation BIGINT;
BEGIN
  SELECT process_generation
    INTO current_generation
    FROM server_instances
    WHERE server_instance_id = NEW.server_instance_id
    FOR UPDATE;

  IF current_generation IS NULL
     OR current_generation <> NEW.expected_process_generation THEN
    RAISE EXCEPTION 'server credential rotation request expected process generation is stale'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM server_credential_rotation_operations
     WHERE server_instance_id = NEW.server_instance_id
       AND status IN ('pending', 'processing', 'retry_wait', 'dead_letter', 'recovery_required')
  ) THEN
    RAISE EXCEPTION 'server already has an unresolved credential rotation operation'
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_request_insert_guard
  BEFORE INSERT ON server_credential_rotation_requests
  FOR EACH ROW
  EXECUTE FUNCTION validate_server_credential_rotation_request_insert();

-- Identity is immutable. Terminal states are final. Cancellation is safe only before
-- the worker has created the operation row; UPDATE's row lock serializes against handoff.
CREATE FUNCTION enforce_server_credential_rotation_request_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF ROW(
    NEW.operation_id, NEW.server_instance_id, NEW.expected_process_generation, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.operation_id, OLD.server_instance_id, OLD.expected_process_generation, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'server credential rotation request identity is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status IN ('accepted', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'terminal server credential rotation request cannot be changed'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.attempts < OLD.attempts OR NEW.lease_epoch < OLD.lease_epoch THEN
    RAISE EXCEPTION 'server credential rotation request counters cannot decrease'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'processing' AND OLD.status <> 'processing' THEN
    IF NEW.lease_epoch <> OLD.lease_epoch + 1
       OR NEW.attempts <> OLD.attempts + 1
       OR NEW.locked_until <= clock_timestamp() THEN
      RAISE EXCEPTION 'claiming a rotation request must advance attempt and lease epoch with a future lease'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.status = 'processing' AND OLD.status = 'processing'
    AND ROW(NEW.worker_id, NEW.locked_by, NEW.lease_epoch)
        IS DISTINCT FROM ROW(OLD.worker_id, OLD.locked_by, OLD.lease_epoch) THEN
    IF OLD.locked_until > clock_timestamp()
       OR NEW.lease_epoch <> OLD.lease_epoch + 1
       OR NEW.attempts <> OLD.attempts + 1
       OR NEW.locked_until <= clock_timestamp() THEN
      RAISE EXCEPTION 'rotation request lease takeover requires expiry and a new fenced lease epoch'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'pending' AND NEW.status IN ('processing', 'rejected', 'cancelled', 'dead_letter'))
    OR (OLD.status = 'processing' AND NEW.status IN ('accepted', 'rejected', 'retry_wait', 'dead_letter'))
    OR (OLD.status = 'retry_wait' AND NEW.status IN ('processing', 'rejected', 'cancelled', 'dead_letter'))
    OR (OLD.status = 'dead_letter' AND NEW.status IN ('retry_wait', 'cancelled'))
  ) THEN
    RAISE EXCEPTION 'invalid server credential rotation request state transition'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'accepted' AND NOT EXISTS (
    SELECT 1
      FROM server_credential_rotation_operations o
     WHERE o.operation_id = NEW.operation_id
       AND o.server_instance_id = NEW.server_instance_id
       AND o.expected_process_generation = NEW.expected_process_generation
  ) THEN
    RAISE EXCEPTION 'rotation request cannot be accepted without its matching operation'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'cancelled' AND EXISTS (
    SELECT 1
      FROM server_credential_rotation_operations o
     WHERE o.operation_id = NEW.operation_id
  ) THEN
    RAISE EXCEPTION 'rotation request cannot be cancelled after operation creation'
      USING ERRCODE = '23514';
  END IF;

  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_request_update_guard
  BEFORE UPDATE ON server_credential_rotation_requests
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_request_update();

-- Request identity is the durable idempotency tombstone, including rejected/cancelled requests.
-- Do not delete it until a separate tombstone archive with equivalent uniqueness is implemented.
CREATE FUNCTION prevent_server_credential_rotation_request_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'server credential rotation request idempotency tombstones cannot be deleted'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER server_credential_rotation_request_delete_guard
  BEFORE DELETE ON server_credential_rotation_requests
  FOR EACH ROW
  EXECUTE FUNCTION prevent_server_credential_rotation_request_delete();

CREATE FUNCTION prevent_server_credential_rotation_request_truncate()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'server credential rotation request idempotency tombstones cannot be truncated'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER server_credential_rotation_request_truncate_guard
  BEFORE TRUNCATE ON server_credential_rotation_requests
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_server_credential_rotation_request_truncate();

-- Every durable operation must be created from its matching, leased inbox request.
-- The worker inserts the operation and marks the request accepted in the same transaction.
CREATE FUNCTION validate_server_credential_rotation_operation_request_handoff()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  request_row server_credential_rotation_requests%ROWTYPE;
BEGIN
  SELECT *
    INTO request_row
    FROM server_credential_rotation_requests
   WHERE operation_id = NEW.operation_id
   FOR UPDATE;

  IF NOT FOUND
     OR request_row.status <> 'processing'
     OR request_row.server_instance_id <> NEW.server_instance_id
     OR request_row.expected_process_generation <> NEW.expected_process_generation
     OR request_row.worker_id IS NULL
     OR request_row.locked_by IS NULL
     OR request_row.locked_until IS NULL
     OR request_row.locked_until <= clock_timestamp() THEN
    RAISE EXCEPTION 'rotation operation requires a matching live leased inbox request'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_operation_request_handoff_guard
  BEFORE INSERT ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION validate_server_credential_rotation_operation_request_handoff();

ALTER TABLE server_credential_rotation_operations
  ADD CONSTRAINT server_credential_rotation_operation_request_fk
  FOREIGN KEY (operation_id)
  REFERENCES server_credential_rotation_requests(operation_id)
  ON DELETE RESTRICT;
