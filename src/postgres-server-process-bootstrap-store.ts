import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export type ProcessBootstrapPhase = "pending" | "secrets_delivered" | "start_requested" | "ready" | "dead_letter";

export interface ClaimedProcessBootstrapOperation {
  operationId: string;
  provisioningOperationId: string;
  registrationRequestId: string;
  serverInstanceId: string;
  providerServerId: string;
  processGeneration: number;
  phase: "pending" | "secrets_delivered" | "start_requested";
  secretDeliveryReceipt: string | null;
  startReceipt: string | null;
  attempt: number;
  leaseToken: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECEIPT = /^[A-Za-z0-9._:-]{1,256}$/;

function validateBounds(limit: number, leaseSeconds: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 900) {
    throw new TypeError("Process bootstrap claim bounds are invalid.");
  }
}

/** Durable process bootstrap state. No plaintext credential is stored in this table. */
export class PostgresServerProcessBootstrapStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  /**
   * Creates one bootstrap operation for each completed provider provisioning +
   * registration pair whose server is still awaiting its first process heartbeat.
   */
  async enqueueCompletedProvisioning(limit = 50): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new TypeError("Process bootstrap enqueue limit is invalid.");
    }
    const result = await this.pool.query(
      "INSERT INTO server_process_bootstrap_operations " +
      "(operation_id, provisioning_operation_id, registration_request_id, server_instance_id, provider_server_id, process_generation) " +
      "SELECT gen_random_uuid(), provisioning.operation_id, provisioning.registration_request_id, " +
      "provisioning.server_instance_id, provisioning.provider_server_id, server.process_generation " +
      "FROM provider_provisioning_operations AS provisioning " +
      "JOIN server_registration_outbox AS registration " +
      "ON registration.registration_request_id = provisioning.registration_request_id " +
      "AND registration.server_instance_id = provisioning.server_instance_id " +
      "JOIN server_instances AS server ON server.server_instance_id = provisioning.server_instance_id " +
      "WHERE provisioning.status = 'completed' AND registration.status = 'completed' " +
      "AND provisioning.server_instance_id IS NOT NULL AND provisioning.provider_server_id IS NOT NULL " +
      "AND server.status IN ('provisioning', 'offline') AND server.process_generation >= 1 " +
      "AND NOT EXISTS (SELECT 1 FROM provider_operations AS termination " +
      "WHERE termination.server_instance_id = server.server_instance_id AND termination.operation_type = 'terminate_server') " +
      "AND NOT EXISTS (SELECT 1 FROM server_process_bootstrap_operations AS existing " +
      "WHERE existing.provisioning_operation_id = provisioning.operation_id) " +
      "ORDER BY provisioning.completed_at LIMIT $1 " +
      "ON CONFLICT (provisioning_operation_id) DO NOTHING",
      [limit],
    );
    return result.rowCount ?? 0;
  }

  async claim(options: { workerId: string; limit?: number; leaseSeconds?: number; operationId?: string }): Promise<ClaimedProcessBootstrapOperation[]> {
    if (!UUID.test(options.workerId) || (options.operationId !== undefined && !UUID.test(options.operationId))) {
      throw new TypeError("Invalid process bootstrap worker or operation ID.");
    }
    const limit = options.limit ?? 5;
    const leaseSeconds = options.leaseSeconds ?? 120;
    validateBounds(limit, leaseSeconds);
    const result = await this.pool.query<{
      operation_id: string;
      provisioning_operation_id: string;
      registration_request_id: string;
      server_instance_id: string;
      provider_server_id: string;
      process_generation: string;
      status: "pending" | "secrets_delivered" | "start_requested";
      secret_delivery_receipt: string | null;
      start_receipt: string | null;
      failure_attempts: number;
      locked_by: string;
    }>(
      "WITH candidates AS (" +
      " SELECT operation_id FROM server_process_bootstrap_operations " +
      " WHERE status IN ('pending', 'secrets_delivered', 'start_requested') " +
      " AND available_at <= clock_timestamp() " +
      " AND (locked_until IS NULL OR locked_until <= clock_timestamp()) " +
      " AND ($4::uuid IS NULL OR operation_id = $4::uuid) " +
      " AND NOT EXISTS (SELECT 1 FROM provider_operations AS termination " +
      " WHERE termination.server_instance_id = server_process_bootstrap_operations.server_instance_id " +
      " AND termination.operation_type = 'terminate_server') " +
      " ORDER BY available_at, created_at LIMIT $1 FOR UPDATE SKIP LOCKED" +
      ") UPDATE server_process_bootstrap_operations AS operation SET attempts = operation.attempts + 1, " +
      " worker_id = $3::uuid, locked_by = gen_random_uuid(), " +
      " locked_until = clock_timestamp() + ($2 * INTERVAL '1 second'), updated_at = clock_timestamp() " +
      " FROM candidates WHERE operation.operation_id = candidates.operation_id " +
      " RETURNING operation.operation_id, operation.provisioning_operation_id, operation.registration_request_id, " +
      " operation.server_instance_id, operation.provider_server_id, operation.process_generation, operation.status, " +
      " operation.secret_delivery_receipt, operation.start_receipt, operation.failure_attempts, operation.locked_by",
      [limit, leaseSeconds, options.workerId, options.operationId ?? null],
    );
    return result.rows.map(row => ({
      operationId: row.operation_id,
      provisioningOperationId: row.provisioning_operation_id,
      registrationRequestId: row.registration_request_id,
      serverInstanceId: row.server_instance_id,
      providerServerId: row.provider_server_id,
      processGeneration: Number(row.process_generation),
      phase: row.status,
      secretDeliveryReceipt: row.secret_delivery_receipt,
      startReceipt: row.start_receipt,
      attempt: row.failure_attempts + 1,
      leaseToken: row.locked_by,
    }));
  }

  async recordSecretsDelivered(input: {
    operationId: string; leaseToken: string; receiptId: string; processGeneration: number;
  }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) || !RECEIPT.test(input.receiptId) ||
        !Number.isSafeInteger(input.processGeneration) || input.processGeneration < 1) {
      throw new TypeError("Invalid process secret delivery receipt.");
    }
    const result = await this.pool.query(
      "UPDATE server_process_bootstrap_operations SET status = 'secrets_delivered', secret_delivery_receipt = $3, " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, available_at = clock_timestamp(), " +
      "last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status = 'pending' AND process_generation = $4",
      [input.operationId, input.leaseToken, input.receiptId, input.processGeneration],
    );
    return result.rowCount === 1;
  }

  async recordStartRequested(input: {
    operationId: string; leaseToken: string; receiptId: string; processGeneration: number;
  }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) || !RECEIPT.test(input.receiptId) ||
        !Number.isSafeInteger(input.processGeneration) || input.processGeneration < 1) {
      throw new TypeError("Invalid process start receipt.");
    }
    const result = await this.pool.query(
      "UPDATE server_process_bootstrap_operations SET status = 'start_requested', start_receipt = $3, " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, available_at = clock_timestamp(), " +
      "last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status = 'secrets_delivered' AND process_generation = $4 AND secret_delivery_receipt IS NOT NULL",
      [input.operationId, input.leaseToken, input.receiptId, input.processGeneration],
    );
    return result.rowCount === 1;
  }

  /** Ready requires a fresh authenticated heartbeat for the same process generation. */
  async markReady(input: {
    operationId: string; leaseToken: string; heartbeatMaxAgeSeconds?: number;
  }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken)) {
      throw new TypeError("Invalid process bootstrap completion.");
    }
    const maxAge = input.heartbeatMaxAgeSeconds ?? 30;
    if (!Number.isSafeInteger(maxAge) || maxAge < 5 || maxAge > 3600) {
      throw new TypeError("Heartbeat freshness bound is invalid.");
    }
    const result = await this.pool.query(
      "UPDATE server_process_bootstrap_operations AS operation SET status = 'ready', ready_at = clock_timestamp(), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE operation.operation_id = $1::uuid AND operation.locked_by = $2::uuid " +
      "AND operation.locked_until > clock_timestamp() AND operation.status = 'start_requested' " +
      "AND operation.secret_delivery_receipt IS NOT NULL AND operation.start_receipt IS NOT NULL " +
      "AND EXISTS (SELECT 1 FROM server_instances AS server WHERE server.server_instance_id = operation.server_instance_id " +
      "AND server.process_generation = operation.process_generation " +
      "AND server.status IN ('ready', 'allocated', 'in_match', 'draining') " +
      "AND server.last_heartbeat_at >= clock_timestamp() - ($3 * INTERVAL '1 second') " +
      "AND NOT EXISTS (SELECT 1 FROM provider_operations AS termination " +
      "WHERE termination.server_instance_id = server.server_instance_id AND termination.operation_type = 'terminate_server'))",
      [input.operationId, input.leaseToken, maxAge],
    );
    return result.rowCount === 1;
  }

  async defer(input: { operationId: string; leaseToken: string; delaySeconds: number }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) ||
        !Number.isSafeInteger(input.delaySeconds) || input.delaySeconds < 1 || input.delaySeconds > 3600) {
      throw new TypeError("Invalid process bootstrap defer request.");
    }
    const result = await this.pool.query(
      "UPDATE server_process_bootstrap_operations SET available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status IN ('pending', 'secrets_delivered', 'start_requested')",
      [input.operationId, input.leaseToken, input.delaySeconds],
    );
    return result.rowCount === 1;
  }

  async fail(input: {
    operationId: string; leaseToken: string; errorCode: string; retryable: boolean;
    retryDelaySeconds: number; maxAttempts?: number;
  }): Promise<"retry_scheduled" | "dead_letter" | "lease_lost"> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) ||
        !/^[a-z0-9_]{1,64}$/.test(input.errorCode) ||
        !Number.isSafeInteger(input.retryDelaySeconds) || input.retryDelaySeconds < 1 || input.retryDelaySeconds > 3600) {
      throw new TypeError("Invalid process bootstrap failure.");
    }
    const maxAttempts = input.maxAttempts ?? 12;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new TypeError("Process bootstrap maxAttempts must be from 1 to 100.");
    }
    const result = await this.pool.query<{ status: "dead_letter" | "pending" | "secrets_delivered" | "start_requested" }>(
      "UPDATE server_process_bootstrap_operations SET status = CASE WHEN $5::boolean = false OR failure_attempts + 1 >= $4 " +
      "THEN 'dead_letter' ELSE status END, failure_attempts = failure_attempts + 1, " +
      "available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
      "last_error_code = $6, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status IN ('pending', 'secrets_delivered', 'start_requested') RETURNING status",
      [input.operationId, input.leaseToken, input.retryDelaySeconds, maxAttempts, input.retryable, input.errorCode],
    );
    const status = result.rows[0]?.status;
    if (!status) return "lease_lost";
    return status === "dead_letter" ? "dead_letter" : "retry_scheduled";
  }

  async retryDeadLetter(operationId: string): Promise<"requeued" | "not_found" | "not_dead_letter" | "server_not_active"> {
    if (!UUID.test(operationId)) throw new TypeError("Invalid process bootstrap operation ID.");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Use the same server-first lock order as markTerminated. This makes
      // retry and termination mutually exclusive across the state transition.
      const identity = await client.query<{ server_instance_id: string }>(
        "SELECT server_instance_id FROM server_process_bootstrap_operations WHERE operation_id = $1::uuid",
        [operationId],
      );
      const serverInstanceId = identity.rows[0]?.server_instance_id;
      if (!serverInstanceId) {
        await client.query("COMMIT");
        return "not_found";
      }
      const server = await client.query<{ status: string; process_generation: string }>(
        "SELECT status, process_generation FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId],
      );
      const current = server.rows[0];
      const termination = await client.query(
        "SELECT 1 FROM provider_operations WHERE server_instance_id = $1::uuid " +
        "AND operation_type = 'terminate_server' LIMIT 1",
        [serverInstanceId],
      );
      if (!current || current.status === "terminated" || current.status === "draining" ||
          termination.rows.length > 0) {
        await client.query("COMMIT");
        return "server_not_active";
      }
      const updated = await client.query(
        "UPDATE server_process_bootstrap_operations SET status = CASE " +
        "WHEN start_receipt IS NOT NULL THEN 'start_requested' " +
        "WHEN secret_delivery_receipt IS NOT NULL THEN 'secrets_delivered' ELSE 'pending' END, " +
        "attempts = 0, failure_attempts = 0, available_at = clock_timestamp(), last_error_code = NULL, updated_at = clock_timestamp() " +
        "WHERE operation_id = $1::uuid AND server_instance_id = $2::uuid " +
        "AND process_generation = $3 AND status = 'dead_letter'",
        [operationId, serverInstanceId, current.process_generation],
      );
      if (updated.rowCount === 1) {
        await client.query("COMMIT");
        return "requeued";
      }
      const existing = await client.query(
        "SELECT 1 FROM server_process_bootstrap_operations WHERE operation_id = $1::uuid",
        [operationId],
      );
      await client.query("COMMIT");
      return existing.rowCount === 0 ? "not_found" : "not_dead_letter";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
