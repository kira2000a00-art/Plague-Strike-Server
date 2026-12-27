import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { parseCredentialRotationDeliveryEnvelope, verifyCredentialRotationDeliveryEnvelope } from "./server-credential-rotation-delivery-envelope.js";
import { verifyCredentialRotationHelperReceipt, type CredentialRotationReceiptAction } from "./server-credential-rotation-helper-receipt.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CredentialRotationOperationPhase =
  | "prepared" | "process_fenced" | "secrets_staged" | "registry_committed"
  | "credential_activated" | "start_requested" | "ready";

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


export interface PersistCredentialRotationEnvelopeInput {
  operationId: string;
  workerId: string;
  leaseToken: string;
  leaseEpoch: bigint;
  envelope: Uint8Array;
  backendSigningPublicKeyPem: string;
  expectedBackendSigningKeyId: string;
  nowUnixSeconds?: number;
}

export interface LoadCredentialRotationEnvelopeInput {
  operationId: string;
  workerId: string;
  leaseToken: string;
  leaseEpoch: bigint;
}
export interface SettleCredentialRotationOperationFailureInput {
  operationId: string;
  workerId: string;
  leaseToken: string;
  leaseEpoch: bigint;
  errorCode: string;
  retryable: boolean;
  retryDelaySeconds: number;
  maxAttempts: number;
}
export type CredentialRotationOperationFailureOutcome =
  | "retry_scheduled" | "dead_letter" | "recovery_required" | "lease_lost";

export interface PersistCredentialRotationReceiptInput {
  operationId: string; workerId: string; leaseToken: string; leaseEpoch: bigint;
  action: CredentialRotationReceiptAction; receipt: Uint8Array; nowUnixSeconds?: number;
}
export interface CommitCredentialRotationRegistryInput {
  operationId: string;
  workerId: string;
  leaseToken: string;
  leaseEpoch: bigint;
}
export interface CommittedCredentialRotationRegistry {
  operationId: string;
  serverInstanceId: string;
  processGeneration: bigint;
  alreadyCommitted: boolean;
}

export interface FinalizedCredentialRotationReadiness {
  operationId: string;
  serverInstanceId: string;
  processGeneration: bigint;
  alreadyFinalized: boolean;
}

