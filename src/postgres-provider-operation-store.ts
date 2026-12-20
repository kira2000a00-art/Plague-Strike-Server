import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export type ProviderOperationType = "terminate_server";
export type ProviderOperationStatus = "pending" | "processing" | "completed" | "dead_letter";

export interface ClaimedProviderOperation {
  operationId: string;
  serverInstanceId: string;
  providerServerId: string;
  operationType: ProviderOperationType;
  attempt: number;
  leaseToken: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

function validBounds(limit: number, leaseSeconds: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 900) {
    throw new TypeError("Provider operation claim bounds are invalid.");
  }
}

/** Durable, provider-neutral queue. It never stores provider credentials or raw error text. */
export class PostgresProviderOperationStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async claim(options: { workerId: string; limit?: number; leaseSeconds?: number }): Promise<ClaimedProviderOperation[]> {
    const workerId = options.workerId;
    const limit = options.limit ?? 10;
    const leaseSeconds = options.leaseSeconds ?? 60;
    if (typeof workerId !== "string" || !UUID.test(workerId)) throw new TypeError("workerId must be a UUID.");
    validBounds(limit, leaseSeconds);
    const result = await this.pool.query<{
      operation_id: string;
      server_instance_id: string;
      provider_server_id: string;
      operation_type: ProviderOperationType;
      attempts: number;
      locked_by: string;
    }>(
      "WITH candidates AS (" +
      " SELECT operation_id FROM provider_operations " +
      " WHERE (status = 'pending' AND available_at <= clock_timestamp()) " +
      " OR (status = 'processing' AND locked_until <= clock_timestamp()) " +
      " ORDER BY CASE WHEN status = 'processing' THEN locked_until ELSE available_at END, created_at " +
      " LIMIT $1 FOR UPDATE SKIP LOCKED" +
      ") UPDATE provider_operations AS operation SET status = 'processing', " +
      " attempts = operation.attempts + 1, worker_id = $3::uuid, locked_by = gen_random_uuid(), " +
      " locked_until = clock_timestamp() + ($2 * INTERVAL '1 second'), " +
      " updated_at = clock_timestamp() FROM candidates " +
      " WHERE operation.operation_id = candidates.operation_id " +
      " RETURNING operation.operation_id, operation.server_instance_id, operation.provider_server_id, " +
      " operation.operation_type, operation.attempts, operation.locked_by",
      [limit, leaseSeconds, workerId],
    );
    return result.rows.map(row => ({
      operationId: row.operation_id,
      serverInstanceId: row.server_instance_id,
      providerServerId: row.provider_server_id,
      operationType: row.operation_type,
      attempt: row.attempts,
      leaseToken: row.locked_by,
    }));
  }

  async complete(operationId: string, leaseToken: string): Promise<boolean> {
    if (!UUID.test(operationId) || !UUID.test(leaseToken)) throw new TypeError("Invalid provider operation lease.");
    const result = await this.pool.query(
      "UPDATE provider_operations SET status = 'completed', completed_at = clock_timestamp(), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND status = 'processing' AND locked_by = $2::uuid " +
      "AND locked_until > clock_timestamp()",
      [operationId, leaseToken],
    );
    return result.rowCount === 1;
  }

  /** Releases a lease after an intentional worker shutdown without consuming a retry attempt. */
  async release(operationId: string, leaseToken: string): Promise<boolean> {
    if (!UUID.test(operationId) || !UUID.test(leaseToken)) throw new TypeError("Invalid provider operation lease.");
    const result = await this.pool.query(
      "UPDATE provider_operations SET status = 'pending', attempts = GREATEST(attempts - 1, 0), available_at = clock_timestamp(), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND status = 'processing' AND locked_by = $2::uuid " +
      "AND locked_until > clock_timestamp()",
      [operationId, leaseToken],
    );
    return result.rowCount === 1;
  }

  async fail(input: {
    operationId: string;
    leaseToken: string;
    errorCode: string;
    retryDelaySeconds: number;
    maxAttempts?: number;
  }): Promise<"retry_scheduled" | "dead_letter" | "lease_lost"> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) ||
        typeof input.errorCode !== "string" || !ERROR_CODE.test(input.errorCode) ||
        !Number.isSafeInteger(input.retryDelaySeconds) || input.retryDelaySeconds < 1 ||
        input.retryDelaySeconds > 3600) {
      throw new TypeError("Invalid provider operation failure.");
    }
    const maxAttempts = input.maxAttempts ?? 12;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new TypeError("maxAttempts must be from 1 to 100.");
    }
    const result = await this.pool.query<{ status: "pending" | "dead_letter" }>(
      "UPDATE provider_operations SET " +
      "status = CASE WHEN attempts >= $4 THEN 'dead_letter' ELSE 'pending' END, " +
      "available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = $5, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND status = 'processing' AND locked_by = $2::uuid " +
      "AND locked_until > clock_timestamp() RETURNING status",
      [input.operationId, input.leaseToken, input.retryDelaySeconds, maxAttempts, input.errorCode],
    );
    const status = result.rows[0]?.status;
    if (!status) return "lease_lost";
    return status === "dead_letter" ? "dead_letter" : "retry_scheduled";
  }

  async getSummary(): Promise<{
    pending: number;
    processing: number;
    completed: number;
    deadLetter: number;
    expiredLeases: number;
    oldestPendingAgeSeconds: number | null;
  }> {
    const result = await this.pool.query<{
      pending: number;
      processing: number;
      completed: number;
      dead_letter: number;
      expired_leases: number;
      oldest_pending_age_seconds: number | null;
    }>(
      "SELECT " +
      "COUNT(*) FILTER (WHERE status = 'pending')::int AS pending, " +
      "COUNT(*) FILTER (WHERE status = 'processing')::int AS processing, " +
      "COUNT(*) FILTER (WHERE status = 'completed')::int AS completed, " +
      "COUNT(*) FILTER (WHERE status = 'dead_letter')::int AS dead_letter, " +
      "COUNT(*) FILTER (WHERE status = 'processing' AND locked_until <= clock_timestamp())::int AS expired_leases, " +
      "EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at) FILTER (WHERE status = 'pending')))::int AS oldest_pending_age_seconds " +
      "FROM provider_operations",
    );
    const row = result.rows[0];
    return {
      pending: row?.pending ?? 0,
      processing: row?.processing ?? 0,
      completed: row?.completed ?? 0,
      deadLetter: row?.dead_letter ?? 0,
      expiredLeases: row?.expired_leases ?? 0,
      oldestPendingAgeSeconds: row?.oldest_pending_age_seconds ?? null,
    };
  }

  async retryDeadLetter(operationId: string): Promise<"requeued" | "not_found" | "not_dead_letter"> {
    if (!UUID.test(operationId)) throw new TypeError("Invalid provider operation ID.");
    const result = await this.pool.query(
      "UPDATE provider_operations SET status = 'pending', attempts = 0, available_at = clock_timestamp(), " +
      "last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND status = 'dead_letter'",
      [operationId],
    );
    if (result.rowCount === 1) return "requeued";
    const existing = await this.pool.query(
      "SELECT 1 FROM provider_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    return existing.rowCount === 0 ? "not_found" : "not_dead_letter";
  }

  static createWorkerId(): string {
    return randomUUID();
  }
}
