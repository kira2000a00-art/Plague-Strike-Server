import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export type ProvisioningPhase = "pending" | "resource_created" | "registration_pending" | "completed" | "dead_letter" | "cancelled";

export interface ProvisioningSpec {
  region: "europe" | "north_america" | "south_america" | "asia" | "oceania" | "middle_east" | "africa";
  buildId: string;
  gamePort: number;
  maxPlayers: number;
  machineType: string;
  imageId: string;
}

export interface ProviderProvisioningIntent {
  operationId: string;
  idempotencyKey: string;
  spec: ProvisioningSpec;
}

export interface ClaimedProvisioningOperation extends ProviderProvisioningIntent {
  phase: "pending" | "resource_created" | "registration_pending";
  providerServerId: string | null;
  providerMetadata: Record<string, string> | null;
  registrationRequestId: string | null;
  serverInstanceId: string | null;
  attempt: number;
  leaseToken: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REGIONS = new Set(["europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa"]);
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;

function validateSpec(spec: ProvisioningSpec): void {
  if (!spec || typeof spec !== "object" || !REGIONS.has(spec.region) ||
      typeof spec.buildId !== "string" || !/^[A-Za-z0-9._+-]{1,128}$/.test(spec.buildId) ||
      !Number.isSafeInteger(spec.gamePort) || spec.gamePort < 1 || spec.gamePort > 65535 ||
      !Number.isSafeInteger(spec.maxPlayers) || spec.maxPlayers < 1 || spec.maxPlayers > 256 ||
      typeof spec.machineType !== "string" || !IDENTIFIER.test(spec.machineType) ||
      typeof spec.imageId !== "string" || !IDENTIFIER.test(spec.imageId)) {
    throw new TypeError("Invalid provider provisioning specification.");
  }
}

function validateClaimBounds(limit: number, leaseSeconds: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 900) {
    throw new TypeError("Provider provisioning claim bounds are invalid.");
  }
}

