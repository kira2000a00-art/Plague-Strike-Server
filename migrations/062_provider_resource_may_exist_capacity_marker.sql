-- Preserve fleet capacity when an external provider create may have succeeded
-- even though the backend never persisted the provider resource identifier.
ALTER TABLE provider_provisioning_operations
  ADD COLUMN IF NOT EXISTS resource_may_exist BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE provider_provisioning_operations
SET resource_may_exist = TRUE
WHERE provider_server_id IS NOT NULL AND resource_may_exist = FALSE;
