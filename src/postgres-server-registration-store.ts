import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createAesGcmReservationTokenProtector } from "./reservation-token-protector.js";
import type { ReservationTokenProtector } from "./reservation-token-protector.js";
import type { DedicatedServerRegion, ProvisionDedicatedServerCommand } from "./dedicated-server-registry.js";

export interface ServerRegistrationInput {
  providerServerId: string;
  region: DedicatedServerRegion;
  buildId: string;
  gamePort: number;
  maxPlayers: number;
}

export interface ClaimedServerRegistration {
  registrationRequestId: string;
  providerServerId: string;
  region: DedicatedServerRegion;
  buildId: string;
  gamePort: number;
  maxPlayers: number;
  heartbeatTokenHash: string;
  admissionCredentialHash: string;
  attempt: number;
  leaseToken: string;
}

export interface ServerRegistrationSummary {
  pending: number;
  processing: number;
  completed: number;
  deadLetter: number;
  expiredLeases: number;
  oldestPendingAgeSeconds: number | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REGIONS = new Set<DedicatedServerRegion>(["europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa"]);
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,256}$/;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;

function validateInput(input: ServerRegistrationInput): void {
  if (!input || typeof input !== "object" ||
      typeof input.providerServerId !== "string" || !IDENTIFIER.test(input.providerServerId) ||
      !REGIONS.has(input.region) ||
      typeof input.buildId !== "string" || !/^[A-Za-z0-9._+-]{1,128}$/.test(input.buildId) ||
      !Number.isSafeInteger(input.gamePort) || input.gamePort < 1 || input.gamePort > 65535 ||
      !Number.isSafeInteger(input.maxPlayers) || input.maxPlayers < 1 || input.maxPlayers > 256) {
    throw new TypeError("Invalid server registration input.");
  }
}

function retryBounds(limit: number, leaseSeconds: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 900) {
    throw new TypeError("Server registration claim bounds are invalid.");
  }
}

/** Durable orchestrator queue. Registration secrets are AES-256-GCM encrypted at rest. */
export class PostgresServerRegistrationStore {
  private readonly protector?: ReservationTokenProtector;