/** Durable intent store. Provider calls must only happen after createIntent commits. */
export class PostgresProviderProvisioningStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async createIntent(input: { idempotencyKey: string; spec: ProvisioningSpec }): Promise<
    { status: "created" | "existing"; intent: ProviderProvisioningIntent } | { status: "conflict" }
  > {
    if (!UUID.test(input.idempotencyKey)) throw new TypeError("idempotencyKey must be a UUID.");
    validateSpec(input.spec);
    const operationId = randomUUID();
    const inserted = await this.pool.query(
      "INSERT INTO provider_provisioning_operations " +
      "(operation_id, idempotency_key, immutable_spec, region, build_id, game_port, max_players) " +
      "VALUES ($1::uuid, $2::uuid, $3::jsonb, $4, $5, $6, $7) " +
      "ON CONFLICT (idempotency_key) DO NOTHING RETURNING operation_id",
      [operationId, input.idempotencyKey, JSON.stringify(input.spec), input.spec.region,
        input.spec.buildId, input.spec.gamePort, input.spec.maxPlayers],
    );
    if (inserted.rowCount === 1) {
      return { status: "created", intent: { operationId, idempotencyKey: input.idempotencyKey, spec: input.spec } };
    }
    const existing = await this.pool.query<{ operation_id: string; immutable_spec: ProvisioningSpec }>(
      "SELECT operation_id, immutable_spec FROM provider_provisioning_operations WHERE idempotency_key = $1::uuid",
      [input.idempotencyKey],
    );
    const row = existing.rows[0];
    if (!row || row.immutable_spec.region !== input.spec.region || row.immutable_spec.buildId !== input.spec.buildId ||
        row.immutable_spec.gamePort !== input.spec.gamePort || row.immutable_spec.maxPlayers !== input.spec.maxPlayers ||
        row.immutable_spec.machineType !== input.spec.machineType || row.immutable_spec.imageId !== input.spec.imageId) {
      return { status: "conflict" };
    }
    return {
      status: "existing",
      intent: { operationId: row.operation_id, idempotencyKey: input.idempotencyKey, spec: row.immutable_spec },
    };
  }

  async claim(options: { workerId: string; limit?: number; leaseSeconds?: number; operationId?: string }): Promise<ClaimedProvisioningOperation[]> {
    if (!UUID.test(options.workerId)) throw new TypeError("workerId must be a UUID.");
    if (options.operationId !== undefined && !UUID.test(options.operationId)) throw new TypeError("operationId must be a UUID.");
    const limit = options.limit ?? 5;
    const leaseSeconds = options.leaseSeconds ?? 120;
    validateClaimBounds(limit, leaseSeconds);
    const result = await this.pool.query<{
      operation_id: string; idempotency_key: string; immutable_spec: ProvisioningSpec;
      status: "pending" | "resource_created" | "registration_pending";
      provider_server_id: string | null; provider_metadata: Record<string, string> | null;
      registration_request_id: string | null; server_instance_id: string | null;
      failure_attempts: number; locked_by: string;
    }>(
      "WITH candidates AS (" +
      " SELECT operation_id FROM provider_provisioning_operations " +
      " WHERE status IN ('pending', 'resource_created', 'registration_pending') " +
      " AND available_at <= clock_timestamp() " +
      " AND (locked_until IS NULL OR locked_until <= clock_timestamp()) " +
      " AND ($4::uuid IS NULL OR operation_id = $4::uuid) " +
      " ORDER BY available_at, created_at LIMIT $1 FOR UPDATE SKIP LOCKED" +
      ") UPDATE provider_provisioning_operations AS operation SET attempts = operation.attempts + 1, " +
      " worker_id = $3::uuid, locked_by = gen_random_uuid(), " +
      " locked_until = clock_timestamp() + ($2 * INTERVAL '1 second'), updated_at = clock_timestamp() " +
      " FROM candidates WHERE operation.operation_id = candidates.operation_id " +
      " RETURNING operation.operation_id, operation.idempotency_key, operation.immutable_spec, operation.status, " +
      " operation.provider_server_id, operation.provider_metadata, operation.registration_request_id, " +
      " operation.server_instance_id, operation.failure_attempts, operation.locked_by",
      [limit, leaseSeconds, options.workerId, options.operationId ?? null],
    );
    return result.rows.map(row => ({
      operationId: row.operation_id,
      idempotencyKey: row.idempotency_key,
      spec: row.immutable_spec,
      phase: row.status,
      providerServerId: row.provider_server_id,
      providerMetadata: row.provider_metadata,
      registrationRequestId: row.registration_request_id,
      serverInstanceId: row.server_instance_id,
      attempt: row.failure_attempts + 1,
      leaseToken: row.locked_by,
    }));
  }

  async markResourceMayExist(input: { operationId: string; leaseToken: string }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken)) {
      throw new TypeError("Invalid provider create reservation.");
    }
    const result = await this.pool.query(
      "UPDATE provider_provisioning_operations SET resource_may_exist = TRUE, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status = 'pending'",
      [input.operationId, input.leaseToken],
    );
    return result.rowCount === 1;
  }

  async recordResource(input: {
    operationId: string; leaseToken: string; providerServerId: string; providerMetadata: Record<string, string>;
  }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) ||
        typeof input.providerServerId !== "string" || !IDENTIFIER.test(input.providerServerId) ||
        !input.providerMetadata || typeof input.providerMetadata !== "object" || Array.isArray(input.providerMetadata) ||
        Object.keys(input.providerMetadata).length > 20 ||
        Object.entries(input.providerMetadata).some(([key, value]) =>
          !/^[a-z0-9_.-]{1,64}$/.test(key) || typeof value !== "string" || value.length > 256) ||
        input.providerMetadata.psz_operation_id !== input.operationId ||
        input.providerMetadata.psz_managed_by !== "plague-strike") {
      throw new TypeError("Invalid provider resource result.");
    }
    const result = await this.pool.query(
      "UPDATE provider_provisioning_operations SET status = 'resource_created', resource_may_exist = TRUE, provider_server_id = $3, " +
      "provider_metadata = $4::jsonb, worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
      "last_error_code = NULL, available_at = clock_timestamp(), updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status IN ('pending', 'resource_created') AND (provider_server_id IS NULL OR provider_server_id = $3)",
      [input.operationId, input.leaseToken, input.providerServerId, JSON.stringify(input.providerMetadata)],
    );
    return result.rowCount === 1;
  }

  async recordRegistration(input: {
    operationId: string; leaseToken: string; registrationRequestId: string;
  }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) || !UUID.test(input.registrationRequestId)) {
      throw new TypeError("Invalid registration handoff.");
    }
    const result = await this.pool.query(
      "UPDATE provider_provisioning_operations SET status = 'registration_pending', registration_request_id = $3::uuid, " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = NULL, " +
      "available_at = clock_timestamp(), updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status IN ('resource_created', 'registration_pending') " +
      "AND (registration_request_id IS NULL OR registration_request_id = $3::uuid) " +
      "AND EXISTS (SELECT 1 FROM server_registration_outbox AS registration " +
      "WHERE registration.registration_request_id = $3::uuid " +
      "AND registration.provider_server_id = provider_provisioning_operations.provider_server_id)",
      [input.operationId, input.leaseToken, input.registrationRequestId],
    );
    return result.rowCount === 1;
  }

  async complete(input: {
    operationId: string; leaseToken: string; serverInstanceId: string;
  }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) || !UUID.test(input.serverInstanceId)) {
      throw new TypeError("Invalid provisioning completion.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const server = await client.query<{ status: string; provider_server_id: string }>(
        "SELECT status, provider_server_id FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [input.serverInstanceId],
      );
      const current = server.rows[0];
      if (!current || current.status === "draining" || current.status === "terminated") {
        await client.query("COMMIT");
        return false;
      }
      const result = await client.query(
        "UPDATE provider_provisioning_operations SET status = 'completed', server_instance_id = $3::uuid, " +
        "completed_at = clock_timestamp(), worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
        "last_error_code = NULL, updated_at = clock_timestamp() " +
        "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
        "AND status = 'registration_pending' AND registration_request_id IS NOT NULL " +
        "AND provider_server_id = $4 AND (server_instance_id IS NULL OR server_instance_id = $3::uuid) " +
        "AND EXISTS (SELECT 1 FROM server_registration_outbox AS registration " +
        "WHERE registration.registration_request_id = provider_provisioning_operations.registration_request_id " +
        "AND registration.provider_server_id = $4 AND registration.server_instance_id = $3::uuid " +
        "AND registration.status = 'completed')",
        [input.operationId, input.leaseToken, input.serverInstanceId, current.provider_server_id],
      );
      await client.query("COMMIT");
      return result.rowCount === 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async defer(input: { operationId: string; leaseToken: string; delaySeconds: number }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken) ||
        !Number.isSafeInteger(input.delaySeconds) || input.delaySeconds < 1 || input.delaySeconds > 3600) {
      throw new TypeError("Invalid provisioning defer request.");
    }
    const result = await this.pool.query(
      "UPDATE provider_provisioning_operations SET available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status IN ('pending', 'resource_created', 'registration_pending')",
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
      throw new TypeError("Invalid provisioning failure.");
    }
    const maxAttempts = input.maxAttempts ?? 12;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new TypeError("maxAttempts must be from 1 to 100.");
    }
    const result = await this.pool.query<{ status: "dead_letter" | "pending" | "resource_created" | "registration_pending" }>(
      "UPDATE provider_provisioning_operations SET status = CASE WHEN $5::boolean = false OR failure_attempts + 1 >= $4 " +
      "THEN 'dead_letter' ELSE status END, failure_attempts = failure_attempts + 1, " +
      "available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL, last_error_code = $6, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status IN ('pending', 'resource_created', 'registration_pending') RETURNING status",
      [input.operationId, input.leaseToken, input.retryDelaySeconds, maxAttempts, input.retryable, input.errorCode],
    );
    const status = result.rows[0]?.status;
    if (!status) return "lease_lost";
    return status === "dead_letter" ? "dead_letter" : "retry_scheduled";
  }


  async getDeadLetterSummary(): Promise<{
    deadLetter: number;
    resourceMayExist: number;
    oldestAgeSeconds: number | null;
  }> {
    const result = await this.pool.query<{
      dead_letter: number;
      resource_may_exist: number;
      oldest_age_seconds: number | null;
    }>(
      "SELECT COUNT(*)::int AS dead_letter, " +
      "COUNT(*) FILTER (WHERE resource_may_exist)::int AS resource_may_exist, " +
      "EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at)))::int AS oldest_age_seconds " +
      "FROM provider_provisioning_operations WHERE status = 'dead_letter'",
    );
    const row = result.rows[0];
    return {
      deadLetter: row?.dead_letter ?? 0,
      resourceMayExist: row?.resource_may_exist ?? 0,
      oldestAgeSeconds: row?.oldest_age_seconds ?? null,
    };
  }

  async listDeadLetters(limit = 50): Promise<Array<{
    operationId: string;
    region: string;
    buildId: string;
    providerServerId: string | null;
    resourceMayExist: boolean;
    attempts: number;
    failureAttempts: number;
    lastErrorCode: string | null;
    createdAt: string;
    updatedAt: string;
  }>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("Dead-letter list limit must be from 1 to 100.");
    }
    const result = await this.pool.query<{
      operation_id: string;
      region: string;
      build_id: string;
      provider_server_id: string | null;
      resource_may_exist: boolean;
      attempts: number;
      failure_attempts: number;
      last_error_code: string | null;
      created_at: Date;
      updated_at: Date;
    }>(
      "SELECT operation_id, region, build_id, provider_server_id, resource_may_exist, " +
      "attempts, failure_attempts, last_error_code, created_at, updated_at " +
      "FROM provider_provisioning_operations WHERE status = 'dead_letter' " +
      "ORDER BY updated_at ASC, operation_id ASC LIMIT $1",
      [limit],
    );
    return result.rows.map(row => ({
      operationId: row.operation_id,
      region: row.region,
      buildId: row.build_id,
      providerServerId: row.provider_server_id,
      resourceMayExist: row.resource_may_exist,
      attempts: row.attempts,
      failureAttempts: row.failure_attempts,
      lastErrorCode: row.last_error_code,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));
  }

  async retryDeadLetter(operationId: string, actorPrincipalId: string): Promise<"requeued" | "not_found" | "not_dead_letter" | "server_unavailable"> {
    if (!UUID.test(operationId) || typeof actorPrincipalId !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(actorPrincipalId)) {
      throw new TypeError("Invalid provisioning retry audit identity.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const operation = await client.query<{ provider_server_id: string | null }>(
        "SELECT provider_server_id FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
        [operationId],
      );
      let outcome: "requeued" | "not_found" | "not_dead_letter" | "server_unavailable";
      if (operation.rowCount === 0) {
        outcome = "not_found";
      } else {
        const providerServerId = operation.rows[0]?.provider_server_id;
        if (providerServerId) {
          const server = await client.query<{ status: string }>(
            "SELECT status FROM server_instances WHERE provider_server_id = $1 FOR UPDATE",
            [providerServerId],
          );
          if (server.rows[0]?.status === "draining" || server.rows[0]?.status === "terminated") {
            outcome = "server_unavailable";
          } else {
            outcome = await this.requeueDeadLetter(client, operationId);
          }
        } else {
          outcome = await this.requeueDeadLetter(client, operationId);
        }
      }
      await client.query(
        "INSERT INTO provider_provisioning_operator_audit " +
        "(operation_id, actor_principal_id, action, outcome) VALUES ($1::uuid, $2, 'retry_dead_letter', $3)",
        [operationId, actorPrincipalId, outcome],
      );
      await client.query("COMMIT");
      return outcome;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async requeueDeadLetter(
    client: { query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null; rows: unknown[] }> },
    operationId: string,
  ): Promise<"requeued" | "not_dead_letter"> {
    const result = await client.query(
      "UPDATE provider_provisioning_operations SET status = CASE WHEN provider_server_id IS NULL " +
      "THEN 'pending' ELSE CASE WHEN registration_request_id IS NULL THEN 'resource_created' ELSE 'registration_pending' END END, " +
      "attempts = 0, failure_attempts = 0, available_at = clock_timestamp(), last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND status = 'dead_letter'",
      [operationId],
    );
    return result.rowCount === 1 ? "requeued" : "not_dead_letter";
  }

  static createWorkerId(): string { return randomUUID(); }
}
