import type { Pool } from "pg";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CredentialRotationOperationPhase =
  | "prepared" | "process_fenced" | "secrets_staged" | "registry_committed"
  | "credential_activated" | "start_requested";

export interface ClaimedCredentialRotationOperation {
  operationId: string;
  serverInstanceId: string;
  expectedProcessGeneration: bigint;
  targetProcessGeneration: bigint;
  phase: CredentialRotationOperationPhase;
  attempt: number;
  leaseToken: string;
  leaseEpoch: bigint;
  admissionCredentialHash: string;
  candidateCiphertext: Buffer;
  wrappedDek: Buffer;
  encryptionKeyId: string;
  encryptionVersion: number;
  recipientHelperKeyId: string;
  recipientHpkePublicKey: Buffer;
  recipientHpkeKeyStatus: "active" | "retired" | "revoked" | "pending";
  helperSigningKeyId: string;
  helperReceiptPublicKey: Buffer;
  helperReceiptKeyStatus: "active" | "retired" | "revoked" | "pending";
}

function validateClaimInput(input: {
  workerId: string; limit: number; leaseSeconds: number; maxAttempts: number;
}): void {
  if (!UUID.test(input.workerId) ||
      !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 25 ||
      !Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 15 || input.leaseSeconds > 900 ||
      !Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > 100) {
    throw new TypeError("Credential rotation operation claim bounds are invalid.");
  }
}

/**
 * Claims already-created rotation operations for the phase worker.
 * It deliberately performs no network/helper action and does not advance phases.
 * Key material returned here is public-only; candidate and wrapped DEK remain encrypted.
 */
export class PostgresServerCredentialRotationOperationWorkerStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async claim(input: {
    workerId: string; limit?: number; leaseSeconds?: number; maxAttempts?: number;
  }): Promise<ClaimedCredentialRotationOperation[]> {
    const normalized = {
      workerId: input.workerId,
      limit: input.limit ?? 5,
      leaseSeconds: input.leaseSeconds ?? 120,
      maxAttempts: input.maxAttempts ?? 12,
    };
    validateClaimInput(normalized);

    const result = await this.pool.query<{
      operation_id: string;
      server_instance_id: string;
      expected_process_generation: string;
      target_process_generation: string;
      phase: CredentialRotationOperationPhase;
      attempts: number;
      locked_by: string;
      lease_epoch: string;
      admission_credential_hash: string;
      candidate_ciphertext: Buffer;
      wrapped_dek: Buffer;
      encryption_key_id: string;
      encryption_version: number;
      recipient_helper_key_id: string;
      recipient_public_key: Buffer;
      recipient_key_status: "active" | "retired" | "revoked" | "pending";
      helper_signing_key_id: string;
      receipt_public_key: Buffer;
      receipt_key_status: "active" | "retired" | "revoked" | "pending";
    }>(
      "WITH candidates AS (" +
      " SELECT operation_id FROM server_credential_rotation_operations" +
      " WHERE ((status IN ('pending', 'retry_wait') AND available_at <= clock_timestamp())" +
      " OR (status = 'processing' AND locked_until <= clock_timestamp()))" +
      " AND attempts < $4" +
      " ORDER BY CASE WHEN status = 'processing' THEN locked_until ELSE available_at END, created_at" +
      " LIMIT $1 FOR UPDATE SKIP LOCKED" +
      "), claimed AS (" +
      " UPDATE server_credential_rotation_operations AS operation SET" +
      " status = 'processing', attempts = operation.attempts + 1," +
      " worker_id = $2::uuid, locked_by = gen_random_uuid()," +
      " locked_until = clock_timestamp() + ($3 * INTERVAL '1 second')," +
      " lease_epoch = operation.lease_epoch + 1, updated_at = clock_timestamp()" +
      " FROM candidates WHERE operation.operation_id = candidates.operation_id" +
      " RETURNING operation.*" +
      ") SELECT claimed.operation_id, claimed.server_instance_id," +
      " claimed.expected_process_generation, claimed.target_process_generation," +
      " claimed.phase, claimed.attempts, claimed.locked_by, claimed.lease_epoch," +
      " claimed.admission_credential_hash, claimed.candidate_ciphertext, claimed.wrapped_dek," +
      " claimed.encryption_key_id, claimed.encryption_version, claimed.recipient_helper_key_id," +
      " hpke.public_key AS recipient_public_key, hpke.status AS recipient_key_status," +
      " claimed.helper_signing_key_id, receipt.public_key AS receipt_public_key," +
      " receipt.status AS receipt_key_status" +
      " FROM claimed" +
      " JOIN server_credential_helper_keys AS hpke ON hpke.server_instance_id = claimed.server_instance_id" +
      " AND hpke.key_id = claimed.recipient_helper_key_id AND hpke.key_purpose = 'hpke_x25519'" +
      " JOIN server_credential_helper_keys AS receipt ON receipt.server_instance_id = claimed.server_instance_id" +
      " AND receipt.key_id = claimed.helper_signing_key_id AND receipt.key_purpose = 'receipt_ed25519'",
      [normalized.limit, normalized.workerId, normalized.leaseSeconds, normalized.maxAttempts],
    );

    return result.rows.map(row => {
      if (row.recipient_public_key.byteLength !== 32 || row.receipt_public_key.byteLength !== 32 ||
          !/^[0-9a-f]{64}$/.test(row.admission_credential_hash) ||
          row.candidate_ciphertext.byteLength < 29 || row.wrapped_dek.byteLength !== 60 ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(row.encryption_key_id) ||
          row.encryption_version !== 1) {
        throw new Error("Claimed credential rotation operation contains invalid protected material.");
      }
      return {
        operationId: row.operation_id,
        serverInstanceId: row.server_instance_id,
        expectedProcessGeneration: BigInt(row.expected_process_generation),
        targetProcessGeneration: BigInt(row.target_process_generation),
        phase: row.phase,
        attempt: row.attempts,
        leaseToken: row.locked_by,
        leaseEpoch: BigInt(row.lease_epoch),
        admissionCredentialHash: row.admission_credential_hash,
        candidateCiphertext: Buffer.from(row.candidate_ciphertext),
        wrappedDek: Buffer.from(row.wrapped_dek),
        encryptionKeyId: row.encryption_key_id,
        encryptionVersion: row.encryption_version,
        recipientHelperKeyId: row.recipient_helper_key_id,
        recipientHpkePublicKey: Buffer.from(row.recipient_public_key),
        recipientHpkeKeyStatus: row.recipient_key_status,
        helperSigningKeyId: row.helper_signing_key_id,
        helperReceiptPublicKey: Buffer.from(row.receipt_public_key),
        helperReceiptKeyStatus: row.receipt_key_status,
      };
    });
  }
}
