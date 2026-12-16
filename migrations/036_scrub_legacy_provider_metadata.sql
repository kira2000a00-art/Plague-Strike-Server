-- Remove arbitrary provider-returned metadata retained by older worker versions.
-- The durable operation UUID is the canonical source for this orchestration tag.
UPDATE provider_provisioning_operations
SET provider_metadata = jsonb_build_object(
  'psz_managed_by', 'plague-strike',
  'psz_operation_id', operation_id::text
)
WHERE provider_server_id IS NOT NULL
  AND provider_metadata IS NOT NULL;