export interface PersistedCredentialRotationHelperReceipt {
  operationId: string; action: CredentialRotationReceiptAction; receiptId: string;
  receiptDigest: string; sequence: bigint; phase: CredentialRotationOperationPhase; alreadyPersisted: boolean;
}
const RECEIPT_ACTION_STORAGE = {
  process_fenced: { expectedPhase: 'prepared', nextPhase: 'process_fenced', idColumn: 'process_fenced_receipt_id', digestColumn: 'process_fenced_receipt_digest', sequenceColumn: 'process_fenced_receipt_sequence', previousSequenceColumn: null },
  secrets_staged: { expectedPhase: 'process_fenced', nextPhase: 'secrets_staged', idColumn: 'secrets_staged_receipt_id', digestColumn: 'secrets_staged_receipt_digest', sequenceColumn: 'secrets_staged_receipt_sequence', previousSequenceColumn: 'process_fenced_receipt_sequence' },
  credential_activated: { expectedPhase: 'registry_committed', nextPhase: 'credential_activated', idColumn: 'credential_activated_receipt_id', digestColumn: 'credential_activated_receipt_digest', sequenceColumn: 'credential_activated_receipt_sequence', previousSequenceColumn: 'secrets_staged_receipt_sequence' },
  start_requested: { expectedPhase: 'credential_activated', nextPhase: 'start_requested', idColumn: 'start_requested_receipt_id', digestColumn: 'start_requested_receipt_digest', sequenceColumn: 'start_requested_receipt_sequence', previousSequenceColumn: 'credential_activated_receipt_sequence' },
} as const;
export interface PersistedCredentialRotationEnvelope {
  operationId: string;
  envelope: Buffer;
  envelopeSha256: string;
  issuedAtUnixSeconds: bigint;
  expiresAtUnixSeconds: bigint;
  backendSigningKeyId: string;
  alreadyPersisted: boolean;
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
  /**
   * Persists the exact verified PSZH bytes before any helper network side effect.
   * The first write is fenced by the complete current lease identity. A retry with
   * byte-identical content is idempotent; different content is always a conflict.
   */
  async persistEnvelope(input: PersistCredentialRotationEnvelopeInput): Promise<PersistedCredentialRotationEnvelope> {
    if (!UUID.test(input.operationId) || !UUID.test(input.workerId) || !UUID.test(input.leaseToken) ||
        typeof input.leaseEpoch !== "bigint" || input.leaseEpoch < 1n || input.leaseEpoch > 9223372036854775807n ||
        !(input.envelope instanceof Uint8Array) || input.envelope.byteLength < 1 ||
        input.envelope.byteLength > 65536 ||
        typeof input.backendSigningPublicKeyPem !== "string" ||
        typeof input.expectedBackendSigningKeyId !== "string") {
      throw new TypeError("Credential rotation envelope persistence input is invalid.");
    }

    const envelope = Buffer.from(input.envelope);
    const operation = await this.pool.query<{
      server_instance_id: string; expected_process_generation: string; recipient_helper_key_id: string;
    }>(
      "SELECT server_instance_id, expected_process_generation, recipient_helper_key_id" +
      " FROM server_credential_rotation_operations WHERE operation_id = $1",
      [input.operationId],
    );
    const pinned = operation.rows[0];
    if (!pinned) throw new Error("Credential rotation operation does not exist.");
    const parsed = verifyCredentialRotationDeliveryEnvelope({
      envelope,
      backendSigningPublicKeyPem: input.backendSigningPublicKeyPem,
      expectedBackendSigningKeyId: input.expectedBackendSigningKeyId,
      expectedOperationId: input.operationId,
      expectedServerInstanceId: pinned.server_instance_id,
      expectedRecipientHelperKeyId: pinned.recipient_helper_key_id,
      expectedProcessGeneration: BigInt(pinned.expected_process_generation),
      nowUnixSeconds: input.nowUnixSeconds,
    });
    const digest = createHash("sha256").update(envelope).digest("hex");

    const updated = await this.pool.query<{
      operation_id: string; delivery_envelope: Buffer; delivery_envelope_sha256: string;
      delivery_envelope_issued_at_unix_seconds: string; delivery_envelope_expires_at_unix_seconds: string;
      backend_signing_key_id: string;
    }>(
      "UPDATE server_credential_rotation_operations SET" +
      " delivery_envelope = $6, delivery_envelope_sha256 = $7," +
      " delivery_envelope_issued_at_unix_seconds = $8, delivery_envelope_expires_at_unix_seconds = $9," +
      " backend_signing_key_id = $10, updated_at = clock_timestamp()" +
      " WHERE operation_id = $1 AND server_instance_id = $2 AND status = 'processing'" +
      " AND phase = 'prepared' AND worker_id = $3::uuid AND locked_by = $4::uuid" +
      " AND lease_epoch = $5::bigint AND locked_until > clock_timestamp()" +
      " AND delivery_envelope IS NULL" +
      " AND EXISTS (SELECT 1 FROM server_credential_helper_keys hpke" +
      " WHERE hpke.server_instance_id = server_credential_rotation_operations.server_instance_id" +
      " AND hpke.key_id = server_credential_rotation_operations.recipient_helper_key_id" +
      " AND hpke.key_purpose = 'hpke_x25519' AND hpke.status = 'active')" +
      " AND EXISTS (SELECT 1 FROM server_credential_helper_keys receipt" +
      " WHERE receipt.server_instance_id = server_credential_rotation_operations.server_instance_id" +
      " AND receipt.key_id = server_credential_rotation_operations.helper_signing_key_id" +
      " AND receipt.key_purpose = 'receipt_ed25519' AND receipt.status = 'active')" +
      " RETURNING operation_id, delivery_envelope, delivery_envelope_sha256," +
      " delivery_envelope_issued_at_unix_seconds, delivery_envelope_expires_at_unix_seconds, backend_signing_key_id",
      [input.operationId, parsed.serverInstanceId, input.workerId, input.leaseToken,
        input.leaseEpoch.toString(), envelope, digest, parsed.issuedAtUnixSeconds.toString(),
        parsed.expiresAtUnixSeconds.toString(), parsed.backendSigningKeyId],
    );

    if (updated.rows.length === 1) {
      const row = updated.rows[0];
      return {
        operationId: row.operation_id, envelope: Buffer.from(row.delivery_envelope),
        envelopeSha256: row.delivery_envelope_sha256.trim(),
        issuedAtUnixSeconds: BigInt(row.delivery_envelope_issued_at_unix_seconds),
        expiresAtUnixSeconds: BigInt(row.delivery_envelope_expires_at_unix_seconds),
        backendSigningKeyId: row.backend_signing_key_id, alreadyPersisted: false,
      };
    }

    const existing = await this.pool.query<{
      operation_id: string; server_instance_id: string; phase: CredentialRotationOperationPhase;
      delivery_envelope: Buffer | null; delivery_envelope_sha256: string | null;
      delivery_envelope_issued_at_unix_seconds: string | null;
      delivery_envelope_expires_at_unix_seconds: string | null; backend_signing_key_id: string | null;
    }>(
      "SELECT operation_id, server_instance_id, phase, delivery_envelope, delivery_envelope_sha256," +
      " delivery_envelope_issued_at_unix_seconds, delivery_envelope_expires_at_unix_seconds, backend_signing_key_id" +
      " FROM server_credential_rotation_operations WHERE operation_id = $1 AND server_instance_id = $2" +
      " AND status = 'processing' AND worker_id = $3::uuid AND locked_by = $4::uuid" +
      " AND lease_epoch = $5::bigint AND locked_until > clock_timestamp()",
      [input.operationId, parsed.serverInstanceId, input.workerId, input.leaseToken, input.leaseEpoch.toString()],
    );
    const row = existing.rows[0];
    const persistedDigest = row?.delivery_envelope_sha256?.trim();
    if (!row || row.server_instance_id !== parsed.serverInstanceId ||
        !row.delivery_envelope || !row.delivery_envelope.equals(envelope) ||
        persistedDigest !== digest ||
        row.delivery_envelope_issued_at_unix_seconds === null ||
        row.delivery_envelope_expires_at_unix_seconds === null ||
        row.backend_signing_key_id !== parsed.backendSigningKeyId) {
      throw new Error("Credential rotation envelope lease lost or immutable-envelope conflict.");
    }
    return {
      operationId: row.operation_id, envelope: Buffer.from(row.delivery_envelope),
      envelopeSha256: persistedDigest!,
      issuedAtUnixSeconds: BigInt(row.delivery_envelope_issued_at_unix_seconds),
      expiresAtUnixSeconds: BigInt(row.delivery_envelope_expires_at_unix_seconds),
      backendSigningKeyId: row.backend_signing_key_id!, alreadyPersisted: true,
    };
  }
  /**
   * Verifies and durably records one PSZR v1 receipt. Receipt metadata and the
   * phase transition are committed in the same lease-fenced UPDATE.
   */
  /**
   * Loads the immutable PSZH bytes after a worker restart or lease takeover.
   * Expiry is intentionally not re-evaluated here: an exact helper-journal replay
   * must be able to recover the original receipt after a response was lost.
   */
  async loadEnvelope(input: LoadCredentialRotationEnvelopeInput): Promise<PersistedCredentialRotationEnvelope> {
    if (!UUID.test(input.operationId) || !UUID.test(input.workerId) || !UUID.test(input.leaseToken) ||
        typeof input.leaseEpoch !== "bigint" || input.leaseEpoch < 1n ||
        input.leaseEpoch > 9223372036854775807n) {
      throw new TypeError("Credential rotation envelope load input is invalid.");
    }
    const result = await this.pool.query<{
      operation_id: string; server_instance_id: string; expected_process_generation: string;
      target_process_generation: string; recipient_helper_key_id: string; phase: CredentialRotationOperationPhase;
      delivery_envelope: Buffer | null; delivery_envelope_sha256: string | null;
      delivery_envelope_issued_at_unix_seconds: string | null;
      delivery_envelope_expires_at_unix_seconds: string | null; backend_signing_key_id: string | null;
    }>(
      "SELECT operation_id, server_instance_id, expected_process_generation, target_process_generation," +
      " recipient_helper_key_id, phase, delivery_envelope, delivery_envelope_sha256," +
      " delivery_envelope_issued_at_unix_seconds, delivery_envelope_expires_at_unix_seconds, backend_signing_key_id" +
      " FROM server_credential_rotation_operations WHERE operation_id = $1 AND status = 'processing'" +
      " AND worker_id = $2::uuid AND locked_by = $3::uuid AND lease_epoch = $4::bigint" +
      " AND locked_until > clock_timestamp()",
      [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString()],
    );
    const row = result.rows[0];
    if (!row || !row.delivery_envelope || !row.delivery_envelope_sha256 ||
        row.delivery_envelope_issued_at_unix_seconds === null ||
        row.delivery_envelope_expires_at_unix_seconds === null || !row.backend_signing_key_id) {
      throw new Error("Credential rotation envelope is unavailable under the current worker lease.");
    }
    const envelope = Buffer.from(row.delivery_envelope);
    const digest = createHash("sha256").update(envelope).digest("hex");
    const persistedDigest = row.delivery_envelope_sha256.trim();
    const parsed = parseCredentialRotationDeliveryEnvelope(envelope);
    if (!/^[0-9a-f]{64}$/.test(persistedDigest) || persistedDigest !== digest ||
        parsed.operationId !== row.operation_id || parsed.serverInstanceId !== row.server_instance_id ||
        parsed.expectedProcessGeneration !== BigInt(row.expected_process_generation) ||
        parsed.targetProcessGeneration !== BigInt(row.target_process_generation) ||
        parsed.recipientHelperKeyId !== row.recipient_helper_key_id ||
        parsed.backendSigningKeyId !== row.backend_signing_key_id ||
        parsed.issuedAtUnixSeconds !== BigInt(row.delivery_envelope_issued_at_unix_seconds) ||
        parsed.expiresAtUnixSeconds !== BigInt(row.delivery_envelope_expires_at_unix_seconds)) {
      throw new Error("Persisted credential rotation envelope failed its immutable digest or operation binding check.");
    }
    return {
      operationId: row.operation_id, envelope, envelopeSha256: digest,
      issuedAtUnixSeconds: parsed.issuedAtUnixSeconds,
      expiresAtUnixSeconds: parsed.expiresAtUnixSeconds,
      backendSigningKeyId: parsed.backendSigningKeyId,
      alreadyPersisted: true,
    };
  }

