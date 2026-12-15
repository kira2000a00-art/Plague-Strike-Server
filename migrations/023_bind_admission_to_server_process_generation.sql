-- Bind allocations and admission reservations to the exact Dedicated Server process generation.
ALTER TABLE match_allocations
  ADD COLUMN IF NOT EXISTS server_process_generation BIGINT NOT NULL DEFAULT 0
    CHECK (server_process_generation >= 0);

ALTER TABLE admission_reservations
  ADD COLUMN IF NOT EXISTS server_process_generation BIGINT NOT NULL DEFAULT 0
    CHECK (server_process_generation >= 0);

-- Generation 0 is retained only for legacy/test rows. New allocations capture the
-- server_instances.process_generation under the same transaction/row lock.
