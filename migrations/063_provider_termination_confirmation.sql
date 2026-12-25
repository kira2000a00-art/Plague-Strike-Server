-- Persist authoritative provider evidence before a termination operation can complete.
ALTER TABLE provider_operations
  ADD COLUMN provider_confirmation_status TEXT,
  ADD COLUMN provider_confirmation_id TEXT,
  ADD COLUMN provider_confirmed_at TIMESTAMPTZ;

ALTER TABLE provider_operations
  ADD CONSTRAINT provider_operations_confirmation_consistency CHECK (
    (status = 'completed' AND (
      (provider_confirmation_status IS NULL
        AND provider_confirmation_id IS NULL
        AND provider_confirmed_at IS NULL)
      OR
      (provider_confirmation_status IN ('terminated', 'already_absent')
        AND provider_confirmation_id IS NOT NULL
        AND length(provider_confirmation_id) BETWEEN 1 AND 256
        AND provider_confirmed_at IS NOT NULL)
    ))
    OR
    (status <> 'completed'
      AND provider_confirmation_status IS NULL
      AND provider_confirmation_id IS NULL
      AND provider_confirmed_at IS NULL)
  );