  constructor(private readonly pool: Pool, encryptionKey?: Uint8Array) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
    if (encryptionKey) this.protector = createAesGcmReservationTokenProtector(encryptionKey);
  }

  private requireProtector(): ReservationTokenProtector {
    if (!this.protector) throw new Error("This registration-store operation requires the encryption key.");
    return this.protector;
  }

  async enqueue(input: ServerRegistrationInput): Promise<
    { status: "queued" | "existing"; command: ProvisionDedicatedServerCommand } | { status: "conflict" }
  > {
    validateInput(input);
    const registrationRequestId = randomUUID();
    const protector = this.requireProtector();
    const heartbeatToken = "pszsrv_" + randomBytes(32).toString("base64url");
    const admissionCredential = "pszproc_" + randomBytes(32).toString("base64url");
    const heartbeatHash = createHash("sha256").update(heartbeatToken, "utf8").digest("hex");
    const admissionHash = createHash("sha256").update(admissionCredential, "utf8").digest("hex");
    const command: ProvisionDedicatedServerCommand = {
      ...input,
      registrationRequestId,
      heartbeatTokenHash: heartbeatHash,
      admissionCredentialHash: admissionHash,
    };
    const heartbeatCiphertext = await protector.seal(
      heartbeatToken, `server-registration:${registrationRequestId}:heartbeat`,
    );
    const admissionCiphertext = await protector.seal(
      admissionCredential, `server-registration:${registrationRequestId}:admission`,
    );
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        "INSERT INTO server_registration_outbox " +
        "(registration_request_id, provider_server_id, region, build_id, game_port, max_players, heartbeat_token_ciphertext, admission_credential_ciphertext, heartbeat_token_hash, admission_credential_hash) " +
        "VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10) " +
        "ON CONFLICT (provider_server_id) DO NOTHING RETURNING registration_request_id",
        [registrationRequestId, input.providerServerId, input.region, input.buildId, input.gamePort,
          input.maxPlayers, heartbeatCiphertext, admissionCiphertext, heartbeatHash, admissionHash],
      );
      if (inserted.rowCount === 1) {
        await client.query("COMMIT");
        return { status: "queued", command };
      }
      const existing = await client.query<{
        registration_request_id: string; provider_server_id: string; region: DedicatedServerRegion;
        build_id: string; game_port: number; max_players: number;
        heartbeat_token_hash: string | null; admission_credential_hash: string | null;
      }>(
        "SELECT registration_request_id, provider_server_id, region, build_id, game_port, max_players, " +
        "heartbeat_token_hash, admission_credential_hash FROM server_registration_outbox " +
        "WHERE provider_server_id = $1 FOR UPDATE",
        [input.providerServerId],
      );
      const row = existing.rows[0];
      if (!row || row.region !== input.region || row.build_id !== input.buildId ||
          row.game_port !== input.gamePort || row.max_players !== input.maxPlayers) {
        await client.query("COMMIT");
        return { status: "conflict" };
      }
      if (!row.heartbeat_token_hash || !row.admission_credential_hash) {
        throw new Error("Existing registration requires the trusted secret-hash backfill before it can be replayed.");
      }
      const recovered: ProvisionDedicatedServerCommand = {
        registrationRequestId: row.registration_request_id,
        providerServerId: row.provider_server_id,
        region: row.region,
        buildId: row.build_id,
        gamePort: row.game_port,
        maxPlayers: row.max_players,
        heartbeatTokenHash: row.heartbeat_token_hash,
        admissionCredentialHash: row.admission_credential_hash,
      };
      await client.query("COMMIT");
      return { status: "existing", command: recovered };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async claim(options: { workerId: string; limit?: number; leaseSeconds?: number; registrationRequestId?: string }): Promise<ClaimedServerRegistration[]> {
    const limit = options.limit ?? 10;
    const leaseSeconds = options.leaseSeconds ?? 120;
    if (!UUID.test(options.workerId)) throw new TypeError("workerId must be a UUID.");
    if (options.registrationRequestId !== undefined && !UUID.test(options.registrationRequestId)) throw new TypeError("Invalid registration request ID.");
    retryBounds(limit, leaseSeconds);
    const result = await this.pool.query<{
      registration_request_id: string; provider_server_id: string; region: DedicatedServerRegion;
      build_id: string; game_port: number; max_players: number; heartbeat_token_hash: string | null;
      admission_credential_hash: string | null; attempts: number; locked_by: string;
    }>(
      "WITH candidates AS (" +
      " SELECT registration_request_id FROM server_registration_outbox " +
      " WHERE heartbeat_token_hash IS NOT NULL AND admission_credential_hash IS NOT NULL " +
      " AND ((status = 'pending' AND available_at <= clock_timestamp()) " +
      " OR (status = 'processing' AND locked_until <= clock_timestamp())) " +
      " AND ($4::uuid IS NULL OR registration_request_id = $4::uuid) " +
      " ORDER BY CASE WHEN status = 'processing' THEN locked_until ELSE available_at END, created_at " +
      " LIMIT $1 FOR UPDATE SKIP LOCKED" +
      ") UPDATE server_registration_outbox AS item SET status = 'processing', attempts = item.attempts + 1, " +
      " worker_id = $3::uuid, locked_by = gen_random_uuid(), locked_until = clock_timestamp() + ($2 * INTERVAL '1 second'), " +
      " updated_at = clock_timestamp() FROM candidates WHERE item.registration_request_id = candidates.registration_request_id " +
      " RETURNING item.registration_request_id, item.provider_server_id, item.region, item.build_id, item.game_port, " +
      " item.max_players, item.heartbeat_token_hash, item.admission_credential_hash, item.attempts, item.locked_by",
      [limit, leaseSeconds, options.workerId, options.registrationRequestId ?? null],
    );
    return result.rows.map(row => ({
      registrationRequestId: row.registration_request_id,
      providerServerId: row.provider_server_id,
      region: row.region,
      buildId: row.build_id,
      gamePort: row.game_port,
      maxPlayers: row.max_players,
      heartbeatTokenHash: row.heartbeat_token_hash ?? "",
      admissionCredentialHash: row.admission_credential_hash ?? "",
      attempt: row.attempts,
      leaseToken: row.locked_by,
    }));
  }

  async complete(registrationRequestId: string, leaseToken: string, serverInstanceId: string): Promise<boolean> {
    if (!UUID.test(registrationRequestId) || !UUID.test(leaseToken) || !UUID.test(serverInstanceId)) {
      throw new TypeError("Invalid server registration completion.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const server = await client.query<{ status: string; provider_server_id: string }>(
        "SELECT status, provider_server_id FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId],
      );
      const current = server.rows[0];
      if (!current || current.status === "draining" || current.status === "terminated") {
        await client.query("COMMIT");
        return false;
      }
      const result = await client.query(
        "UPDATE server_registration_outbox SET status = 'completed', server_instance_id = $3::uuid, " +
        "completed_at = clock_timestamp(), worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
        "last_error_code = NULL, updated_at = clock_timestamp() " +
        "WHERE registration_request_id = $1::uuid AND provider_server_id = $4 " +
        "AND status = 'processing' AND locked_by = $2::uuid AND locked_until > clock_timestamp()",
        [registrationRequestId, leaseToken, serverInstanceId, current.provider_server_id],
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

  async fail(input: {
    registrationRequestId: string; leaseToken: string; errorCode: string;
    retryable: boolean; retryDelaySeconds: number; maxAttempts?: number;
  }): Promise<"retry_scheduled" | "dead_letter" | "lease_lost"> {
    if (!UUID.test(input.registrationRequestId) || !UUID.test(input.leaseToken) ||
        typeof input.errorCode !== "string" || !ERROR_CODE.test(input.errorCode) || !Number.isSafeInteger(input.retryDelaySeconds) ||
        input.retryDelaySeconds < 1 || input.retryDelaySeconds > 3600) {
      throw new TypeError("Invalid server registration failure.");
    }
    const maxAttempts = input.maxAttempts ?? 12;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new TypeError("maxAttempts must be from 1 to 100.");
    }
    const result = await this.pool.query<{ status: "pending" | "dead_letter" }>(
      "UPDATE server_registration_outbox SET status = CASE WHEN $6::boolean = false OR attempts >= $4 THEN 'dead_letter' ELSE 'pending' END, " +
      "available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), worker_id = NULL, locked_by = NULL, locked_until = NULL, " +
      "last_error_code = $5, updated_at = clock_timestamp() " +
      "WHERE registration_request_id = $1::uuid AND status = 'processing' AND locked_by = $2::uuid " +
      "AND locked_until > clock_timestamp() RETURNING status",
      [input.registrationRequestId, input.leaseToken, input.retryDelaySeconds, maxAttempts, input.errorCode, input.retryable],
    );
    const status = result.rows[0]?.status;
    if (!status) return "lease_lost";
    return status === "dead_letter" ? "dead_letter" : "retry_scheduled";
  }

  async retryDeadLetter(registrationRequestId: string): Promise<"requeued" | "not_found" | "not_dead_letter" | "server_unavailable"> {
    if (!UUID.test(registrationRequestId)) throw new TypeError("Invalid registration request ID.");
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // The provider identity is immutable. Lock its server before touching
      // registration/provisioning rows to preserve the server-first lock order.
      const registration = await client.query<{ provider_server_id: string }>(
        "SELECT provider_server_id FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
        [registrationRequestId],
      );
      if (registration.rowCount === 0) {
        await client.query("COMMIT");
        return "not_found";
      }
      const providerServerId = registration.rows[0]!.provider_server_id;
      const server = await client.query<{ status: string }>(
        "SELECT status FROM server_instances WHERE provider_server_id = $1 FOR UPDATE",
        [providerServerId],
      );
      if (server.rows[0]?.status === "draining" || server.rows[0]?.status === "terminated") {
        await client.query("COMMIT");
        return "server_unavailable";
      }
      const linkedProvisioning = await client.query<{ status: string }>(
        "SELECT provisioning.status FROM provider_provisioning_operations AS provisioning " +
        "JOIN server_registration_outbox AS registration " +
        "ON registration.registration_request_id = provisioning.registration_request_id " +
        "AND registration.provider_server_id = provisioning.provider_server_id " +
        "WHERE registration.registration_request_id = $1::uuid",
        [registrationRequestId],
      );
      if (linkedProvisioning.rows[0] &&
          linkedProvisioning.rows[0].status !== "registration_pending" &&
          linkedProvisioning.rows[0].status !== "completed") {
        await client.query("COMMIT");
        return "server_unavailable";
      }
      const updated = await client.query(
        "UPDATE server_registration_outbox SET status = 'pending', attempts = 0, available_at = clock_timestamp(), " +
        "last_error_code = NULL, updated_at = clock_timestamp() " +
        "WHERE registration_request_id = $1::uuid AND status = 'dead_letter'",
        [registrationRequestId],
      );
      if (updated.rowCount === 1) {
        await client.query("COMMIT");
        return "requeued";
      }
      const existing = await client.query(
        "SELECT 1 FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
        [registrationRequestId],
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

  /**
   * Returns credentials only to the trusted process-bootstrap worker after
   * registration has completed and only for the exact active server generation.
   * Never expose this result through an HTTP response or log it.
   */
  /**
   * One-time, resumable backfill for rows created before both digest columns
   * were populated. Run only from a trusted maintenance process with the
   * encryption key and a role allowed to read ciphertext and update hashes.
   * Existing non-null digests are verified, never silently overwritten.
   */
  async backfillSecretHashes(batchSize = 100): Promise<number> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) {
      throw new TypeError("Secret hash backfill batch size must be from 1 to 500.");
    }
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      const selected = await client.query<{
        registration_request_id: string;
        heartbeat_token_ciphertext: string;
        admission_credential_ciphertext: string;
        heartbeat_token_hash: string | null;
        admission_credential_hash: string | null;
      }>(
        "SELECT registration_request_id, heartbeat_token_ciphertext, admission_credential_ciphertext, " +
        "heartbeat_token_hash, admission_credential_hash FROM server_registration_outbox " +
        "WHERE heartbeat_token_hash IS NULL OR admission_credential_hash IS NULL " +
        "ORDER BY created_at, registration_request_id LIMIT $1 FOR UPDATE SKIP LOCKED",
        [batchSize],
      );
      for (const row of selected.rows) {
        const protector = this.requireProtector();
        const heartbeatToken = await protector.open(
          row.heartbeat_token_ciphertext,
          `server-registration:${row.registration_request_id}:heartbeat`,
        );
        const admissionCredential = await protector.open(
          row.admission_credential_ciphertext,
          `server-registration:${row.registration_request_id}:admission`,
        );
        const heartbeatHash = createHash("sha256").update(heartbeatToken, "utf8").digest("hex");
        const admissionHash = createHash("sha256").update(admissionCredential, "utf8").digest("hex");
        if ((row.heartbeat_token_hash !== null && row.heartbeat_token_hash !== heartbeatHash) ||
            (row.admission_credential_hash !== null && row.admission_credential_hash !== admissionHash)) {
          throw new Error("Existing server registration secret digest does not match decrypted ciphertext.");
        }
        const updated = await client.query(
          "UPDATE server_registration_outbox SET heartbeat_token_hash = $2, admission_credential_hash = $3 " +
          "WHERE registration_request_id = $1::uuid " +
          "AND (heartbeat_token_hash IS NULL OR heartbeat_token_hash = $2) " +
          "AND (admission_credential_hash IS NULL OR admission_credential_hash = $3)",
          [row.registration_request_id, heartbeatHash, admissionHash],
        );
        if (updated.rowCount !== 1) {
          throw new Error("Server registration secret digest backfill lost its row lock.");
        }
      }
      await client.query("COMMIT");
      return selected.rowCount ?? 0;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        releaseError = rollbackError instanceof Error
          ? rollbackError
          : new Error("Registration digest backfill rollback failed.");
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async getBootstrapMaterial(input: {
    registrationRequestId: string;
    serverInstanceId: string;
    processGeneration: number;
  }): Promise<{
    providerServerId: string;
    serverInstanceId: string;
    processGeneration: number;
    heartbeatToken: string;
    admissionCredential: string;
  } | null> {
    if (!UUID.test(input.registrationRequestId) || !UUID.test(input.serverInstanceId) ||
        !Number.isSafeInteger(input.processGeneration) || input.processGeneration < 1) {
      throw new TypeError("Invalid process bootstrap material request.");
    }
    const protector = this.requireProtector();
    const result = await this.pool.query<{
      provider_server_id: string;
      server_instance_id: string;
      process_generation: string;
      heartbeat_token_hash: string | null;
      server_heartbeat_token_hash: string | null;
      outbox_admission_credential_hash: string | null;
      server_admission_credential_hash: string | null;
      heartbeat_token_ciphertext: string;
      admission_credential_ciphertext: string;
    }>(
      "SELECT registration.provider_server_id, server.server_instance_id, server.process_generation, " +
      "registration.heartbeat_token_hash, server.heartbeat_token_hash AS server_heartbeat_token_hash, " +
      "registration.admission_credential_hash AS outbox_admission_credential_hash, " +
      "server.admission_credential_hash AS server_admission_credential_hash, " +
      "registration.heartbeat_token_ciphertext, registration.admission_credential_ciphertext " +
      "FROM server_registration_outbox AS registration " +
      "JOIN server_instances AS server ON server.server_instance_id = registration.server_instance_id " +
      "WHERE registration.registration_request_id = $1::uuid " +
      "AND registration.server_instance_id = $2::uuid AND registration.status = 'completed' " +
      "AND server.provider_server_id = registration.provider_server_id " +
      "AND server.process_generation = $3 AND server.status NOT IN ('draining', 'terminated')",
      [input.registrationRequestId, input.serverInstanceId, input.processGeneration],
    );
    const row = result.rows[0];
    if (!row) return null;
    const heartbeatToken = await protector.open(
      row.heartbeat_token_ciphertext, `server-registration:${input.registrationRequestId}:heartbeat`,
    );
    const admissionCredential = await protector.open(
      row.admission_credential_ciphertext, `server-registration:${input.registrationRequestId}:admission`,
    );
    // The encrypted outbox is the initial generation-1 payload. Never deliver
    // it if the registry now expects a different credential digest.
    const heartbeatHash = createHash("sha256").update(heartbeatToken, "utf8").digest("hex");
    const admissionHash = createHash("sha256").update(admissionCredential, "utf8").digest("hex");
    if (!row.heartbeat_token_hash || heartbeatHash !== row.heartbeat_token_hash ||
        heartbeatHash !== row.server_heartbeat_token_hash ||
        !row.outbox_admission_credential_hash || admissionHash !== row.outbox_admission_credential_hash ||
        !row.server_admission_credential_hash || admissionHash !== row.server_admission_credential_hash) {
      return null;
    }
    return {
      providerServerId: row.provider_server_id,
      serverInstanceId: row.server_instance_id,
      processGeneration: Number(row.process_generation),
      heartbeatToken,
      admissionCredential,
    };
  }

  async getResult(registrationRequestId: string): Promise<{
    status: "pending" | "processing" | "completed" | "dead_letter";
    serverInstanceId: string | null;
  } | null> {
    if (!UUID.test(registrationRequestId)) throw new TypeError("Invalid registration request ID.");
    const result = await this.pool.query<{
      status: "pending" | "processing" | "completed" | "dead_letter";
      server_instance_id: string | null;
    }>(
      "SELECT status, server_instance_id FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
      [registrationRequestId],
    );
    const row = result.rows[0];
    return row ? { status: row.status, serverInstanceId: row.server_instance_id } : null;
  }

  async getSummary(): Promise<ServerRegistrationSummary> {
    const result = await this.pool.query<{
      pending: number; processing: number; completed: number; dead_letter: number;
      expired_leases: number; oldest_pending_age_seconds: number | null;
    }>(
      "SELECT COUNT(*) FILTER (WHERE status = 'pending')::int AS pending, " +
      "COUNT(*) FILTER (WHERE status = 'processing')::int AS processing, " +
      "COUNT(*) FILTER (WHERE status = 'completed')::int AS completed, " +
      "COUNT(*) FILTER (WHERE status = 'dead_letter')::int AS dead_letter, " +
      "COUNT(*) FILTER (WHERE status = 'processing' AND locked_until <= clock_timestamp())::int AS expired_leases, " +
      "EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at) FILTER (WHERE status = 'pending')))::int AS oldest_pending_age_seconds " +
      "FROM server_registration_outbox",
    );
    const row = result.rows[0];
    return {
      pending: row?.pending ?? 0, processing: row?.processing ?? 0,
      completed: row?.completed ?? 0, deadLetter: row?.dead_letter ?? 0,
      expiredLeases: row?.expired_leases ?? 0, oldestPendingAgeSeconds: row?.oldest_pending_age_seconds ?? null,
    };
  }
}
