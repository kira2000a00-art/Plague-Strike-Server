-- Add an idempotency key for trusted match-allocation reservation requests.
ALTER TABLE admission_reservations
  ADD COLUMN IF NOT EXISTS allocation_request_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS admission_reservations_allocation_request_id_uidx
  ON admission_reservations (allocation_request_id)
  WHERE allocation_request_id IS NOT NULL;