  /**
   * Persists one authenticated Helper generation inspection. The exact response
   * bytes are hashed but never stored; only a healthy exact-generation observation
   * is accepted. Server row is locked before the operation update so heartbeat and
   * inspection persistence share the same lock order.
   */
  async persistInspection(input: {
    operationId: string; workerId: string; leaseToken: string; leaseEpoch: bigint;
    inspectionId: string; response: Uint8Array; targetGeneration: bigint;
    observedGeneration: bigint; processState: "running"; healthy: true;
    observedAt: Date;
  }): Promise<{ operationId: string; inspectionId: string; responseSha256: string; heartbeatSequence: bigint; alreadyPersisted: boolean }> {
    if (!UUID.test(input.operationId) || !UUID.test(input.workerId) || !UUID.test(input.leaseToken) ||
        typeof input.leaseEpoch !== "bigint" || input.leaseEpoch < 1n || input.leaseEpoch > 9223372036854775807n ||
        typeof input.inspectionId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.inspectionId) ||
        !(input.response instanceof Uint8Array) || input.response.byteLength < 1 || input.response.byteLength > 4096 ||
        typeof input.targetGeneration !== "bigint" || input.targetGeneration < 1n ||
        input.observedGeneration !== input.targetGeneration || input.processState !== "running" ||
        input.healthy !== true || !(input.observedAt instanceof Date) ||
        !Number.isFinite(input.observedAt.getTime())) {
      throw new TypeError("Credential rotation Helper inspection persistence input is invalid.");
    }

    const response = Buffer.from(input.response);
    const digest = createHash("sha256").update(response).digest("hex");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const operation = await client.query<{ server_instance_id: string }>(
        "SELECT server_instance_id FROM server_credential_rotation_operations " +
        "WHERE operation_id = $1 AND status = 'processing' AND phase = 'start_requested' " +
        "AND worker_id = $2::uuid AND locked_by = $3::uuid AND lease_epoch = $4::bigint " +
        "AND locked_until > clock_timestamp()",
        [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString()],
      );
      const serverInstanceId = operation.rows[0]?.server_instance_id;
      if (!serverInstanceId) throw new Error("Credential rotation inspection lease lost.");

