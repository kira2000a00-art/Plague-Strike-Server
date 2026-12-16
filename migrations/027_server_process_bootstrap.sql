-- Durable process bootstrap handoff. Raw credentials remain encrypted in server_registration_outbox.
CREATE TABLE IF NOT EXISTS server_process_bootstrap_operations (
  operation_id UUID PRIMARY KEY,
  provisioning_operation_id UUID NOT NULL UNIQUE
    REFERENCES provider_provisioning_operations(operation_id) ON DELETE RESTRICT,
  registration_request_id UUID NOT NULL UNIQUE
    REFERENCES server_registration_outbox(registration_request_id) ON DELETE RESTRICT,
  server_instance_id UUID NOT NULL UNIQUE
    REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  provider_server_id TEXT NOT NULL UNIQUE CHECK (length(provider_server_id) BETWEEN 1 AND 256),
  process_generation BIGINT NOT NULL CHECK (process_generation >= 1),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'secrets_delivered', 'start_requested', 'ready', 'dead_letter')),
  secret_delivery_receipt TEXT
    CHECK (secret_delivery_receipt IS NULL OR (secret_delivery_receipt ~ '^[A-Za-z0-9._:-]+,
  start_receipt TEXT
    CHECK (start_receipt IS NULL OR (start_receipt ~ '^[A-Za-z0-9._:-]+,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ready_at TIMESTAMPTZ,
  CONSTRAINT server_process_bootstrap_lease_consistency CHECK (
    (worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    OR (worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
  ),
  CONSTRAINT server_process_bootstrap_phase_consistency CHECK (
    (status = 'pending' AND secret_delivery_receipt IS NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'secrets_delivered' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'start_requested' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NULL)
    OR (status = 'ready' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NOT NULL)
    OR (status = 'dead_letter' AND ready_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS server_process_bootstrap_claim_idx
  ON server_process_bootstrap_operations (available_at, created_at)
  WHERE status IN ('pending', 'secrets_delivered', 'start_requested');

CREATE INDEX IF NOT EXISTS server_process_bootstrap_expired_lease_idx
  ON server_process_bootstrap_operations (locked_until, created_at)
  WHERE locked_by IS NOT NULL;
 AND length(secret_delivery_receipt) BETWEEN 1 AND 256)),
  start_receipt TEXT
    CHECK (start_receipt IS NULL OR start_receipt ~ '^[A-Za-z0-9._:-]{1,256}$'),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ready_at TIMESTAMPTZ,
  CONSTRAINT server_process_bootstrap_lease_consistency CHECK (
    (worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    OR (worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
  ),
  CONSTRAINT server_process_bootstrap_phase_consistency CHECK (
    (status = 'pending' AND secret_delivery_receipt IS NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'secrets_delivered' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'start_requested' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NULL)
    OR (status = 'ready' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NOT NULL)
    OR (status = 'dead_letter' AND ready_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS server_process_bootstrap_claim_idx
  ON server_process_bootstrap_operations (available_at, created_at)
  WHERE status IN ('pending', 'secrets_delivered', 'start_requested');

CREATE INDEX IF NOT EXISTS server_process_bootstrap_expired_lease_idx
  ON server_process_bootstrap_operations (locked_until, created_at)
  WHERE locked_by IS NOT NULL;
 AND length(start_receipt) BETWEEN 1 AND 256)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ready_at TIMESTAMPTZ,
  CONSTRAINT server_process_bootstrap_lease_consistency CHECK (
    (worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    OR (worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
  ),
  CONSTRAINT server_process_bootstrap_phase_consistency CHECK (
    (status = 'pending' AND secret_delivery_receipt IS NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'secrets_delivered' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'start_requested' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NULL)
    OR (status = 'ready' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NOT NULL)
    OR (status = 'dead_letter' AND ready_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS server_process_bootstrap_claim_idx
  ON server_process_bootstrap_operations (available_at, created_at)
  WHERE status IN ('pending', 'secrets_delivered', 'start_requested');

CREATE INDEX IF NOT EXISTS server_process_bootstrap_expired_lease_idx
  ON server_process_bootstrap_operations (locked_until, created_at)
  WHERE locked_by IS NOT NULL;
 AND length(secret_delivery_receipt) BETWEEN 1 AND 256)),
  start_receipt TEXT
    CHECK (start_receipt IS NULL OR start_receipt ~ '^[A-Za-z0-9._:-]{1,256}$'),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ready_at TIMESTAMPTZ,
  CONSTRAINT server_process_bootstrap_lease_consistency CHECK (
    (worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    OR (worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
  ),
  CONSTRAINT server_process_bootstrap_phase_consistency CHECK (
    (status = 'pending' AND secret_delivery_receipt IS NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'secrets_delivered' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NULL AND ready_at IS NULL)
    OR (status = 'start_requested' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NULL)
    OR (status = 'ready' AND secret_delivery_receipt IS NOT NULL AND start_receipt IS NOT NULL AND ready_at IS NOT NULL)
    OR (status = 'dead_letter' AND ready_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS server_process_bootstrap_claim_idx
  ON server_process_bootstrap_operations (available_at, created_at)
  WHERE status IN ('pending', 'secrets_delivered', 'start_requested');

CREATE INDEX IF NOT EXISTS server_process_bootstrap_expired_lease_idx
  ON server_process_bootstrap_operations (locked_until, created_at)
  WHERE locked_by IS NOT NULL;
