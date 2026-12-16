-- Record whether a provider create call may have produced an external resource.
-- This remains true after an ambiguous outcome until the resource is identified and lifecycle-managed.
ALTER TABLE provider_provisioning_operations
  ADD COLUMN IF NOT EXISTS resource_may_exist BOOLEAN NOT NULL DEFAULT FALSE;
