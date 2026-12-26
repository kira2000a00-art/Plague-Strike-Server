-- API lifecycle transitions must cancel a pending registration without direct
-- UPDATE access to the encrypted registration outbox.
CREATE OR REPLACE FUNCTION public.cancel_pending_server_registration(p_registration_request_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  UPDATE public.server_registration_outbox
  SET status = 'dead_letter',
      worker_id = NULL,
      locked_by = NULL,
      locked_until = NULL,
      last_error_code = 'server_terminated',
      updated_at = clock_timestamp()
  WHERE registration_request_id = p_registration_request_id
    AND status IN ('pending', 'processing');
$function$;

REVOKE ALL ON FUNCTION public.cancel_pending_server_registration(uuid) FROM PUBLIC;

COMMENT ON FUNCTION public.cancel_pending_server_registration(uuid) IS
  'Cancels pending registration work after the API has locked and terminated its server instance; does not expose outbox credentials.';