      const server = await client.query<{ process_generation: string; heartbeat_sequence: string }>(
        "SELECT process_generation, heartbeat_sequence FROM server_instances " +
        "WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId],
      );
      const registry = server.rows[0];
      if (!registry || BigInt(registry.process_generation) !== input.targetGeneration) {
        throw new Error("Helper inspection target generation does not match the registry.");
      }

      const existing = await client.query<{
        helper_inspection_id: string | null; helper_inspection_sha256: string | null;
        helper_inspection_target_generation: string | null; helper_inspection_observed_generation: string | null;
        helper_inspection_process_state: string | null; helper_inspection_healthy: boolean | null;
        helper_inspection_observed_at: Date | null; helper_inspection_heartbeat_sequence: string | null;
      }>(
        "SELECT helper_inspection_id, helper_inspection_sha256, helper_inspection_target_generation, " +
        "helper_inspection_observed_generation, helper_inspection_process_state, helper_inspection_healthy, " +
        "helper_inspection_observed_at, helper_inspection_heartbeat_sequence " +
        "FROM server_credential_rotation_operations WHERE operation_id = $1 AND status = 'processing' " +
        "AND worker_id = $2::uuid AND locked_by = $3::uuid AND lease_epoch = $4::bigint " +
        "AND locked_until > clock_timestamp() FOR UPDATE",
        [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString()],
      );
      const saved = existing.rows[0];
      if (!saved) throw new Error("Credential rotation inspection lease lost.");
      if (saved.helper_inspection_id !== null) {
        const exact = saved.helper_inspection_id === input.inspectionId &&
          saved.helper_inspection_sha256?.trim() === digest &&
          saved.helper_inspection_target_generation === input.targetGeneration.toString() &&
          saved.helper_inspection_observed_generation === input.observedGeneration.toString() &&
          saved.helper_inspection_process_state === input.processState &&
          saved.helper_inspection_healthy === true &&
          saved.helper_inspection_observed_at?.getTime() === input.observedAt.getTime();
        if (!exact || saved.helper_inspection_heartbeat_sequence === null) {
          throw new Error("Credential rotation Helper inspection conflicts with the immutable persisted observation.");
        }
        await client.query("COMMIT");
        return {
          operationId: input.operationId, inspectionId: input.inspectionId,
          responseSha256: digest, heartbeatSequence: BigInt(saved.helper_inspection_heartbeat_sequence),
          alreadyPersisted: true,
        };
      }

