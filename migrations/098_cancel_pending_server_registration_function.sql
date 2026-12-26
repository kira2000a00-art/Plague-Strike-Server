-- API lifecycle transitions cancel pending registration work without direct
-- UPDATE access to the encrypted registration outbox. Build the function in
-- the active migration schema so isolated-schema integration tests stay isolated.
DO $migration$
DECLARE
  target_schema TEXT := current_schema();
BEGIN
  EXECUTE format($ddl$
    CREATE OR REPLACE FUNCTION %I.cancel_pending_server_registration(p_registration_request_id uuid)
    RETURNS void
    LANGUAGE sql
    SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $function$
      UPDATE %I.server_registration_outbox
      SET status = 'dead_letter',
          worker_id = NULL,
          locked_by = NULL,
          locked_until = NULL,
          last_error_code = 'server_terminated',
          updated_at = clock_timestamp()
      WHERE registration_request_id = p_registration_request_id
        AND status IN ('pending', 'processing');
    $function$;
  $ddl$, target_schema, target_schema);

  EXECUTE format(
    'REVOKE ALL ON FUNCTION %I.cancel_pending_server_registration(uuid) FROM PUBLIC',
    target_schema
  );
  EXECUTE format(
    'COMMENT ON FUNCTION %I.cancel_pending_server_registration(uuid) IS %L',
    target_schema,
    'Cancels pending registration work after the API has locked and terminated its server instance; does not expose outbox credentials.'
  );
END
$migration$;
