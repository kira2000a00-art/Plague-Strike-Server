-- Durable recovery material for process credential rotation.
-- Candidate credentials are AES-256-GCM encrypted by the API with a dedicated key.
CREATE TABLE IF NOT EXISTS server_process_credential_rotations (
  rotation_id UUID PRIMARY KEY,
  server_instance_id UUID NOT NULL REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  expected_process_generation BIGINT NOT NULL CHECK (expected_process_generation >= 0),
  process_generation BIGINT NOT NULL CHECK (process_generation > expected_process_generation),
  admission_credential_ciphertext TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT server_process_credential_rotations_generation_step
    CHECK (process_generation = expected_process_generation + 1),
  CONSTRAINT server_process_credential_rotations_one_per_generation
    UNIQUE (server_instance_id, expected_process_generation)
);

CREATE INDEX IF NOT EXISTS server_process_credential_rotations_server_idx
  ON server_process_credential_rotations (server_instance_id, process_generation DESC);