      const updated = await client.query<{ helper_inspection_heartbeat_sequence: string }>(
        "UPDATE server_credential_rotation_operations SET " +
        "helper_inspection_id = $5, helper_inspection_sha256 = $6, " +
        "helper_inspection_target_generation = $7::bigint, helper_inspection_observed_generation = $8::bigint, " +
        "helper_inspection_process_state = $9, helper_inspection_healthy = $10, " +
        "helper_inspection_observed_at = $11::timestamptz, " +
        "helper_inspection_heartbeat_sequence = $12::bigint, updated_at = clock_timestamp() " +
        "WHERE operation_id = $1 AND status = 'processing' AND phase = 'start_requested' " +
        "AND worker_id = $2::uuid AND locked_by = $3::uuid AND lease_epoch = $4::bigint " +
        "AND locked_until > clock_timestamp() AND helper_inspection_id IS NULL " +
        "RETURNING helper_inspection_heartbeat_sequence",
        [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString(),
          input.inspectionId, digest, input.targetGeneration.toString(), input.observedGeneration.toString(),
          input.processState, input.healthy, input.observedAt.toISOString(), registry.heartbeat_sequence],
      );
      if (updated.rowCount !== 1) throw new Error("Credential rotation inspection lease lost or observation already changed.");
      await client.query("COMMIT");
      return {
        operationId: input.operationId, inspectionId: input.inspectionId,
        responseSha256: digest,
        heartbeatSequence: BigInt(updated.rows[0].helper_inspection_heartbeat_sequence),
        alreadyPersisted: false,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async persistReceipt(input: PersistCredentialRotationReceiptInput): Promise<PersistedCredentialRotationHelperReceipt> {
    if (!UUID.test(input.operationId) || !UUID.test(input.workerId) || !UUID.test(input.leaseToken) ||
        typeof input.leaseEpoch !== 'bigint' || input.leaseEpoch < 1n || input.leaseEpoch > 9223372036854775807n ||
        !(input.receipt instanceof Uint8Array) || input.receipt.byteLength < 1 || input.receipt.byteLength > 2048 ||
        !Object.hasOwn(RECEIPT_ACTION_STORAGE, input.action)) {
      throw new TypeError('Credential rotation receipt persistence input is invalid.');
    }
    const fields = RECEIPT_ACTION_STORAGE[input.action];
    const stateSql =
      'SELECT operation.server_instance_id, operation.expected_process_generation, operation.target_process_generation, operation.phase, operation.delivery_envelope_sha256,' +
      ' operation.process_fenced_receipt_id, operation.process_fenced_receipt_digest, operation.process_fenced_receipt_sequence,' +
      ' operation.secrets_staged_receipt_id, operation.secrets_staged_receipt_digest, operation.secrets_staged_receipt_sequence,' +
      ' operation.credential_activated_receipt_id, operation.credential_activated_receipt_digest, operation.credential_activated_receipt_sequence,' +
      ' operation.start_requested_receipt_id, operation.start_requested_receipt_digest, operation.start_requested_receipt_sequence,' +
      ' operation.helper_signing_key_id, receipt_key.public_key AS helper_receipt_public_key, receipt_key.status AS helper_receipt_key_status' +
      ' FROM server_credential_rotation_operations AS operation JOIN server_credential_helper_keys AS receipt_key' +
      ' ON receipt_key.server_instance_id = operation.server_instance_id AND receipt_key.key_id = operation.helper_signing_key_id' +
      ' AND receipt_key.key_purpose = \'receipt_ed25519\'' +
      ' WHERE operation.operation_id = $1 AND operation.status = \'processing\' AND operation.worker_id = $2::uuid' +
      ' AND operation.locked_by = $3::uuid AND operation.lease_epoch = $4::bigint AND operation.locked_until > clock_timestamp()';
    const stateResult = await this.pool.query<{
      server_instance_id: string; expected_process_generation: string; target_process_generation: string;
      phase: CredentialRotationOperationPhase; delivery_envelope_sha256: string | null;
      helper_signing_key_id: string; helper_receipt_public_key: Buffer; helper_receipt_key_status: string;
      process_fenced_receipt_id: string | null; process_fenced_receipt_digest: string | null; process_fenced_receipt_sequence: string | null;
      secrets_staged_receipt_id: string | null; secrets_staged_receipt_digest: string | null; secrets_staged_receipt_sequence: string | null;
      credential_activated_receipt_id: string | null; credential_activated_receipt_digest: string | null; credential_activated_receipt_sequence: string | null;
      start_requested_receipt_id: string | null; start_requested_receipt_digest: string | null; start_requested_receipt_sequence: string | null;
    }>(stateSql, [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString()]);
    const state = stateResult.rows[0];
    if (!state) throw new Error('Credential rotation receipt lease lost.');
    if (state.helper_receipt_public_key.byteLength !== 32 || !/^[A-Za-z0-9._:-]{1,128}$/.test(state.helper_signing_key_id)) {
      throw new Error('Pinned credential rotation helper receipt key is invalid.');
    }
    const receipt = Buffer.from(input.receipt);
    const receiptDigest = createHash('sha256').update(receipt).digest('hex');
    const currentReceiptId = state[fields.idColumn];
    const currentReceiptDigest = state[fields.digestColumn]?.trim() ?? null;
    const currentReceiptSequence = state[fields.sequenceColumn];
    const previousSequenceText = fields.previousSequenceColumn ? state[fields.previousSequenceColumn] : null;
    const minimumSequenceExclusive = previousSequenceText === null ? 0n : BigInt(previousSequenceText);
    const expectedActionContextDigest = input.action === 'process_fenced' ? '0'.repeat(64) : state.delivery_envelope_sha256?.trim();
    if (!expectedActionContextDigest) throw new Error('Credential rotation PSZH envelope digest is missing before helper receipt.');
    const verified = verifyCredentialRotationHelperReceipt({
      receipt, helperReceiptPublicKey: state.helper_receipt_public_key,
      expectedHelperSigningKeyId: state.helper_signing_key_id, expectedAction: input.action,
      expectedOperationId: input.operationId, expectedServerInstanceId: state.server_instance_id,
      expectedProcessGeneration: BigInt(state.expected_process_generation),
      expectedTargetProcessGeneration: BigInt(state.target_process_generation),
      expectedObservedProcessGeneration: BigInt(state.expected_process_generation),
      expectedActionContextDigest, minimumSequenceExclusive, nowUnixSeconds: input.nowUnixSeconds,
    });
    if (verified.sequence > 9223372036854775807n) {
      throw new Error("Credential rotation helper receipt sequence exceeds PostgreSQL BIGINT.");
    }
    if (currentReceiptId !== null || currentReceiptDigest !== null || currentReceiptSequence !== null) {
      if (currentReceiptId === verified.receiptId && currentReceiptDigest === receiptDigest &&
          currentReceiptSequence !== null && BigInt(currentReceiptSequence) === verified.sequence) {
        return { operationId: input.operationId, action: input.action, receiptId: verified.receiptId, receiptDigest,
          sequence: verified.sequence, phase: state.phase, alreadyPersisted: true };
      }
      throw new Error('Credential rotation helper receipt conflicts with an immutable persisted receipt.');
    }
    if (state.phase !== fields.expectedPhase || state.helper_receipt_key_status !== 'active') {
      throw new Error('Credential rotation receipt phase or helper key lifecycle conflict.');
    }
    if (input.action !== 'process_fenced' && !/^[0-9a-f]{64}$/.test(expectedActionContextDigest)) {
      throw new Error('Credential rotation envelope digest is invalid.');
    }
    const updateSql =
      'UPDATE server_credential_rotation_operations SET phase = $6, ' + fields.idColumn + ' = $7, ' +
      fields.digestColumn + ' = $8, ' + fields.sequenceColumn + ' = $9, updated_at = clock_timestamp()' +
      ' WHERE operation_id = $1 AND status = \'processing\' AND worker_id = $2::uuid AND locked_by = $3::uuid' +
      ' AND lease_epoch = $4::bigint AND locked_until > clock_timestamp() AND phase = $5' +
      ' AND ' + fields.idColumn + ' IS NULL AND ' + fields.digestColumn + ' IS NULL AND ' + fields.sequenceColumn + ' IS NULL' +
      ' AND delivery_envelope IS NOT NULL' +
      ' AND EXISTS (SELECT 1 FROM server_credential_helper_keys key_row WHERE key_row.server_instance_id = server_credential_rotation_operations.server_instance_id' +
      ' AND key_row.key_id = server_credential_rotation_operations.helper_signing_key_id AND key_row.key_purpose = \'receipt_ed25519\' AND key_row.status = \'active\')' +
      (fields.previousSequenceColumn ? ' AND ' + fields.previousSequenceColumn + ' = $10::bigint' : ' AND $10::bigint = 0') +
      ' RETURNING phase';
    const updated = await this.pool.query<{ phase: CredentialRotationOperationPhase }>(updateSql,
      [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString(), fields.expectedPhase,
       fields.nextPhase, verified.receiptId, receiptDigest, verified.sequence.toString(), minimumSequenceExclusive.toString()]);
    if (updated.rows.length === 1) return { operationId: input.operationId, action: input.action,
      receiptId: verified.receiptId, receiptDigest, sequence: verified.sequence, phase: updated.rows[0].phase, alreadyPersisted: false };
    const retrySql = 'SELECT phase, ' + fields.idColumn + ' AS receipt_id, ' + fields.digestColumn + ' AS receipt_digest, ' +
      fields.sequenceColumn + ' AS receipt_sequence FROM server_credential_rotation_operations WHERE operation_id = $1' +
      ' AND status = \'processing\' AND worker_id = $2::uuid AND locked_by = $3::uuid AND lease_epoch = $4::bigint' +
      ' AND locked_until > clock_timestamp()';
    const retryState = await this.pool.query<{ phase: CredentialRotationOperationPhase; receipt_id: string | null; receipt_digest: string | null; receipt_sequence: string | null }>(
      retrySql, [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString()]);
    const retry = retryState.rows[0];
    if (retry?.receipt_id === verified.receiptId && retry.receipt_digest?.trim() === receiptDigest &&
        retry.receipt_sequence !== null && BigInt(retry.receipt_sequence) === verified.sequence) {
      return { operationId: input.operationId, action: input.action, receiptId: verified.receiptId, receiptDigest,
        sequence: verified.sequence, phase: retry.phase, alreadyPersisted: true };
    }
    throw new Error('Credential rotation receipt lease lost or phase transition conflict.');
  }

  /**
   * Atomically activates the candidate digest and target generation in the
   * authoritative server registry while advancing the operation to registry_committed.
   * No plaintext credential is loaded or returned by this method.
   */
  async commitRegistry(input: CommitCredentialRotationRegistryInput): Promise<CommittedCredentialRotationRegistry> {
    if (!UUID.test(input.operationId) || !UUID.test(input.workerId) || !UUID.test(input.leaseToken) ||
        typeof input.leaseEpoch !== "bigint" || input.leaseEpoch < 1n ||
        input.leaseEpoch > 9223372036854775807n) {
      throw new TypeError("Credential rotation registry commit lease input is invalid.");
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const operationResult = await client.query<{
        server_instance_id: string;
        expected_process_generation: string;
        target_process_generation: string;
        admission_credential_hash: string;
        phase: string;
        status: string;
        helper_signing_key_id: string;
      }>(
        "SELECT server_instance_id, expected_process_generation, target_process_generation, " +
        "admission_credential_hash, phase, status, helper_signing_key_id " +
        "FROM server_credential_rotation_operations " +
        "WHERE operation_id = $1 AND status = 'processing' AND worker_id = $2::uuid " +
        "AND locked_by = $3::uuid AND lease_epoch = $4::bigint " +
        "AND locked_until > clock_timestamp() FOR UPDATE",
        [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString()],
      );
      const operation = operationResult.rows[0];
      if (!operation) throw new Error("Credential rotation registry commit lease lost.");

      const expectedGeneration = BigInt(operation.expected_process_generation);
      const targetGeneration = BigInt(operation.target_process_generation);
      if (targetGeneration !== expectedGeneration + 1n ||
          !/^[0-9a-f]{64}$/.test(operation.admission_credential_hash)) {
        throw new Error("Credential rotation operation generation or candidate digest is invalid.");
      }

      const serverResult = await client.query<{
        status: string; process_generation: string; admission_credential_hash: string | null;
        current_players: number;
      }>(
        "SELECT status, process_generation, admission_credential_hash, current_players " +
        "FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [operation.server_instance_id],
      );
      const server = serverResult.rows[0];
      if (!server) throw new Error("Credential rotation target server no longer exists.");

      const alreadyCommittedPhases = new Set(["registry_committed", "credential_activated", "start_requested", "ready"]);
      if (alreadyCommittedPhases.has(operation.phase)) {
        if (BigInt(server.process_generation) !== targetGeneration ||
            server.admission_credential_hash !== operation.admission_credential_hash) {
          throw new Error("Credential rotation registry state diverges from its committed operation.");
        }
        await client.query("COMMIT");
        return {
          operationId: input.operationId, serverInstanceId: operation.server_instance_id,
          processGeneration: targetGeneration, alreadyCommitted: true,
        };
      }
      if (operation.phase !== "secrets_staged") {
        throw new Error("Credential rotation registry commit requires the secrets_staged phase.");
      }
      if (BigInt(server.process_generation) !== expectedGeneration) {
        throw new Error("Credential rotation registry generation conflict.");
      }
      if (server.status === "terminated") {
        throw new Error("Credential rotation target server is terminated.");
      }
      if ((server.status !== "provisioning" && server.status !== "offline") || server.current_players !== 0) {
        throw new Error("Credential rotation target server is busy.");
      }

      const helperKey = await client.query<{ status: string }>(
        "SELECT status FROM server_credential_helper_keys " +
        "WHERE server_instance_id = $1::uuid AND key_id = $2 " +
        "AND key_purpose = 'receipt_ed25519' FOR SHARE",
        [operation.server_instance_id, operation.helper_signing_key_id],
      );
      if (helperKey.rows[0]?.status !== "active") {
        throw new Error("Credential rotation helper signing key is no longer active.");
      }

      const bootstrap = await client.query<{ managed: boolean; ready: boolean }>(
        "SELECT " +
        "EXISTS (SELECT 1 FROM provider_provisioning_operations WHERE server_instance_id = $1::uuid) AS managed, " +
        "EXISTS (SELECT 1 FROM server_process_bootstrap_operations " +
        "WHERE server_instance_id = $1::uuid AND process_generation = 1 AND status = 'ready') AS ready",
        [operation.server_instance_id],
      );
      if (bootstrap.rows[0]?.managed === true && bootstrap.rows[0]?.ready !== true) {
        throw new Error("Credential rotation is blocked until initial server bootstrap is ready.");
      }

      const usage = await client.query<{
        active_allocations: number; active_reservations: number; unresolved_matches: number;
      }>(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM match_allocations WHERE server_instance_id = $1::text " +
        "AND status = 'allocated' AND expires_at > clock_timestamp()) AS active_allocations, " +
        "(SELECT COUNT(*)::int FROM admission_reservations WHERE server_instance_id = $1::text " +
        "AND status = 'reserved' AND expires_at > clock_timestamp()) AS active_reservations, " +
        "(SELECT COUNT(*)::int FROM matchmaking_matches WHERE server_instance_id = $1::uuid " +
        "AND status IN ('allocated', 'in_progress')) AS unresolved_matches",
        [operation.server_instance_id],
      );
      const counts = usage.rows[0];
      if (!counts || counts.active_allocations !== 0 || counts.active_reservations !== 0 ||
          counts.unresolved_matches !== 0) {
        throw new Error("Credential rotation target server has active allocations, reservations, or matches.");
      }

      const registryUpdate = await client.query(
        "UPDATE server_instances SET process_generation = $2::bigint, admission_credential_hash = $3, " +
        "heartbeat_sequence = 0, admission_credential_issued_at = clock_timestamp(), updated_at = clock_timestamp() " +
        "WHERE server_instance_id = $1::uuid AND process_generation = $4::bigint",
        [operation.server_instance_id, targetGeneration.toString(), operation.admission_credential_hash,
          expectedGeneration.toString()],
      );
      if (registryUpdate.rowCount !== 1) {
        throw new Error("Credential rotation registry generation changed during commit.");
      }

      const phaseUpdate = await client.query(
        "UPDATE server_credential_rotation_operations SET phase = 'registry_committed', updated_at = clock_timestamp() " +
        "WHERE operation_id = $1 AND status = 'processing' AND worker_id = $2::uuid " +
        "AND locked_by = $3::uuid AND lease_epoch = $4::bigint " +
        "AND locked_until > clock_timestamp() AND phase = 'secrets_staged'",
        [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString()],
      );
      if (phaseUpdate.rowCount !== 1) {
        throw new Error("Credential rotation registry commit lost its lease or phase fence.");
      }

      await client.query("COMMIT");
      return {
        operationId: input.operationId, serverInstanceId: operation.server_instance_id,
        processGeneration: targetGeneration, alreadyCommitted: false,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }



  /**
   * Publishes matchmaking readiness only after a durable Helper inspection and
   * the latest authenticated ready heartbeat for the exact target generation.
   * Lock order is server row -> operation row, matching heartbeat and inspection
   * persistence. Both state changes commit in one PostgreSQL transaction.
   */
  async finalizeReadiness(input: CommitCredentialRotationRegistryInput): Promise<FinalizedCredentialRotationReadiness> {
    if (!UUID.test(input.operationId) || !UUID.test(input.workerId) || !UUID.test(input.leaseToken) ||
        typeof input.leaseEpoch !== "bigint" || input.leaseEpoch < 1n ||
        input.leaseEpoch > 9223372036854775807n) {
      throw new TypeError("Credential rotation readiness finalization lease input is invalid.");
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const identity = await client.query<{ server_instance_id: string }>(
        "SELECT server_instance_id FROM server_credential_rotation_operations WHERE operation_id = $1",
        [input.operationId],
      );
      const serverInstanceId = identity.rows[0]?.server_instance_id;
      if (!serverInstanceId) throw new Error("Credential rotation operation does not exist.");

      const serverResult = await client.query<{
        status: string; process_generation: string; heartbeat_sequence: string; current_players: number;
      }>(
        "SELECT status, process_generation, heartbeat_sequence, current_players " +
        "FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId],
      );
      const server = serverResult.rows[0];
      if (!server) throw new Error("Credential rotation target server does not exist.");

      const operationResult = await client.query<{
        target_process_generation: string; phase: string; status: string;
        worker_id: string | null; locked_by: string | null; lease_epoch: string;
        locked_until: Date | null; lease_live: boolean; helper_inspection_id: string | null;
        helper_inspection_target_generation: string | null;
        helper_inspection_observed_generation: string | null;
        helper_inspection_process_state: string | null; helper_inspection_healthy: boolean | null;
        helper_inspection_ready_heartbeat_sequence: string | null;
      }>(
        "SELECT target_process_generation, phase, status, worker_id, locked_by, lease_epoch, locked_until, " +
        "locked_until > clock_timestamp() AS lease_live, " +
        "helper_inspection_id, helper_inspection_target_generation, helper_inspection_observed_generation, " +
        "helper_inspection_process_state, helper_inspection_healthy, " +
        "helper_inspection_ready_heartbeat_sequence " +
        "FROM server_credential_rotation_operations WHERE operation_id = $1 FOR UPDATE",
        [input.operationId],
      );
      const operation = operationResult.rows[0];
      if (!operation) throw new Error("Credential rotation operation does not exist.");
      const targetGeneration = BigInt(operation.target_process_generation);

      if (operation.phase === "ready" && operation.status === "ready") {
        if (BigInt(server.process_generation) !== targetGeneration || server.status !== "ready") {
          throw new Error("Finalized credential rotation diverges from the server registry.");
        }
        await client.query("COMMIT");
        return { operationId: input.operationId, serverInstanceId, processGeneration: targetGeneration, alreadyFinalized: true };
      }

      if (operation.phase !== "start_requested" || operation.status !== "processing" ||
          operation.worker_id !== input.workerId || operation.locked_by !== input.leaseToken ||
          BigInt(operation.lease_epoch) !== input.leaseEpoch ||
          operation.locked_until === null || operation.lease_live !== true) {
        throw new Error("Credential rotation readiness finalization lease or phase lost.");
      }
      if (operation.helper_inspection_id === null ||
          operation.helper_inspection_target_generation === null ||
          BigInt(operation.helper_inspection_target_generation) !== targetGeneration ||
          operation.helper_inspection_observed_generation === null ||
          BigInt(operation.helper_inspection_observed_generation) !== targetGeneration ||
          operation.helper_inspection_process_state !== "running" ||
          operation.helper_inspection_healthy !== true ||
          operation.helper_inspection_ready_heartbeat_sequence === null) {
        throw new Error("Credential rotation lacks a durable healthy target-generation inspection and ready heartbeat.");
      }
      const readyHeartbeatSequence = BigInt(operation.helper_inspection_ready_heartbeat_sequence);
      if (BigInt(server.process_generation) !== targetGeneration ||
          BigInt(server.heartbeat_sequence) !== readyHeartbeatSequence ||
          server.current_players !== 0 ||
          (server.status !== "starting" && server.status !== "offline")) {
        throw new Error("Latest registry heartbeat is not the recorded zero-player ready heartbeat for the target generation.");
      }

      const operationUpdate = await client.query(
        "UPDATE server_credential_rotation_operations SET phase = 'ready', status = 'ready', " +
        "ready_at = clock_timestamp(), worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
        "updated_at = clock_timestamp() " +
        "WHERE operation_id = $1 AND phase = 'start_requested' AND status = 'processing' " +
        "AND worker_id = $2::uuid AND locked_by = $3::uuid AND lease_epoch = $4::bigint " +
        "AND locked_until > clock_timestamp() " +
        "AND helper_inspection_id IS NOT NULL " +
        "AND helper_inspection_ready_heartbeat_sequence = $5::bigint",
        [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString(),
          readyHeartbeatSequence.toString()],
      );
      if (operationUpdate.rowCount !== 1) {
        throw new Error("Credential rotation operation lost its lease during readiness finalization.");
      }

      const serverUpdate = await client.query(
        "UPDATE server_instances SET status = 'ready', updated_at = clock_timestamp() " +
        "WHERE server_instance_id = $1::uuid AND process_generation = $2::bigint " +
        "AND heartbeat_sequence = $3::bigint AND current_players = 0 AND status IN ('starting', 'offline')",
        [serverInstanceId, targetGeneration.toString(), readyHeartbeatSequence.toString()],
      );
      if (serverUpdate.rowCount !== 1) {
        throw new Error("Credential rotation server registry changed during readiness finalization.");
      }

      await client.query("COMMIT");
      return { operationId: input.operationId, serverInstanceId, processGeneration: targetGeneration, alreadyFinalized: false };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Releases a failed operation under its exact lease. Once an envelope exists,
   * an ambiguous helper call may already have taken effect, so exhaustion or a
   * permanent error moves the operation to recovery_required rather than dead-letter.
   */
  async settleFailure(
    input: SettleCredentialRotationOperationFailureInput,
  ): Promise<CredentialRotationOperationFailureOutcome> {
    if (!UUID.test(input.operationId) || !UUID.test(input.workerId) || !UUID.test(input.leaseToken) ||
        typeof input.leaseEpoch !== "bigint" || input.leaseEpoch < 1n ||
        input.leaseEpoch > 9223372036854775807n ||
        !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(input.errorCode) ||
        typeof input.retryable !== "boolean" ||
        !Number.isSafeInteger(input.retryDelaySeconds) || input.retryDelaySeconds < 1 ||
        input.retryDelaySeconds > 86400 ||
        !Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > 100) {
      throw new TypeError("Credential rotation failure settlement input is invalid.");
    }

    const result = await this.pool.query<{ status: CredentialRotationOperationFailureOutcome }>(
      "UPDATE server_credential_rotation_operations SET " +
      "status = CASE " +
      "WHEN $5::boolean AND attempts < $6::integer THEN 'retry_wait' " +
      "WHEN phase = 'prepared' AND delivery_envelope IS NULL THEN 'dead_letter' " +
      "ELSE 'recovery_required' END, " +
      "failure_attempts = failure_attempts + 1, " +
      "available_at = CASE WHEN $5::boolean AND attempts < $6::integer " +
      "THEN clock_timestamp() + ($7::integer * INTERVAL '1 second') ELSE available_at END, " +
      "last_error_code = $8, worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
      "dead_lettered_at = CASE WHEN (NOT $5::boolean OR attempts >= $6::integer) " +
      "AND phase = 'prepared' AND delivery_envelope IS NULL " +
      "THEN COALESCE(dead_lettered_at, clock_timestamp()) ELSE dead_lettered_at END, " +
      "recovery_required_at = CASE WHEN NOT ($5::boolean AND attempts < $6::integer) " +
      "AND NOT (phase = 'prepared' AND delivery_envelope IS NULL) " +
      "THEN COALESCE(recovery_required_at, clock_timestamp()) ELSE recovery_required_at END, " +
      "updated_at = clock_timestamp() " +
      "WHERE operation_id = $1 AND status = 'processing' AND worker_id = $2::uuid " +
      "AND locked_by = $3::uuid AND lease_epoch = $4::bigint " +
      "AND locked_until > clock_timestamp() " +
      "RETURNING status",
      [input.operationId, input.workerId, input.leaseToken, input.leaseEpoch.toString(),
        input.retryable, input.maxAttempts, input.retryDelaySeconds, input.errorCode],
    );
    return result.rows[0]?.status ?? "lease_lost";
  }



}
