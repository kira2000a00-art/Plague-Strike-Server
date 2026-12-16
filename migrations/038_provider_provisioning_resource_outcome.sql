-- Record whether a provider create call may have produced an external resource.
-- This remains true after an ambiguous outcome until the resource is identified and lifecycle-managed.
ALTER TABLE provider_provisioning_operations
  ADD COLUMN IF NOT EXISTS resource_may_exist BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS provider_provisioning_uncertain_global_idx
  ON provider_provisioning_operations (operation_id)
  WHERE status = 'dead_letter'
    AND (provider_server_id IS NOT NULL OR resource_may_exist = TRUE);

CREATE INDEX IF NOT EXISTS provider_provisioning_uncertain_region_idx
  ON provider_provisioning_operations (region, build_id)
  WHERE status = 'dead_letter'
    AND (provider_server_id IS NOT NULL OR resource_may_exist = TRUE);
