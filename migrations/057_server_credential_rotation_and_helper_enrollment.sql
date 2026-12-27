-- Durable official Dedicated Server helper enrollment and admission-credential rotation.
-- This migration is additive. It does not alter initial registration/bootstrap tables.
-- Raw enrollment tokens, private keys, plaintext credentials and DEKs are never stored here.

CREATE TABLE server_credential_helper_enrollment_tokens (
  enrollment_id UUID PRIMARY KEY,
  server_instance_id UUID NOT NULL
    REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  token_hash CHAR(64) NOT NULL UNIQUE
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  challenge_nonce_hash CHAR(64) NOT NULL UNIQUE
    CHECK (challenge_nonce_hash ~ '^[0-9a-f]{64}
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT server_credential_helper_enrollment_token_expiry_ck
    CHECK (expires_at > created_at),
  CONSTRAINT server_credential_helper_enrollment_token_terminal_ck
    CHECK (NOT (consumed_at IS NOT NULL AND revoked_at IS NOT NULL))
);

-- Enrollment token bindings are immutable and a token can be consumed or revoked once.
CREATE FUNCTION enforce_server_credential_helper_enrollment_token_update()
RETURNS trigger
LANGUAGE plpgsql
AS $
BEGIN
  IF ROW(
    NEW.enrollment_id, NEW.server_instance_id, NEW.token_hash,
    NEW.challenge_nonce_hash, NEW.expires_at, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.enrollment_id, OLD.server_instance_id, OLD.token_hash,
    OLD.challenge_nonce_hash, OLD.expires_at, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'server credential helper enrollment token identity is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.consumed_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'consumed or revoked server credential helper enrollment token is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF (NEW.consumed_at IS NULL) = (NEW.revoked_at IS NULL) THEN
    RAISE EXCEPTION 'enrollment token update must consume or revoke exactly once'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$;

CREATE TRIGGER server_credential_helper_enrollment_token_update_guard
  BEFORE UPDATE ON server_credential_helper_enrollment_tokens
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_helper_enrollment_token_update();

CREATE UNIQUE INDEX server_credential_helper_enrollment_one_open_token_idx
  ON server_credential_helper_enrollment_tokens (server_instance_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE INDEX server_credential_helper_enrollment_expiry_idx
  ON server_credential_helper_enrollment_tokens (expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE server_credential_helper_keys (
  server_instance_id UUID NOT NULL
    REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  key_id TEXT NOT NULL
    CHECK (key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  key_purpose TEXT NOT NULL
    CHECK (key_purpose IN ('hpke_x25519', 'receipt_ed25519')),
  algorithm TEXT NOT NULL,
  public_key BYTEA NOT NULL,
  public_key_sha256 CHAR(64) NOT NULL
    CHECK (public_key_sha256 ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'retired', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  activated_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  PRIMARY KEY (server_instance_id, key_id, key_purpose),
  CONSTRAINT server_credential_helper_key_algorithm_ck
    CHECK (
      (key_purpose = 'hpke_x25519' AND algorithm = 'X25519' AND octet_length(public_key) = 32)
      OR
      (key_purpose = 'receipt_ed25519' AND algorithm = 'Ed25519' AND octet_length(public_key) = 32)
    ),
  CONSTRAINT server_credential_helper_key_lifecycle_ck
    CHECK (
      (status = 'pending' AND activated_at IS NULL AND retired_at IS NULL AND revoked_at IS NULL)
      OR
      (status = 'active' AND activated_at IS NOT NULL AND retired_at IS NULL AND revoked_at IS NULL)
      OR
      (status = 'retired' AND activated_at IS NOT NULL AND retired_at IS NOT NULL AND revoked_at IS NULL)
      OR
      (status = 'revoked' AND revoked_at IS NOT NULL)
    )
);

-- Public-key identity and bytes are immutable; lifecycle transitions are one-way.
CREATE FUNCTION enforce_server_credential_helper_key_update()
RETURNS trigger
LANGUAGE plpgsql
AS $
BEGIN
  IF ROW(
    NEW.server_instance_id, NEW.key_id, NEW.key_purpose, NEW.algorithm,
    NEW.public_key, NEW.public_key_sha256, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.server_instance_id, OLD.key_id, OLD.key_purpose, OLD.algorithm,
    OLD.public_key, OLD.public_key_sha256, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'server credential helper key identity and material are immutable'
      USING ERRCODE = '23514';
  END IF;

  IF (OLD.activated_at IS NOT NULL AND NEW.activated_at IS DISTINCT FROM OLD.activated_at)
     OR (OLD.retired_at IS NOT NULL AND NEW.retired_at IS DISTINCT FROM OLD.retired_at)
     OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'server credential helper key lifecycle timestamps are immutable once set'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.status <> OLD.status AND NOT (
    (OLD.status = 'pending' AND NEW.status IN ('active', 'revoked'))
    OR (OLD.status = 'active' AND NEW.status IN ('retired', 'revoked'))
    OR (OLD.status = 'retired' AND NEW.status = 'revoked')
  ) THEN
    RAISE EXCEPTION 'invalid server credential helper key lifecycle transition'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$;

CREATE TRIGGER server_credential_helper_key_update_guard
  BEFORE UPDATE ON server_credential_helper_keys
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_helper_key_update();

CREATE UNIQUE INDEX server_credential_helper_keys_active_purpose_idx
  ON server_credential_helper_keys (server_instance_id, key_purpose)
  WHERE status = 'active';

CREATE INDEX server_credential_helper_keys_status_idx
  ON server_credential_helper_keys (server_instance_id, status, key_purpose);

CREATE TABLE server_credential_rotation_operations (
  operation_id UUID PRIMARY KEY,
  server_instance_id UUID NOT NULL
    REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  expected_process_generation BIGINT NOT NULL
    CHECK (expected_process_generation >= 0 AND expected_process_generation < 9223372036854775807),
  target_process_generation BIGINT NOT NULL
    CHECK (target_process_generation = expected_process_generation + 1),
  admission_credential_hash CHAR(64) NOT NULL
    CHECK (admission_credential_hash ~ '^[0-9a-f]{64}$'),
  candidate_ciphertext BYTEA NOT NULL
    CHECK (octet_length(candidate_ciphertext) > 0),
  wrapped_dek BYTEA NOT NULL
    CHECK (octet_length(wrapped_dek) > 0),
  encryption_key_id TEXT NOT NULL
    CHECK (encryption_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  encryption_version SMALLINT NOT NULL CHECK (encryption_version > 0),
  recipient_helper_key_id TEXT NOT NULL
    CHECK (recipient_helper_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  recipient_helper_key_purpose TEXT NOT NULL DEFAULT 'hpke_x25519'
    CHECK (recipient_helper_key_purpose = 'hpke_x25519'),
  helper_signing_key_id TEXT NOT NULL
    CHECK (helper_signing_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  helper_signing_key_purpose TEXT NOT NULL DEFAULT 'receipt_ed25519'
    CHECK (helper_signing_key_purpose = 'receipt_ed25519'),
  phase TEXT NOT NULL DEFAULT 'prepared'
    CHECK (phase IN (
      'prepared', 'process_fenced', 'secrets_staged', 'registry_committed',
      'credential_activated', 'start_requested', 'ready'
    )),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending', 'processing', 'retry_wait', 'dead_letter',
      'recovery_required', 'ready', 'cancelled'
    )),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),

  process_fenced_receipt_id TEXT,
  process_fenced_receipt_digest CHAR(64),
  process_fenced_receipt_sequence BIGINT,
  secrets_staged_receipt_id TEXT,
  secrets_staged_receipt_digest CHAR(64),
  secrets_staged_receipt_sequence BIGINT,
  credential_activated_receipt_id TEXT,
  credential_activated_receipt_digest CHAR(64),
  credential_activated_receipt_sequence BIGINT,
  start_requested_receipt_id TEXT,
  start_requested_receipt_digest CHAR(64),
  start_requested_receipt_sequence BIGINT,

  last_error_code TEXT
    CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ready_at TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ,
  recovery_required_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,

  CONSTRAINT server_credential_rotation_helper_hpke_key_fk
    FOREIGN KEY (server_instance_id, recipient_helper_key_id, recipient_helper_key_purpose)
    REFERENCES server_credential_helper_keys(server_instance_id, key_id, key_purpose)
    ON DELETE RESTRICT,
  CONSTRAINT server_credential_rotation_helper_signing_key_fk
    FOREIGN KEY (server_instance_id, helper_signing_key_id, helper_signing_key_purpose)
    REFERENCES server_credential_helper_keys(server_instance_id, key_id, key_purpose)
    ON DELETE RESTRICT,
  CONSTRAINT server_credential_rotation_generation_uq
    UNIQUE (server_instance_id, target_process_generation),

  CONSTRAINT server_credential_rotation_receipt_id_length_ck
    CHECK (
      (process_fenced_receipt_id IS NULL OR length(process_fenced_receipt_id) BETWEEN 1 AND 256)
      AND (secrets_staged_receipt_id IS NULL OR length(secrets_staged_receipt_id) BETWEEN 1 AND 256)
      AND (credential_activated_receipt_id IS NULL OR length(credential_activated_receipt_id) BETWEEN 1 AND 256)
      AND (start_requested_receipt_id IS NULL OR length(start_requested_receipt_id) BETWEEN 1 AND 256)
    ),
  CONSTRAINT server_credential_rotation_receipt_digest_ck
    CHECK (
      (process_fenced_receipt_digest IS NULL OR process_fenced_receipt_digest ~ '^[0-9a-f]{64}$')
      AND (secrets_staged_receipt_digest IS NULL OR secrets_staged_receipt_digest ~ '^[0-9a-f]{64}$')
      AND (credential_activated_receipt_digest IS NULL OR credential_activated_receipt_digest ~ '^[0-9a-f]{64}$')
      AND (start_requested_receipt_digest IS NULL OR start_requested_receipt_digest ~ '^[0-9a-f]{64}$')
    ),
  CONSTRAINT server_credential_rotation_receipt_sequence_ck
    CHECK (
      (process_fenced_receipt_sequence IS NULL OR process_fenced_receipt_sequence >= 0)
      AND (secrets_staged_receipt_sequence IS NULL OR secrets_staged_receipt_sequence >= 0)
      AND (credential_activated_receipt_sequence IS NULL OR credential_activated_receipt_sequence >= 0)
      AND (start_requested_receipt_sequence IS NULL OR start_requested_receipt_sequence >= 0)
      AND (
        secrets_staged_receipt_sequence IS NULL
        OR process_fenced_receipt_sequence IS NOT NULL
           AND secrets_staged_receipt_sequence > process_fenced_receipt_sequence
      )
      AND (
        credential_activated_receipt_sequence IS NULL
        OR secrets_staged_receipt_sequence IS NOT NULL
           AND credential_activated_receipt_sequence > secrets_staged_receipt_sequence
      )
      AND (
        start_requested_receipt_sequence IS NULL
        OR credential_activated_receipt_sequence IS NOT NULL
           AND start_requested_receipt_sequence > credential_activated_receipt_sequence
      )
    ),
  CONSTRAINT server_credential_rotation_receipt_triplets_ck
    CHECK (
      (process_fenced_receipt_id IS NULL) = (process_fenced_receipt_digest IS NULL)
      AND (process_fenced_receipt_id IS NULL) = (process_fenced_receipt_sequence IS NULL)
      AND (secrets_staged_receipt_id IS NULL) = (secrets_staged_receipt_digest IS NULL)
      AND (secrets_staged_receipt_id IS NULL) = (secrets_staged_receipt_sequence IS NULL)
      AND (credential_activated_receipt_id IS NULL) = (credential_activated_receipt_digest IS NULL)
      AND (credential_activated_receipt_id IS NULL) = (credential_activated_receipt_sequence IS NULL)
      AND (start_requested_receipt_id IS NULL) = (start_requested_receipt_digest IS NULL)
      AND (start_requested_receipt_id IS NULL) = (start_requested_receipt_sequence IS NULL)
    ),
  CONSTRAINT server_credential_rotation_lease_ck
    CHECK (
      (status = 'processing' AND worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
      OR
      (status <> 'processing' AND worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    ),
  CONSTRAINT server_credential_rotation_phase_receipts_ck
    CHECK (
      (phase = 'prepared'
        AND process_fenced_receipt_id IS NULL
        AND secrets_staged_receipt_id IS NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'process_fenced'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'secrets_staged'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'registry_committed'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'credential_activated'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NOT NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'start_requested'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NOT NULL
        AND start_requested_receipt_id IS NOT NULL)
      OR
      (phase = 'ready'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NOT NULL
        AND start_requested_receipt_id IS NOT NULL)
    ),
  CONSTRAINT server_credential_rotation_terminal_state_ck
    CHECK (
      (status = 'ready' AND phase = 'ready' AND ready_at IS NOT NULL
        AND dead_lettered_at IS NULL AND recovery_required_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'dead_letter' AND phase <> 'ready' AND dead_lettered_at IS NOT NULL
        AND ready_at IS NULL AND recovery_required_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'recovery_required' AND phase <> 'ready' AND recovery_required_at IS NOT NULL
        AND ready_at IS NULL AND dead_lettered_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'cancelled' AND phase = 'prepared' AND cancelled_at IS NOT NULL
        AND ready_at IS NULL AND dead_lettered_at IS NULL AND recovery_required_at IS NULL)
      OR
      (status IN ('pending', 'processing', 'retry_wait') AND phase <> 'ready' AND ready_at IS NULL
        AND dead_lettered_at IS NULL AND recovery_required_at IS NULL AND cancelled_at IS NULL)
    )
);

CREATE UNIQUE INDEX server_credential_rotation_one_unresolved_per_server_idx
  ON server_credential_rotation_operations (server_instance_id)
  WHERE status IN ('pending', 'processing', 'retry_wait', 'dead_letter', 'recovery_required');

CREATE INDEX server_credential_rotation_claim_idx
  ON server_credential_rotation_operations (available_at, created_at)
  WHERE status IN ('pending', 'retry_wait');

CREATE INDEX server_credential_rotation_expired_lease_idx
  ON server_credential_rotation_operations (locked_until, created_at)
  WHERE status = 'processing';

CREATE INDEX server_credential_rotation_history_idx
  ON server_credential_rotation_operations (server_instance_id, created_at DESC);

-- Immutable candidate and identity fields; phases may advance by one step only.
-- This trigger does not perform registry changes or external side effects.
CREATE FUNCTION enforce_server_credential_rotation_operation_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_phase_rank INTEGER;
  new_phase_rank INTEGER;
BEGIN
  IF OLD.status IN ('ready', 'cancelled') THEN
    RAISE EXCEPTION 'completed or cancelled server credential rotation cannot be reopened'
      USING ERRCODE = '23514';
  END IF;

  IF ROW(
    NEW.operation_id,
    NEW.server_instance_id,
    NEW.expected_process_generation,
    NEW.target_process_generation,
    NEW.admission_credential_hash,
    NEW.candidate_ciphertext,
    NEW.wrapped_dek,
    NEW.encryption_key_id,
    NEW.encryption_version,
    NEW.recipient_helper_key_id,
    NEW.recipient_helper_key_purpose,
    NEW.helper_signing_key_id,
    NEW.helper_signing_key_purpose,
    NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.operation_id,
    OLD.server_instance_id,
    OLD.expected_process_generation,
    OLD.target_process_generation,
    OLD.admission_credential_hash,
    OLD.candidate_ciphertext,
    OLD.wrapped_dek,
    OLD.encryption_key_id,
    OLD.encryption_version,
    OLD.recipient_helper_key_id,
    OLD.recipient_helper_key_purpose,
    OLD.helper_signing_key_id,
    OLD.helper_signing_key_purpose,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'server credential rotation immutable fields cannot be changed'
      USING ERRCODE = '23514';
  END IF;

  old_phase_rank := CASE OLD.phase
    WHEN 'prepared' THEN 0
    WHEN 'process_fenced' THEN 1
    WHEN 'secrets_staged' THEN 2
    WHEN 'registry_committed' THEN 3
    WHEN 'credential_activated' THEN 4
    WHEN 'start_requested' THEN 5
    WHEN 'ready' THEN 6
  END;
  new_phase_rank := CASE NEW.phase
    WHEN 'prepared' THEN 0
    WHEN 'process_fenced' THEN 1
    WHEN 'secrets_staged' THEN 2
    WHEN 'registry_committed' THEN 3
    WHEN 'credential_activated' THEN 4
    WHEN 'start_requested' THEN 5
    WHEN 'ready' THEN 6
  END;

  IF new_phase_rank < old_phase_rank OR new_phase_rank > old_phase_rank + 1 THEN
    RAISE EXCEPTION 'server credential rotation phase must advance monotonically by one step'
      USING ERRCODE = '23514';
  END IF;

  IF (
    (OLD.process_fenced_receipt_id IS NOT NULL AND ROW(NEW.process_fenced_receipt_id, NEW.process_fenced_receipt_digest, NEW.process_fenced_receipt_sequence) IS DISTINCT FROM ROW(OLD.process_fenced_receipt_id, OLD.process_fenced_receipt_digest, OLD.process_fenced_receipt_sequence))
    OR (OLD.secrets_staged_receipt_id IS NOT NULL AND ROW(NEW.secrets_staged_receipt_id, NEW.secrets_staged_receipt_digest, NEW.secrets_staged_receipt_sequence) IS DISTINCT FROM ROW(OLD.secrets_staged_receipt_id, OLD.secrets_staged_receipt_digest, OLD.secrets_staged_receipt_sequence))
    OR (OLD.credential_activated_receipt_id IS NOT NULL AND ROW(NEW.credential_activated_receipt_id, NEW.credential_activated_receipt_digest, NEW.credential_activated_receipt_sequence) IS DISTINCT FROM ROW(OLD.credential_activated_receipt_id, OLD.credential_activated_receipt_digest, OLD.credential_activated_receipt_sequence))
    OR (OLD.start_requested_receipt_id IS NOT NULL AND ROW(NEW.start_requested_receipt_id, NEW.start_requested_receipt_digest, NEW.start_requested_receipt_sequence) IS DISTINCT FROM ROW(OLD.start_requested_receipt_id, OLD.start_requested_receipt_digest, OLD.start_requested_receipt_sequence))
  ) THEN
    RAISE EXCEPTION 'server credential rotation receipts are immutable once recorded'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.lease_epoch < OLD.lease_epoch THEN
    RAISE EXCEPTION 'server credential rotation lease epoch cannot decrease'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_operation_update_guard
  BEFORE UPDATE ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_operation_update();
),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT server_credential_helper_enrollment_token_expiry_ck
    CHECK (expires_at > created_at),
  CONSTRAINT server_credential_helper_enrollment_token_terminal_ck
    CHECK (NOT (consumed_at IS NOT NULL AND revoked_at IS NOT NULL))
);

CREATE UNIQUE INDEX server_credential_helper_enrollment_one_open_token_idx
  ON server_credential_helper_enrollment_tokens (server_instance_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE INDEX server_credential_helper_enrollment_expiry_idx
  ON server_credential_helper_enrollment_tokens (expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE server_credential_helper_keys (
  server_instance_id UUID NOT NULL
    REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  key_id TEXT NOT NULL
    CHECK (key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  key_purpose TEXT NOT NULL
    CHECK (key_purpose IN ('hpke_x25519', 'receipt_ed25519')),
  algorithm TEXT NOT NULL,
  public_key BYTEA NOT NULL,
  public_key_sha256 CHAR(64) NOT NULL
    CHECK (public_key_sha256 ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'retired', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  activated_at TIMESTAMPTZ,
  retired_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  PRIMARY KEY (server_instance_id, key_id, key_purpose),
  CONSTRAINT server_credential_helper_key_algorithm_ck
    CHECK (
      (key_purpose = 'hpke_x25519' AND algorithm = 'X25519' AND octet_length(public_key) = 32)
      OR
      (key_purpose = 'receipt_ed25519' AND algorithm = 'Ed25519' AND octet_length(public_key) = 32)
    ),
  CONSTRAINT server_credential_helper_key_lifecycle_ck
    CHECK (
      (status = 'pending' AND activated_at IS NULL AND retired_at IS NULL AND revoked_at IS NULL)
      OR
      (status = 'active' AND activated_at IS NOT NULL AND retired_at IS NULL AND revoked_at IS NULL)
      OR
      (status = 'retired' AND activated_at IS NOT NULL AND retired_at IS NOT NULL AND revoked_at IS NULL)
      OR
      (status = 'revoked' AND revoked_at IS NOT NULL)
    )
);

CREATE UNIQUE INDEX server_credential_helper_keys_active_purpose_idx
  ON server_credential_helper_keys (server_instance_id, key_purpose)
  WHERE status = 'active';

CREATE INDEX server_credential_helper_keys_status_idx
  ON server_credential_helper_keys (server_instance_id, status, key_purpose);

CREATE TABLE server_credential_rotation_operations (
  operation_id UUID PRIMARY KEY,
  server_instance_id UUID NOT NULL
    REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  expected_process_generation BIGINT NOT NULL
    CHECK (expected_process_generation >= 0 AND expected_process_generation < 9223372036854775807),
  target_process_generation BIGINT NOT NULL
    CHECK (target_process_generation = expected_process_generation + 1),
  admission_credential_hash CHAR(64) NOT NULL
    CHECK (admission_credential_hash ~ '^[0-9a-f]{64}$'),
  candidate_ciphertext BYTEA NOT NULL
    CHECK (octet_length(candidate_ciphertext) > 0),
  wrapped_dek BYTEA NOT NULL
    CHECK (octet_length(wrapped_dek) > 0),
  encryption_key_id TEXT NOT NULL
    CHECK (encryption_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  encryption_version SMALLINT NOT NULL CHECK (encryption_version > 0),
  recipient_helper_key_id TEXT NOT NULL
    CHECK (recipient_helper_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  recipient_helper_key_purpose TEXT NOT NULL DEFAULT 'hpke_x25519'
    CHECK (recipient_helper_key_purpose = 'hpke_x25519'),
  helper_signing_key_id TEXT NOT NULL
    CHECK (helper_signing_key_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  helper_signing_key_purpose TEXT NOT NULL DEFAULT 'receipt_ed25519'
    CHECK (helper_signing_key_purpose = 'receipt_ed25519'),
  phase TEXT NOT NULL DEFAULT 'prepared'
    CHECK (phase IN (
      'prepared', 'process_fenced', 'secrets_staged', 'registry_committed',
      'credential_activated', 'start_requested', 'ready'
    )),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending', 'processing', 'retry_wait', 'dead_letter',
      'recovery_required', 'ready', 'cancelled'
    )),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  lease_epoch BIGINT NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),

  process_fenced_receipt_id TEXT,
  process_fenced_receipt_digest CHAR(64),
  process_fenced_receipt_sequence BIGINT,
  secrets_staged_receipt_id TEXT,
  secrets_staged_receipt_digest CHAR(64),
  secrets_staged_receipt_sequence BIGINT,
  credential_activated_receipt_id TEXT,
  credential_activated_receipt_digest CHAR(64),
  credential_activated_receipt_sequence BIGINT,
  start_requested_receipt_id TEXT,
  start_requested_receipt_digest CHAR(64),
  start_requested_receipt_sequence BIGINT,

  last_error_code TEXT
    CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9][a-z0-9_.-]{0,127}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  ready_at TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ,
  recovery_required_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,

  CONSTRAINT server_credential_rotation_helper_hpke_key_fk
    FOREIGN KEY (server_instance_id, recipient_helper_key_id, recipient_helper_key_purpose)
    REFERENCES server_credential_helper_keys(server_instance_id, key_id, key_purpose)
    ON DELETE RESTRICT,
  CONSTRAINT server_credential_rotation_helper_signing_key_fk
    FOREIGN KEY (server_instance_id, helper_signing_key_id, helper_signing_key_purpose)
    REFERENCES server_credential_helper_keys(server_instance_id, key_id, key_purpose)
    ON DELETE RESTRICT,
  CONSTRAINT server_credential_rotation_generation_uq
    UNIQUE (server_instance_id, target_process_generation),

  CONSTRAINT server_credential_rotation_receipt_id_length_ck
    CHECK (
      (process_fenced_receipt_id IS NULL OR length(process_fenced_receipt_id) BETWEEN 1 AND 256)
      AND (secrets_staged_receipt_id IS NULL OR length(secrets_staged_receipt_id) BETWEEN 1 AND 256)
      AND (credential_activated_receipt_id IS NULL OR length(credential_activated_receipt_id) BETWEEN 1 AND 256)
      AND (start_requested_receipt_id IS NULL OR length(start_requested_receipt_id) BETWEEN 1 AND 256)
    ),
  CONSTRAINT server_credential_rotation_receipt_digest_ck
    CHECK (
      (process_fenced_receipt_digest IS NULL OR process_fenced_receipt_digest ~ '^[0-9a-f]{64}$')
      AND (secrets_staged_receipt_digest IS NULL OR secrets_staged_receipt_digest ~ '^[0-9a-f]{64}$')
      AND (credential_activated_receipt_digest IS NULL OR credential_activated_receipt_digest ~ '^[0-9a-f]{64}$')
      AND (start_requested_receipt_digest IS NULL OR start_requested_receipt_digest ~ '^[0-9a-f]{64}$')
    ),
  CONSTRAINT server_credential_rotation_receipt_sequence_ck
    CHECK (
      (process_fenced_receipt_sequence IS NULL OR process_fenced_receipt_sequence >= 0)
      AND (secrets_staged_receipt_sequence IS NULL OR secrets_staged_receipt_sequence >= 0)
      AND (credential_activated_receipt_sequence IS NULL OR credential_activated_receipt_sequence >= 0)
      AND (start_requested_receipt_sequence IS NULL OR start_requested_receipt_sequence >= 0)
      AND (
        secrets_staged_receipt_sequence IS NULL
        OR process_fenced_receipt_sequence IS NOT NULL
           AND secrets_staged_receipt_sequence > process_fenced_receipt_sequence
      )
      AND (
        credential_activated_receipt_sequence IS NULL
        OR secrets_staged_receipt_sequence IS NOT NULL
           AND credential_activated_receipt_sequence > secrets_staged_receipt_sequence
      )
      AND (
        start_requested_receipt_sequence IS NULL
        OR credential_activated_receipt_sequence IS NOT NULL
           AND start_requested_receipt_sequence > credential_activated_receipt_sequence
      )
    ),
  CONSTRAINT server_credential_rotation_receipt_triplets_ck
    CHECK (
      (process_fenced_receipt_id IS NULL) = (process_fenced_receipt_digest IS NULL)
      AND (process_fenced_receipt_id IS NULL) = (process_fenced_receipt_sequence IS NULL)
      AND (secrets_staged_receipt_id IS NULL) = (secrets_staged_receipt_digest IS NULL)
      AND (secrets_staged_receipt_id IS NULL) = (secrets_staged_receipt_sequence IS NULL)
      AND (credential_activated_receipt_id IS NULL) = (credential_activated_receipt_digest IS NULL)
      AND (credential_activated_receipt_id IS NULL) = (credential_activated_receipt_sequence IS NULL)
      AND (start_requested_receipt_id IS NULL) = (start_requested_receipt_digest IS NULL)
      AND (start_requested_receipt_id IS NULL) = (start_requested_receipt_sequence IS NULL)
    ),
  CONSTRAINT server_credential_rotation_lease_ck
    CHECK (
      (status = 'processing' AND worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
      OR
      (status <> 'processing' AND worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    ),
  CONSTRAINT server_credential_rotation_phase_receipts_ck
    CHECK (
      (phase = 'prepared'
        AND process_fenced_receipt_id IS NULL
        AND secrets_staged_receipt_id IS NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'process_fenced'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'secrets_staged'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'registry_committed'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'credential_activated'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NOT NULL
        AND start_requested_receipt_id IS NULL)
      OR
      (phase = 'start_requested'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NOT NULL
        AND start_requested_receipt_id IS NOT NULL)
      OR
      (phase = 'ready'
        AND process_fenced_receipt_id IS NOT NULL
        AND secrets_staged_receipt_id IS NOT NULL
        AND credential_activated_receipt_id IS NOT NULL
        AND start_requested_receipt_id IS NOT NULL)
    ),
  CONSTRAINT server_credential_rotation_terminal_state_ck
    CHECK (
      (status = 'ready' AND phase = 'ready' AND ready_at IS NOT NULL
        AND dead_lettered_at IS NULL AND recovery_required_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'dead_letter' AND phase <> 'ready' AND dead_lettered_at IS NOT NULL
        AND ready_at IS NULL AND recovery_required_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'recovery_required' AND phase <> 'ready' AND recovery_required_at IS NOT NULL
        AND ready_at IS NULL AND dead_lettered_at IS NULL AND cancelled_at IS NULL)
      OR
      (status = 'cancelled' AND phase = 'prepared' AND cancelled_at IS NOT NULL
        AND ready_at IS NULL AND dead_lettered_at IS NULL AND recovery_required_at IS NULL)
      OR
      (status IN ('pending', 'processing', 'retry_wait') AND ready_at IS NULL
        AND dead_lettered_at IS NULL AND recovery_required_at IS NULL AND cancelled_at IS NULL)
    )
);

CREATE UNIQUE INDEX server_credential_rotation_one_unresolved_per_server_idx
  ON server_credential_rotation_operations (server_instance_id)
  WHERE status IN ('pending', 'processing', 'retry_wait', 'dead_letter', 'recovery_required');

CREATE INDEX server_credential_rotation_claim_idx
  ON server_credential_rotation_operations (available_at, created_at)
  WHERE status IN ('pending', 'retry_wait');

CREATE INDEX server_credential_rotation_expired_lease_idx
  ON server_credential_rotation_operations (locked_until, created_at)
  WHERE status = 'processing';

CREATE INDEX server_credential_rotation_history_idx
  ON server_credential_rotation_operations (server_instance_id, created_at DESC);

-- Immutable candidate and identity fields; phases may advance by one step only.
-- This trigger does not perform registry changes or external side effects.
CREATE FUNCTION enforce_server_credential_rotation_operation_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_phase_rank INTEGER;
  new_phase_rank INTEGER;
BEGIN
  IF OLD.status IN ('ready', 'cancelled') THEN
    RAISE EXCEPTION 'completed or cancelled server credential rotation cannot be reopened'
      USING ERRCODE = '23514';
  END IF;

  IF ROW(
    NEW.operation_id,
    NEW.server_instance_id,
    NEW.expected_process_generation,
    NEW.target_process_generation,
    NEW.admission_credential_hash,
    NEW.candidate_ciphertext,
    NEW.wrapped_dek,
    NEW.encryption_key_id,
    NEW.encryption_version,
    NEW.recipient_helper_key_id,
    NEW.recipient_helper_key_purpose,
    NEW.helper_signing_key_id,
    NEW.helper_signing_key_purpose,
    NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.operation_id,
    OLD.server_instance_id,
    OLD.expected_process_generation,
    OLD.target_process_generation,
    OLD.admission_credential_hash,
    OLD.candidate_ciphertext,
    OLD.wrapped_dek,
    OLD.encryption_key_id,
    OLD.encryption_version,
    OLD.recipient_helper_key_id,
    OLD.recipient_helper_key_purpose,
    OLD.helper_signing_key_id,
    OLD.helper_signing_key_purpose,
    OLD.created_at
  ) THEN
    RAISE EXCEPTION 'server credential rotation immutable fields cannot be changed'
      USING ERRCODE = '23514';
  END IF;

  old_phase_rank := CASE OLD.phase
    WHEN 'prepared' THEN 0
    WHEN 'process_fenced' THEN 1
    WHEN 'secrets_staged' THEN 2
    WHEN 'registry_committed' THEN 3
    WHEN 'credential_activated' THEN 4
    WHEN 'start_requested' THEN 5
    WHEN 'ready' THEN 6
  END;
  new_phase_rank := CASE NEW.phase
    WHEN 'prepared' THEN 0
    WHEN 'process_fenced' THEN 1
    WHEN 'secrets_staged' THEN 2
    WHEN 'registry_committed' THEN 3
    WHEN 'credential_activated' THEN 4
    WHEN 'start_requested' THEN 5
    WHEN 'ready' THEN 6
  END;

  IF new_phase_rank < old_phase_rank OR new_phase_rank > old_phase_rank + 1 THEN
    RAISE EXCEPTION 'server credential rotation phase must advance monotonically by one step'
      USING ERRCODE = '23514';
  END IF;

  IF (
    (OLD.process_fenced_receipt_id IS NOT NULL AND ROW(NEW.process_fenced_receipt_id, NEW.process_fenced_receipt_digest, NEW.process_fenced_receipt_sequence) IS DISTINCT FROM ROW(OLD.process_fenced_receipt_id, OLD.process_fenced_receipt_digest, OLD.process_fenced_receipt_sequence))
    OR (OLD.secrets_staged_receipt_id IS NOT NULL AND ROW(NEW.secrets_staged_receipt_id, NEW.secrets_staged_receipt_digest, NEW.secrets_staged_receipt_sequence) IS DISTINCT FROM ROW(OLD.secrets_staged_receipt_id, OLD.secrets_staged_receipt_digest, OLD.secrets_staged_receipt_sequence))
    OR (OLD.credential_activated_receipt_id IS NOT NULL AND ROW(NEW.credential_activated_receipt_id, NEW.credential_activated_receipt_digest, NEW.credential_activated_receipt_sequence) IS DISTINCT FROM ROW(OLD.credential_activated_receipt_id, OLD.credential_activated_receipt_digest, OLD.credential_activated_receipt_sequence))
    OR (OLD.start_requested_receipt_id IS NOT NULL AND ROW(NEW.start_requested_receipt_id, NEW.start_requested_receipt_digest, NEW.start_requested_receipt_sequence) IS DISTINCT FROM ROW(OLD.start_requested_receipt_id, OLD.start_requested_receipt_digest, OLD.start_requested_receipt_sequence))
  ) THEN
    RAISE EXCEPTION 'server credential rotation receipts are immutable once recorded'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.lease_epoch < OLD.lease_epoch THEN
    RAISE EXCEPTION 'server credential rotation lease epoch cannot decrease'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER server_credential_rotation_operation_update_guard
  BEFORE UPDATE ON server_credential_rotation_operations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_server_credential_rotation_operation_update();
