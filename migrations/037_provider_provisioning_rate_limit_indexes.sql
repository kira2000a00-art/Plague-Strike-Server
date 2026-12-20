-- Efficient rolling-window accounting for durable provisioning intent creation.
-- Counts all intent states, including cancelled/completed, to prevent create/cancel churn.
CREATE INDEX IF NOT EXISTS provider_provisioning_created_at_rate_limit_idx
  ON provider_provisioning_operations (created_at);

CREATE INDEX IF NOT EXISTS provider_provisioning_region_created_at_rate_limit_idx
  ON provider_provisioning_operations (region, created_at);
