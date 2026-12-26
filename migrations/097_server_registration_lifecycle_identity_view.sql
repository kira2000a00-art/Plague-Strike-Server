-- Expose only non-secret registration identity metadata to the API lifecycle guard.
-- The API must not receive SELECT on the encrypted outbox table itself.
CREATE OR REPLACE VIEW public.server_registration_lifecycle_identity
WITH (security_barrier = true)
AS
SELECT registration_request_id, provider_server_id, server_instance_id
FROM public.server_registration_outbox;

COMMENT ON VIEW public.server_registration_lifecycle_identity IS
  'Non-secret registration identity projection for API lifecycle checks; never exposes encrypted credentials or digests.';
