-- Least-privilege grants for the dedicated Server Process Bootstrap Worker.
-- Run as the database owner after migrations 014, 022, 025, 026 and 027.
-- The login role must be provisioned separately; this file never creates or
-- assigns a password to a login role.
--
-- Expected runtime login/group role: psz_server_bootstrap
-- This worker must NOT reuse psz_api_runtime, psz_migrator or a table owner.
--
-- The application uses unqualified table names and therefore expects public
-- in its search_path. Adjust the schema consistently if the deployment differs.

DO $
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psz_server_bootstrap') THEN
    RAISE EXCEPTION 'Required role psz_server_bootstrap does not exist; provision its login/secret first';
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO psz_server_bootstrap', current_database());
END
$;
GRANT USAGE ON SCHEMA public TO psz_server_bootstrap;
REVOKE CREATE ON SCHEMA public FROM psz_server_bootstrap;

-- Read only the provisioning fields used to identify a completed operation.
GRANT SELECT (
  operation_id,
  registration_request_id,
  server_instance_id,
  provider_server_id,
  status,
  completed_at
) ON TABLE public.provider_provisioning_operations TO psz_server_bootstrap;

-- Read only registration identity/state and encrypted bootstrap payload.
-- Plaintext credentials are decrypted in worker memory and are never stored
-- in the bootstrap operation table.
GRANT SELECT (
  registration_request_id,
  provider_server_id,
  server_instance_id,
  status,
  heartbeat_token_ciphertext,
  admission_credential_ciphertext
) ON TABLE public.server_registration_outbox TO psz_server_bootstrap;

-- Read only the server identity, generation, readiness and credential digest
-- needed to fence stale bootstrap operations.
GRANT SELECT (
  server_instance_id,
  provider_server_id,
  process_generation,
  status,
  last_heartbeat_at,
  admission_credential_hash
) ON TABLE public.server_instances TO psz_server_bootstrap;

-- The bootstrap queue is the only table this worker may insert/update.
GRANT SELECT ON TABLE public.server_process_bootstrap_operations TO psz_server_bootstrap;

GRANT INSERT (
  operation_id,
  provisioning_operation_id,
  registration_request_id,
  server_instance_id,
  provider_server_id,
  process_generation
) ON TABLE public.server_process_bootstrap_operations TO psz_server_bootstrap;

GRANT UPDATE (
  status,
  secret_delivery_receipt,
  start_receipt,
  attempts,
  failure_attempts,
  available_at,
  worker_id,
  locked_by,
  locked_until,
  last_error_code,
  updated_at,
  ready_at
) ON TABLE public.server_process_bootstrap_operations TO psz_server_bootstrap;

-- No DELETE, TRUNCATE, REFERENCES, TRIGGER, schema CREATE, or ownership rights
-- are granted by this script. Existing grants inherited through other roles
-- must be reviewed separately; PostgreSQL privileges are additive.
