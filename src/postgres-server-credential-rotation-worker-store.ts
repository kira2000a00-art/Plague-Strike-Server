import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export interface ClaimedCredentialRotationRequest {
  operationId: string;
  serverInstanceId: string;
  expectedProcessGeneration: number;
  attempt: number;
  leaseToken: string;
  leaseEpoch: number;
}

export interface CredentialRotationCandidateMaterial {
  credentialHash: string;
  candidateCiphertext: Uint8Array;
  wrappedDek: Uint8Array;
  encryptionKeyId: string;
  encryptionVersion: 1;
}

export type CredentialRotationHandoffResult =
  | { status: "accepted"; targetProcessGeneration: number }
  | { status: "lease_lost" }
  | { status: "rejected"; reason: "server_terminated" | "generation_conflict" | "generation_exhausted" | "rotation_already_pending" }
  | { status: "deferred"; reason: "server_busy" | "bootstrap_not_ready" | "helper_keys_unavailable" }
  | { status: "dead_letter"; reason: "server_busy" | "bootstrap_not_ready" | "helper_keys_unavailable" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ERROR_CODE = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const KEY_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function bounds(limit: number, leaseSeconds: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 900) {
    throw new TypeError("Credential rotation claim bounds are invalid.");
  }
}

/** Durable inbox claim and atomic inbox-to-operation handoff. */
export class PostgresServerCredentialRotationWorkerStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async claim(input: { workerId: string; limit?: number; leaseSeconds?: number; operationId?: string; maxAttempts?: number }): Promise<ClaimedCredentialRotationRequest[]> {
    const limit = input.limit ?? 5;
    const leaseSeconds = input.leaseSeconds ?? 120;
    const maxAttempts = input.maxAttempts ?? 12;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {\n      throw new TypeError("maxAttempts is outside safe bounds.");\n    }\n    if (!UUID.test(input.workerId) || (input.operationId !== undefined && !UUID.test(input.operationId))) {
      throw new TypeError("workerId and optional operationId must be UUIDs.");
    }
    bounds(limit, leaseSeconds);
    const result = await this.pool.query<{
      operation_id: string;
      server_instance_id: string;
      expected_process_generation: string;
      attempts: number;
      locked_by: string;
      lease_epoch: string;
    }>(
      "WITH exhausted AS (" +
      " UPDATE server_credential_rotation_requests SET status = 'dead_letter'," +
      " worker_id = NULL, locked_by = NULL, locked_until = NULL," +
      " last_error_code = 'max_attempts_exceeded'" +
      " WHERE status = 'processing' AND locked_until <= clock_timestamp() AND attempts >= $5" +
      "), candidates AS (" +
      " SELECT operation_id FROM server_credential_rotation_requests" +
      " WHERE ((status IN ('pending', 'retry_wait') AND available_at <= clock_timestamp())" +
      " OR (status = 'processing' AND locked_until <= clock_timestamp()))" +
      " AND attempts < $5 AND ($4::uuid IS NULL OR operation_id = $4::uuid)" +
      " ORDER BY CASE WHEN status = 'processing' THEN locked_until ELSE available_at END, created_at" +
      " LIMIT $1 FOR UPDATE SKIP LOCKED" +
      ") UPDATE server_credential_rotation_requests AS request SET status = 'processing'," +
      " attempts = request.attempts + 1, worker_id = $3::uuid, locked_by = gen_random_uuid()," +
      " locked_until = clock_timestamp() + ($2 * INTERVAL '1 second')," +
      " lease_epoch = request.lease_epoch + 1, updated_at = clock_timestamp()" +
      " FROM candidates WHERE request.operation_id = candidates.operation_id" +
      " RETURNING request.operation_id, request.server_instance_id, request.expected_process_generation," +
      " request.attempts, request.locked_by, request.lease_epoch",
      [limit, leaseSeconds, input.workerId, input.operationId ?? null, maxAttempts],
    );
    return result.rows.map(row => ({
      operationId: row.operation_id,
      serverInstanceId: row.server_instance_id,
      expectedProcessGeneration: Number(row.expected_process_generation),
      attempt: row.attempts,
      leaseToken: row.locked_by,
      leaseEpoch: Number(row.lease_epoch),
    }));
  }

  async handoff(input: {
    request: ClaimedCredentialRotationRequest;
    material: CredentialRotationCandidateMaterial;
    retryDelaySeconds?: number;
    maxAttempts?: number;
  }): Promise<CredentialRotationHandoffResult> {
    const request = input.request;
    const material = input.material;
    if (!request || !UUID.test(request.operationId) || !UUID.test(request.serverInstanceId) ||
        !UUID.test(request.leaseToken) || !Number.isSafeInteger(request.expectedProcessGeneration) ||
        request.expectedProcessGeneration < 0 || !Number.isSafeInteger(request.leaseEpoch) ||
        request.leaseEpoch < 1 || !/^[0-9a-f]{64}$/.test(material.credentialHash) ||
        !(material.candidateCiphertext instanceof Uint8Array) || material.candidateCiphertext.byteLength < 29 ||
        !(material.wrappedDek instanceof Uint8Array) || material.wrappedDek.byteLength !== 60 ||
        !KEY_ID.test(material.encryptionKeyId) || material.encryptionVersion !== 1) {
      throw new TypeError("Invalid credential rotation handoff input.");
    }
    const retryDelaySeconds = input.retryDelaySeconds ?? 30;
    const maxAttempts = input.maxAttempts ?? 12;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new TypeError("maxAttempts is outside safe bounds.");
    }
    if (!Number.isSafeInteger(retryDelaySeconds) || retryDelaySeconds < 1 || retryDelaySeconds > 3600) {
      throw new TypeError("retryDelaySeconds is outside safe bounds.");
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Global lock order: server row, then inbox row, then helper-key rows.
      const serverResult = await client.query<{
        status: string;
        process_generation: string;
        current_players: number;
      }>(
        "SELECT status, process_generation, current_players FROM server_instances" +
        " WHERE server_instance_id::text = $1::text FOR UPDATE",
        [request.serverInstanceId],
      );
      const server = serverResult.rows[0];
      const requestResult = await client.query<{
        status: string;
        expected_process_generation: string;
        worker_id: string | null;
        locked_by: string | null;
        locked_until: Date | null;
        lease_valid: boolean;
        lease_epoch: string;
      }>(
        "SELECT status, expected_process_generation, worker_id, locked_by, locked_until," +
        " (locked_until > clock_timestamp()) AS lease_valid, lease_epoch" +
        " FROM server_credential_rotation_requests WHERE operation_id = $1::uuid FOR UPDATE",
        [request.operationId],
      );
      const row = requestResult.rows[0];
      if (!server || !row || row.status !== "processing" ||
          row.expected_process_generation !== String(request.expectedProcessGeneration) ||
          row.locked_by !== request.leaseToken || Number(row.lease_epoch) !== request.leaseEpoch ||
          !row.lease_valid) {
        await client.query("ROLLBACK");
        return { status: "lease_lost" };
      }

      const reject = async (reason: "server_terminated" | "generation_conflict" | "generation_exhausted" | "rotation_already_pending") => {
        await client.query(
          "UPDATE server_credential_rotation_requests SET status = 'rejected', rejected_at = clock_timestamp()," +
          " worker_id = NULL, locked_by = NULL, locked_until = NULL," +
          " last_error_code = $2 WHERE operation_id = $1::uuid",
          [request.operationId, reason],
        );
        await client.query("COMMIT");
        return { status: "rejected", reason } as const;
      };
      const defer = async (reason: "server_busy" | "bootstrap_not_ready" | "helper_keys_unavailable") => {
        const update = await client.query<{ status: "retry_wait" | "dead_letter" }>(
          "UPDATE server_credential_rotation_requests SET" +
          " status = CASE WHEN attempts >= $4 THEN 'dead_letter' ELSE 'retry_wait' END," +
          " available_at = clock_timestamp() + ($2 * INTERVAL '1 second')," +
          " worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = $3" +
          " WHERE operation_id = $1::uuid RETURNING status",
          [request.operationId, retryDelaySeconds, reason, maxAttempts],
        );
        await client.query("COMMIT");
        return update.rows[0]?.status === "dead_letter"
          ? { status: "dead_letter", reason } as const
          : { status: "deferred", reason } as const;
      };

      if (!server) return await reject("server_terminated");
      if (server.status === "terminated") return await reject("server_terminated");
      const generation = BigInt(server.process_generation);
      if (generation !== BigInt(request.expectedProcessGeneration)) return await reject("generation_conflict");
      if (generation >= 9223372036854775806n) return await reject("generation_exhausted");

      const existingOperation = await client.query(
        "SELECT 1 FROM server_credential_rotation_operations" +
        " WHERE server_instance_id::text = $1::text" +
        " AND status IN ('pending', 'processing', 'retry_wait', 'dead_letter', 'recovery_required')" +
        " LIMIT 1",
        [request.serverInstanceId],
      );
      if (existingOperation.rowCount) return await reject("rotation_already_pending");

      if ((server.status !== "provisioning" && server.status !== "offline") || server.current_players !== 0) {
        return await defer("server_busy");
      }

      const bootstrap = await client.query<{ managed: boolean; ready: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM provider_provisioning_operations WHERE server_instance_id::text = $1::text) AS managed," +
        " EXISTS (SELECT 1 FROM server_process_bootstrap_operations" +
        " WHERE server_instance_id::text = $1::text AND process_generation = 1 AND status = 'ready') AS ready",
        [request.serverInstanceId],
      );
      if (bootstrap.rows[0]?.managed && !bootstrap.rows[0]?.ready) return await defer("bootstrap_not_ready");

      const usage = await client.query<{
        active_allocations: number; active_reservations: number; unresolved_matches: number;
      }>(
        "SELECT" +
        " (SELECT COUNT(*)::int FROM match_allocations WHERE server_instance_id::text = $1::text" +
        " AND status = 'allocated' AND expires_at > clock_timestamp()) AS active_allocations," +
        " (SELECT COUNT(*)::int FROM admission_reservations WHERE server_instance_id::text = $1::text" +
        " AND status = 'reserved' AND expires_at > clock_timestamp()) AS active_reservations," +
        " (SELECT COUNT(*)::int FROM matchmaking_matches WHERE server_instance_id::text = $1::text" +
        " AND status IN ('allocated', 'in_progress')) AS unresolved_matches",
        [request.serverInstanceId],
      );
      const counts = usage.rows[0];
      if (!counts || counts.active_allocations !== 0 || counts.active_reservations !== 0 ||
          counts.unresolved_matches !== 0) return await defer("server_busy");

      const keys = await client.query<{ key_id: string; key_purpose: "hpke_x25519" | "receipt_ed25519" }>(
        "SELECT key_id, key_purpose FROM server_credential_helper_keys" +
        " WHERE server_instance_id::text = $1::text AND status = 'active'" +
        " AND key_purpose IN ('hpke_x25519', 'receipt_ed25519') FOR SHARE",
        [request.serverInstanceId],
      );
      const hpkeKey = keys.rows.find(key => key.key_purpose === "hpke_x25519");
      const signingKey = keys.rows.find(key => key.key_purpose === "receipt_ed25519");
      if (!hpkeKey || !signingKey) return await defer("helper_keys_unavailable");

      const targetGeneration = Number(generation + 1n);
      await client.query(
        "INSERT INTO server_credential_rotation_operations (" +
        "operation_id, server_instance_id, expected_process_generation, target_process_generation," +
        " admission_credential_hash, candidate_ciphertext, wrapped_dek, encryption_key_id, encryption_version," +
        " recipient_helper_key_id, helper_signing_key_id" +
        ") VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        [request.operationId, request.serverInstanceId, request.expectedProcessGeneration, targetGeneration,
          material.credentialHash, Buffer.from(material.candidateCiphertext), Buffer.from(material.wrappedDek),
          material.encryptionKeyId, material.encryptionVersion, hpkeKey.key_id, signingKey.key_id],
      );
      const accepted = await client.query(
        "UPDATE server_credential_rotation_requests SET status = 'accepted', accepted_at = clock_timestamp()," +
        " worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = NULL" +
        " WHERE operation_id = $1::uuid AND status = 'processing' AND locked_by = $2::uuid AND lease_epoch = $3",
        [request.operationId, request.leaseToken, request.leaseEpoch],
      );
      if (accepted.rowCount !== 1) throw new Error("Rotation request lease was lost during operation handoff.");
      await client.query("COMMIT");
      return { status: "accepted", targetProcessGeneration: targetGeneration };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async fail(input: {
    request: ClaimedCredentialRotationRequest;
    errorCode: string;
    retryDelaySeconds: number;
    maxAttempts: number;
  }): Promise<"retry_scheduled" | "dead_letter" | "lease_lost"> {
    if (!UUID.test(input.request.operationId) || !UUID.test(input.request.leaseToken) ||
        !Number.isSafeInteger(input.request.leaseEpoch) || input.request.leaseEpoch < 1 ||
        !ERROR_CODE.test(input.errorCode) || !Number.isSafeInteger(input.retryDelaySeconds) ||
        input.retryDelaySeconds < 1 || input.retryDelaySeconds > 3600 ||
        !Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > 100) {
      throw new TypeError("Invalid credential rotation request failure.");
    }
    const result = await this.pool.query<{ status: "retry_wait" | "dead_letter" }>(
      "UPDATE server_credential_rotation_requests SET" +
      " status = CASE WHEN attempts >= $5 THEN 'dead_letter' ELSE 'retry_wait' END," +
      " available_at = clock_timestamp() + ($3 * INTERVAL '1 second')," +
      " worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = $4" +
      " WHERE operation_id = $1::uuid AND status = 'processing' AND locked_by = $2::uuid" +
      " AND lease_epoch = $6 AND locked_until > clock_timestamp() RETURNING status",
      [input.request.operationId, input.request.leaseToken, input.retryDelaySeconds,
        input.errorCode, input.maxAttempts, input.request.leaseEpoch],
    );
    const status = result.rows[0]?.status;
    if (!status) return "lease_lost";
    return status === "dead_letter" ? "dead_letter" : "retry_scheduled";
  }

  static createWorkerId(): string {
    return randomUUID();
  }
}
