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

  async claim(options: { workerId: string; limit?: number; leaseSeconds?: number; operationId?: string; maxAttempts?: number }): Promise<ClaimedProvisioningOperation[]> {
    if (!UUID.test(options.workerId)) throw new TypeError("workerId must be a UUID.");
    if (options.operationId !== undefined && !UUID.test(options.operationId)) throw new TypeError("operationId must be a UUID.");
    const limit = options.limit ?? 5;
    const leaseSeconds = options.leaseSeconds ?? 120;
    const maxAttempts = options.maxAttempts ?? 12;
    validateClaimBounds(limit, leaseSeconds);
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new TypeError("maxAttempts must be from 1 to 100.");
    }

    // A worker may disappear without calling fail(). Count the expired lease as
    // one failed attempt and terminally quarantine it once the retry budget is spent.
    // Keep provider identity and resource_may_exist intact for operator reconciliation.
    await this.pool.query(
      "UPDATE provider_provisioning_operations SET status = 'dead_letter', " +
      " failure_attempts = failure_attempts + CASE WHEN locked_until IS NOT NULL " +
      " AND locked_until <= clock_timestamp() THEN 1 ELSE 0 END, " +
      " worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
      " last_error_code = CASE WHEN locked_until IS NOT NULL " +
      " THEN 'provisioning_lease_expired' ELSE 'provisioning_attempt_limit_reached' END, " +
      " updated_at = clock_timestamp() " +
      "WHERE status IN ('pending', 'resource_created', 'registration_pending') " +
      " AND available_at <= clock_timestamp() " +
      " AND ((locked_until IS NOT NULL AND locked_until <= clock_timestamp() AND failure_attempts + 1 >= $1) " +
      " OR (locked_until IS NULL AND failure_attempts >= $1)) " +
      " AND ($2::uuid IS NULL OR operation_id = $2::uuid)",
      [maxAttempts, options.operationId ?? null],
    );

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
      " AND failure_attempts < $5 " +
      " AND ($4::uuid IS NULL OR operation_id = $4::uuid) " +
      " ORDER BY available_at, created_at LIMIT $1 FOR UPDATE SKIP LOCKED" +
      ") UPDATE provider_provisioning_operations AS operation SET attempts = operation.attempts + 1, " +
      " failure_attempts = operation.failure_attempts + CASE WHEN operation.locked_until IS NOT NULL " +
      " AND operation.locked_until <= clock_timestamp() THEN 1 ELSE 0 END, " +
      " worker_id = $3::uuid, locked_by = gen_random_uuid(), " +
      " locked_until = clock_timestamp() + ($2 * INTERVAL '1 second'), updated_at = clock_timestamp() " +
      " FROM candidates WHERE operation.operation_id = candidates.operation_id " +
      " RETURNING operation.operation_id, operation.idempotency_key, operation.immutable_spec, operation.status, " +
      " operation.provider_server_id, operation.provider_metadata, operation.registration_request_id, " +
      " operation.server_instance_id, operation.failure_attempts, operation.locked_by",
      [limit, leaseSeconds, options.workerId, options.operationId ?? null, maxAttempts],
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

  async ownsLease(input: { operationId: string; leaseToken: string }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken)) {
      throw new TypeError("Invalid provisioning lease check.");
    }
    const result = await this.pool.query<{ owned: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM provider_provisioning_operations " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid " +
      "AND locked_until > clock_timestamp() " +
      "AND status IN ('pending', 'resource_created', 'registration_pending')) AS owned",
      [input.operationId, input.leaseToken],
    );
    return result.rows[0]?.owned === true;
  }

  /** Persist possible external creation before lookup/create; the flag is intentionally monotonic. */
  async markResourceMayExist(input: { operationId: string; leaseToken: string }): Promise<boolean> {
    if (!UUID.test(input.operationId) || !UUID.test(input.leaseToken)) {
      throw new TypeError("Invalid provider create attempt lease.");
    }
    const result = await this.pool.query(
      "UPDATE provider_provisioning_operations SET resource_may_exist = TRUE, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status = 'pending' AND provider_server_id IS NULL",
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
      "UPDATE provider_provisioning_operations SET status = 'resource_created', provider_server_id = $3, " +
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
    const result = await this.pool.query(
      "UPDATE provider_provisioning_operations SET status = 'completed', server_instance_id = $3::uuid, " +
      "completed_at = clock_timestamp(), worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
      "last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid AND locked_by = $2::uuid AND locked_until > clock_timestamp() " +
      "AND status = 'registration_pending' AND registration_request_id IS NOT NULL AND provider_server_id IS NOT NULL " +
      "AND (server_instance_id IS NULL OR server_instance_id = $3::uuid) " +
      "AND EXISTS (SELECT 1 FROM server_registration_outbox AS registration " +
      "WHERE registration.registration_request_id = provider_provisioning_operations.registration_request_id " +
      "AND registration.server_instance_id = $3::uuid)",
      [input.operationId, input.leaseToken, input.serverInstanceId],
    );
    return result.rowCount === 1;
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

  async retryDeadLetter(
    operationId: string,
    actorPrincipalId: string,
  ): Promise<"requeued" | "not_found" | "not_dead_letter" | "retry_limit_reached"> {
    if (!UUID.test(operationId)) throw new TypeError("Invalid provisioning operation ID.");
    if (typeof actorPrincipalId !== "string" || actorPrincipalId.length < 1 ||
        actorPrincipalId.length > 128 || /[\u0000-\u001f\u007f]/.test(actorPrincipalId)) {
      throw new TypeError("Invalid operator principal ID.");
    }

    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      const current = await client.query<{
        status: ProvisioningPhase;
        failure_attempts: number;
        manual_retry_count: number;
        provider_server_id: string | null;
        registration_request_id: string | null;
      }>(
        "SELECT status, failure_attempts, manual_retry_count, provider_server_id, registration_request_id " +
        "FROM provider_provisioning_operations WHERE operation_id = $1::uuid FOR UPDATE",
        [operationId],
      );
      const row = current.rows[0];
      let outcome: "requeued" | "not_found" | "not_dead_letter" | "retry_limit_reached";
      const failureAttemptsBefore = row?.failure_attempts ?? null;
      let manualRetryCountAfter: number | null = row?.manual_retry_count ?? null;
      const providerServerId = row?.provider_server_id ?? null;

      if (!row) {
        outcome = "not_found";
      } else if (row.status !== "dead_letter") {
        outcome = "not_dead_letter";
      } else if (row.manual_retry_count >= 3) {
        outcome = "retry_limit_reached";
      } else {
        const nextStatus = row.provider_server_id === null
          ? "pending"
          : row.registration_request_id === null ? "resource_created" : "registration_pending";
        const updated = await client.query<{ manual_retry_count: number }>(
          "UPDATE provider_provisioning_operations SET status = $2, failure_attempts = 0, " +
          "manual_retry_count = manual_retry_count + 1, available_at = clock_timestamp(), " +
          "last_error_code = NULL, updated_at = clock_timestamp() " +
          "WHERE operation_id = $1::uuid AND status = 'dead_letter' " +
          "RETURNING manual_retry_count",
          [operationId, nextStatus],
        );
        if (updated.rowCount !== 1) throw new Error("Provisioning operation changed while locked.");
        manualRetryCountAfter = updated.rows[0]!.manual_retry_count;
        outcome = "requeued";
      }

      await client.query(
        "INSERT INTO provider_provisioning_admin_audit " +
        "(operation_id, actor_principal_id, action, outcome, failure_attempts_before, " +
        "manual_retry_count_after, provider_server_id) " +
        "VALUES ($1::uuid, $2, 'retry_dead_letter', $3, $4, $5, $6)",
        [operationId, actorPrincipalId, outcome, failureAttemptsBefore, manualRetryCountAfter, providerServerId],
      );
      await client.query("COMMIT");
      return outcome;
    } catch (error) {
      await client.query("ROLLBACK").catch(rollbackError => {
        releaseError = rollbackError instanceof Error
          ? rollbackError
          : new Error("PostgreSQL transaction rollback failed.");
      });
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  static createWorkerId(): string { return randomUUID(); }
}
