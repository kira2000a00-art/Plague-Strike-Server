-- Retained process-level liveness for provider operation workers.
CREATE TABLE IF NOT EXISTS provider_worker_instances (
  worker_id UUID PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  stopped_at TIMESTAMPTZ,
  health_status TEXT NOT NULL DEFAULT 'starting'
    CHECK (health_status IN ('starting', 'healthy', 'degraded', 'stopped')),
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  CONSTRAINT provider_worker_stopped_consistency CHECK (
    (health_status = 'stopped' AND stopped_at IS NOT NULL)
    OR (health_status <> 'stopped' AND stopped_at IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS provider_worker_liveness_idx
  ON provider_worker_instances (last_seen_at) WHERE stopped_at IS NULL;
