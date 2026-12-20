-- Plague-Strike Zombie admission persistence — PostgreSQL
-- Apply with a migration runner; do not execute on every request.

CREATE TABLE IF NOT EXISTS admission_reservations (
  reservation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  match_id TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'consumed', 'cancelled', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  consumed_at TIMESTAMPTZ,
  CONSTRAINT admission_reservations_consumed_at_check
    CHECK ((status = 'consumed') = (consumed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS admission_reservations_expiry_idx
  ON admission_reservations (expires_at)
  WHERE status = 'reserved';

CREATE TABLE IF NOT EXISTS consumed_admission_grants (
  jti TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL UNIQUE
    REFERENCES admission_reservations (reservation_id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL,
  match_id TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  grant_expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS consumed_admission_grants_expiry_idx
  ON consumed_admission_grants (grant_expires_at);
