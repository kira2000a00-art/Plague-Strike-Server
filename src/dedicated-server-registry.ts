import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { createAesGcmReservationTokenProtector } from "./reservation-token-protector.js";

export type DedicatedServerRegion =
  | "europe" | "north_america" | "south_america" | "asia"
  | "oceania" | "middle_east" | "africa";

export type DedicatedServerStatus =
  | "provisioning" | "starting" | "ready" | "allocated" | "in_match"
  | "draining" | "unhealthy" | "offline" | "terminated";

export interface ProvisionDedicatedServerCommand {
  /** Stable UUID generated and persisted by the orchestrator before its first request. */
  registrationRequestId: string;
  providerServerId: string;
  region: DedicatedServerRegion;
  buildId: string;
  gamePort: number;
  maxPlayers: number;
  /** Generated and retained by the orchestrator so a lost response can be recovered. */
  heartbeatToken: string;
  /** Generated and retained by the orchestrator so a lost response can be recovered. */
  admissionCredential: string;
}

export interface ProvisionedDedicatedServer {
  serverInstanceId: string;
  heartbeatToken: string;
  admissionCredential: string;
  processGeneration: number;
  status: DedicatedServerStatus;
  registration: "created" | "replayed";
}

export interface RotateAdmissionCredentialCommand {
  /** Stable UUID persisted by the orchestrator before the first request. */
  rotationId: string;
  /** Generation the orchestrator observed before beginning this rotation. */
  expectedProcessGeneration: number;
  /** Generated and retained by the orchestrator so a retry can return the same secret. */
  admissionCredential: string;
}

export interface RotatedAdmissionCredential {
  serverInstanceId: string;
  admissionCredential: string;
  processGeneration: number;
}

export type HeartbeatResult =
  | { status: "accepted"; serverInstanceId: string; serverStatus: DedicatedServerStatus }
  | { status: "replayed" }
  | { status: "stale_process" }
  | { status: "not_found" };

export interface DedicatedServerHeartbeat {
  processGeneration: number;
  sequence: number;
  status: "starting" | "ready" | "draining" | "unhealthy";
  currentPlayers: number;
}

const REGIONS: readonly DedicatedServerRegion[] = [
  "europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa",
];
const HEARTBEAT_TOKEN_PATTERN = /^pszsrv_[A-Za-z0-9_-]{43}$/;
const ADMISSION_CREDENTIAL_PATTERN = /^pszproc_[A-Za-z0-9_-]{43}$/;
const SERVER_INSTANCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

async function cancelPendingServerRegistration(
  client: PoolClient,
  registrationRequestId: string | null,
): Promise<void> {
  if (!registrationRequestId) return;
  // Keep the same server-first lock order as registration completion. A worker
  // that has not committed completion must lose its lease once this server ends.
  await client.query(
    "UPDATE server_registration_outbox SET status = 'dead_letter', worker_id = NULL, " +
    "locked_by = NULL, locked_until = NULL, last_error_code = 'server_terminated', " +
    "updated_at = clock_timestamp() WHERE registration_request_id = $1::uuid " +
    "AND status IN ('pending', 'processing')",
    [registrationRequestId],
  );
}

async function ensureProviderTerminationOperation(
  client: PoolClient,
  serverInstanceId: string,
  providerServerId: string,
): Promise<{
  operationId: string;
  status: "pending" | "processing" | "completed" | "dead_letter";
  providerConfirmationStatus: "terminated" | "already_absent" | null;
}> {
  await client.query(
    "INSERT INTO provider_operations (operation_id, server_instance_id, provider_server_id, operation_type) " +
    "VALUES ($1::uuid, $2::uuid, $3, 'terminate_server') " +
    "ON CONFLICT (server_instance_id, operation_type) DO NOTHING",
    [randomUUID(), serverInstanceId, providerServerId],
  );
  const operation = await client.query<{
    operation_id: string;
    status: "pending" | "processing" | "completed" | "dead_letter";
    provider_confirmation_status: "terminated" | "already_absent" | null;
  }>(
    "SELECT operation_id, status, provider_confirmation_status FROM provider_operations " +
    "WHERE server_instance_id = $1::uuid AND operation_type = 'terminate_server' FOR UPDATE",
    [serverInstanceId],
  );
  const row = operation.rows[0];
  if (!row) throw new Error("Provider termination operation could not be persisted.");
  return {
    operationId: row.operation_id,
    status: row.status,
    providerConfirmationStatus: row.provider_confirmation_status,
  };
}

function validateProvisionCommand(command: ProvisionDedicatedServerCommand): void {
  if (!command || typeof command !== "object" ||
      typeof command.registrationRequestId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(command.registrationRequestId) ||
      typeof command.heartbeatToken !== "string" || !HEARTBEAT_TOKEN_PATTERN.test(command.heartbeatToken) ||
      typeof command.admissionCredential !== "string" || !ADMISSION_CREDENTIAL_PATTERN.test(command.admissionCredential) ||
      typeof command.providerServerId !== "string" ||
      !IDENTIFIER_PATTERN.test(command.providerServerId) ||
      !REGIONS.includes(command.region) ||
      typeof command.buildId !== "string" ||
      !/^[A-Za-z0-9._+-]{1,128}$/.test(command.buildId) ||
      !Number.isSafeInteger(command.gamePort) || command.gamePort < 1 || command.gamePort > 65535 ||
      !Number.isSafeInteger(command.maxPlayers) || command.maxPlayers < 1 || command.maxPlayers > 256) {
    throw new TypeError("Invalid dedicated-server provisioning command.");
  }
}

function validateHeartbeat(token: string, processCredential: string, heartbeat: DedicatedServerHeartbeat): void {
  if (typeof token !== "string" || !HEARTBEAT_TOKEN_PATTERN.test(token) ||
      typeof processCredential !== "string" || !ADMISSION_CREDENTIAL_PATTERN.test(processCredential) ||
      !heartbeat || typeof heartbeat !== "object" ||
      !Number.isSafeInteger(heartbeat.processGeneration) || heartbeat.processGeneration < 1 ||
      !Number.isSafeInteger(heartbeat.sequence) || heartbeat.sequence < 0 ||
      !["starting", "ready", "draining", "unhealthy"].includes(heartbeat.status) ||
      !Number.isSafeInteger(heartbeat.currentPlayers) || heartbeat.currentPlayers < 0) {
    throw new TypeError("Invalid dedicated-server heartbeat.");
  }
}

/** PostgreSQL-backed official dedicated-server registry. */
export class PostgresDedicatedServerRegistry {
  private readonly rotationProtector?: ReturnType<typeof createAesGcmReservationTokenProtector>;

  constructor(private readonly pool: Pool, rotationEncryptionKey?: Uint8Array) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
    if (rotationEncryptionKey) this.rotationProtector = createAesGcmReservationTokenProtector(rotationEncryptionKey);
  }

  /**
   * Trusted control-plane only. The orchestrator persists its request ID and
   * candidate secrets before sending them. A retry with the same complete
   * command recovers the original server identity and credentials.
   */
  async provision(command: ProvisionDedicatedServerCommand): Promise<ProvisionedDedicatedServer | "registration_conflict"> {
    validateProvisionCommand(command);
    const serverInstanceId = randomUUID();
    const heartbeatHash = hashToken(command.heartbeatToken);
    const admissionHash = hashToken(command.admissionCredential);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query<{ server_instance_id: string }>(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, heartbeat_token_hash, " +
        "process_generation, admission_credential_hash, admission_credential_issued_at, registration_request_id) " +
        "VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, 1, $8, clock_timestamp(), $9::uuid) " +
        "ON CONFLICT DO NOTHING RETURNING server_instance_id",
        [serverInstanceId, command.providerServerId, command.region, command.buildId,
          command.gamePort, command.maxPlayers, heartbeatHash, admissionHash, command.registrationRequestId],
      );
      if (inserted.rowCount === 1) {
        await client.query("COMMIT");
        return {
          serverInstanceId,
          heartbeatToken: command.heartbeatToken,
          admissionCredential: command.admissionCredential,
          processGeneration: 1,
          status: "provisioning",
          registration: "created",
        };
      }

      // A collision may be on provider_server_id or registration_request_id.
      // Lock the matching record and return secrets only if every immutable
      // registration input matches this exact retry.
      const existing = await client.query<{
        server_instance_id: string;
        provider_server_id: string;
        region: DedicatedServerRegion;
        build_id: string;
        game_port: number;
        max_players: number;
        heartbeat_token_hash: string;
        admission_credential_hash: string | null;
        process_generation: string;
        status: DedicatedServerStatus;
        registration_request_id: string | null;
      }>(
        "SELECT server_instance_id, provider_server_id, region, build_id, game_port, max_players, " +
        "heartbeat_token_hash, admission_credential_hash, process_generation, status, registration_request_id " +
        "FROM server_instances WHERE provider_server_id = $1 OR registration_request_id = $2::uuid FOR UPDATE",
        [command.providerServerId, command.registrationRequestId],
      );
      const row = existing.rows[0];
      const exactRetry = existing.rowCount === 1 && row !== undefined &&
        row.provider_server_id === command.providerServerId &&
        row.registration_request_id === command.registrationRequestId &&
        row.region === command.region &&
        row.build_id === command.buildId &&
        row.game_port === command.gamePort &&
        row.max_players === command.maxPlayers &&
        row.heartbeat_token_hash === heartbeatHash &&
        row.admission_credential_hash === admissionHash &&
        Number(row.process_generation) === 1 &&
        row.status !== "terminated";
      if (!exactRetry) {
        await client.query("COMMIT");
        return "registration_conflict";
      }
      await client.query("COMMIT");
      return {
        serverInstanceId: row.server_instance_id,
        heartbeatToken: command.heartbeatToken,
        admissionCredential: command.admissionCredential,
        processGeneration: 1,
        status: row.status,
        registration: "replayed",
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Rotate an inactive process credential with durable, encrypted recovery.
   * The orchestrator must persist rotationId and the candidate before sending.
   */
  async rotateAdmissionCredential(
    serverInstanceId: string,
    command: RotateAdmissionCredentialCommand,
  ): Promise<RotatedAdmissionCredential | "not_found" | "terminated" | "busy" | "generation_conflict"> {
    if (typeof serverInstanceId !== "string" || !SERVER_INSTANCE_ID_PATTERN.test(serverInstanceId) ||
        !command || typeof command !== "object" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(command.rotationId) ||
        !Number.isSafeInteger(command.expectedProcessGeneration) ||
        command.expectedProcessGeneration < 0 ||
        typeof command.admissionCredential !== "string" ||
        !ADMISSION_CREDENTIAL_PATTERN.test(command.admissionCredential)) {
      throw new TypeError("Invalid process credential rotation command.");
    }
    if (!this.rotationProtector) {
      throw new Error("Durable process credential rotation encryption is not configured.");
    }
    const protector = this.rotationProtector;
    const context = `server-process-credential-rotation:${command.rotationId}:${serverInstanceId}`;
    const encryptedCandidate = await protector.seal(command.admissionCredential, context);
    const candidateHash = hashToken(command.admissionCredential);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query<{
        status: string; process_generation: string; admission_credential_hash: string | null; current_players: number;
      }>(
        "SELECT status, process_generation, admission_credential_hash, current_players " +
        "FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId],
      );
      const server = selected.rows[0];
      if (!server) { await client.query("COMMIT"); return "not_found"; }
      if (server.status === "terminated") { await client.query("COMMIT"); return "terminated"; }
      const currentGeneration = Number(server.process_generation);

      const prior = await client.query<{
        server_instance_id: string; expected_process_generation: string;
        process_generation: string; admission_credential_ciphertext: string;
      }>(
        "SELECT server_instance_id, expected_process_generation, process_generation, admission_credential_ciphertext " +
        "FROM server_process_credential_rotations WHERE rotation_id = $1::uuid",
        [command.rotationId],
      );
      if (prior.rowCount === 1) {
        const row = prior.rows[0]!;
        if (row.server_instance_id !== serverInstanceId ||
            Number(row.expected_process_generation) !== command.expectedProcessGeneration ||
            Number(row.process_generation) !== currentGeneration) {
          await client.query("COMMIT");
          return "generation_conflict";
        }
        const recovered = await protector.open(row.admission_credential_ciphertext, context);
        if (hashToken(recovered) !== candidateHash || server.admission_credential_hash !== candidateHash) {
          await client.query("COMMIT");
          return "generation_conflict";
        }
        await client.query("COMMIT");
        return { serverInstanceId, admissionCredential: recovered, processGeneration: Number(row.process_generation) };
      }

      if (!Number.isSafeInteger(currentGeneration) || currentGeneration < 0 ||
          currentGeneration >= Number.MAX_SAFE_INTEGER ||
          currentGeneration !== command.expectedProcessGeneration) {
        await client.query("COMMIT");
        return "generation_conflict";
      }

      const competing = await client.query(
        "SELECT 1 FROM server_process_credential_rotations " +
        "WHERE server_instance_id = $1::uuid AND expected_process_generation = $2",
        [serverInstanceId, command.expectedProcessGeneration],
      );
      if (competing.rowCount !== 0) { await client.query("COMMIT"); return "generation_conflict"; }

      const bootstrap = await client.query<{ managed: boolean; ready: boolean }>(
        "SELECT " +
        "EXISTS (SELECT 1 FROM provider_provisioning_operations WHERE server_instance_id = $1::uuid) AS managed, " +
        "EXISTS (SELECT 1 FROM server_process_bootstrap_operations " +
        "WHERE server_instance_id = $1::uuid AND process_generation = 1 AND status = 'ready') AS ready",
        [serverInstanceId],
      );
      if (bootstrap.rows[0]?.managed === true && bootstrap.rows[0]?.ready !== true) {
        await client.query("COMMIT"); return "busy";
      }
      if ((server.status !== "provisioning" && server.status !== "offline") || server.current_players !== 0) {
        await client.query("COMMIT"); return "busy";
      }
      const usage = await client.query<{
        active_allocations: number; active_reservations: number; unresolved_matches: number;
      }>(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM match_allocations WHERE server_instance_id = $1 " +
        "AND status = 'allocated' AND expires_at > clock_timestamp()) AS active_allocations, " +
        "(SELECT COUNT(*)::int FROM admission_reservations WHERE server_instance_id = $1 " +
        "AND status = 'reserved' AND expires_at > clock_timestamp()) AS active_reservations, " +
        "(SELECT COUNT(*)::int FROM matchmaking_matches WHERE server_instance_id = $1::uuid " +
        "AND status IN ('allocated', 'in_progress')) AS unresolved_matches",
        [serverInstanceId],
      );
      const counts = usage.rows[0];
      if (!counts || counts.active_allocations !== 0 || counts.active_reservations !== 0 ||
          counts.unresolved_matches !== 0) {
        await client.query("COMMIT"); return "busy";
      }

      const processGeneration = currentGeneration + 1;
      await client.query(
        "UPDATE server_instances SET process_generation = $2, admission_credential_hash = $3, " +
        "heartbeat_sequence = 0, admission_credential_issued_at = clock_timestamp(), updated_at = clock_timestamp() " +
        "WHERE server_instance_id = $1::uuid",
        [serverInstanceId, processGeneration, candidateHash],
      );
      // Only the active generation needs recoverable plaintext-equivalent material.
      // Older generations are revoked, so discard their encrypted recovery records.
      await client.query(
        "DELETE FROM server_process_credential_rotations " +
        "WHERE server_instance_id = $1::uuid AND process_generation < $2",
        [serverInstanceId, processGeneration],
      );
      await client.query(
        "INSERT INTO server_process_credential_rotations " +
        "(rotation_id, server_instance_id, expected_process_generation, process_generation, admission_credential_ciphertext) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5)",
        [command.rotationId, serverInstanceId, command.expectedProcessGeneration, processGeneration, encryptedCandidate],
      );
      await client.query("COMMIT");
      return { serverInstanceId, admissionCredential: command.admissionCredential, processGeneration };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Authenticate the currently enrolled Dedicated Server process credential.
   * Only the active digest for this instance can resolve a generation.
   */
  async authenticateAdmissionCredential(serverInstanceId: string, credential: string): Promise<number | null> {
    if (typeof serverInstanceId !== "string" || !SERVER_INSTANCE_ID_PATTERN.test(serverInstanceId) ||
        typeof credential !== "string" || !/^pszproc_[A-Za-z0-9_-]{43}$/.test(credential)) {
      return null;
    }
    const result = await this.pool.query<{ process_generation: string }>(
      "SELECT process_generation FROM server_instances " +
      "WHERE server_instance_id = $1::uuid AND admission_credential_hash = $2 " +
      "AND status <> 'terminated'",
      [serverInstanceId, hashToken(credential)],
    );
    const value = result.rows[0]?.process_generation;
    if (value === undefined) return null;
    const generation = Number(value);
    return Number.isSafeInteger(generation) && generation >= 1 ? generation : null;
  }

  /**
   * Monotonic sequence numbers reject replay across API instances. Heartbeats
   * cannot change provisioned identity, region, build, port or capacity.
   */
  async heartbeat(token: string, processCredential: string, heartbeat: DedicatedServerHeartbeat): Promise<HeartbeatResult> {
    validateHeartbeat(token, processCredential, heartbeat);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query<{
        server_instance_id: string;
        status: DedicatedServerStatus;
        heartbeat_sequence: string;
        process_generation: string;
        max_players: number;
      }>(
        "SELECT server_instance_id, status, heartbeat_sequence, process_generation, max_players " +
        "FROM server_instances WHERE heartbeat_token_hash = $1 AND admission_credential_hash = $2 " +
        "AND status <> 'terminated' FOR UPDATE",
        [hashToken(token), hashToken(processCredential)],
      );
      const server = selected.rows[0];
      if (!server) {
        await client.query("COMMIT");
        return { status: "not_found" };
      }
      if (heartbeat.processGeneration !== Number(server.process_generation)) {
        await client.query("COMMIT");
        return { status: "stale_process" };
      }
      if (heartbeat.sequence <= Number(server.heartbeat_sequence)) {
        await client.query("COMMIT");
        return { status: "replayed" };
      }
      if (heartbeat.currentPlayers > server.max_players) {
        throw new TypeError("Heartbeat player count exceeds provisioned capacity.");
      }

      const allocatorOwned =
        server.status === "allocated" || server.status === "in_match" || server.status === "draining";
      let nextStatus =
        (allocatorOwned && (heartbeat.status === "starting" || heartbeat.status === "ready")) ||
        (server.status === "offline" && heartbeat.status === "ready")
          ? server.status
          : heartbeat.status;

      // A provider-managed process cannot become allocatable from a heartbeat
      // alone. The durable bootstrap worker must first persist the provider's
      // accepted start receipt for this exact process generation. This closes
      // the race where a process reports ready before startDedicatedServer's
      // response has been durably recorded.
      if (heartbeat.status === "ready" && !allocatorOwned && server.status !== "offline") {
        const bootstrap = await client.query<{ managed: boolean; start_confirmed: boolean }>(
          "SELECT " +
          "EXISTS (SELECT 1 FROM provider_provisioning_operations " +
          "WHERE server_instance_id = $1::uuid) AS managed, " +
          "EXISTS (SELECT 1 FROM server_process_bootstrap_operations " +
          "WHERE server_instance_id = $1::uuid AND process_generation = $2 " +
          "AND status IN ('start_requested', 'ready') AND start_receipt IS NOT NULL) AS start_confirmed",
          [server.server_instance_id, heartbeat.processGeneration],
        );
        if (bootstrap.rows[0]?.managed === true && bootstrap.rows[0]?.start_confirmed !== true) {
          nextStatus = "starting";
        }
      }

      // An expired allocated or in-progress match remains unresolved until the recovery
      // transaction fails it. Do not let a late/restarted process heartbeat
      // make this instance reusable while its old match still owns the server.
      let hasUnresolvedMatch = false;
      if (heartbeat.status === "ready") {
        const unresolved = await client.query<{ active_match: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM matchmaking_matches " +
          "WHERE server_instance_id = $1::uuid AND status IN ('allocated', 'in_progress')) AS active_match",
          [server.server_instance_id],
        );
        hasUnresolvedMatch = unresolved.rows[0]?.active_match === true;
        if (hasUnresolvedMatch && !allocatorOwned) nextStatus = "offline";
      }

      // An allocator-owned server becomes reusable only after a fresh heartbeat
      // confirms zero connected players, no live allocation/reservation, and
      // no unresolved allocated or in-progress match.
      if ((server.status === "allocated" || server.status === "in_match") &&
          heartbeat.status === "ready" && heartbeat.currentPlayers === 0 && !hasUnresolvedMatch) {
        const active = await client.query<{ allocations: number; reservations: number }>(
          "SELECT " +
          "(SELECT COUNT(*)::int FROM match_allocations WHERE server_instance_id = $1 " +
          "AND status = 'allocated' AND expires_at > clock_timestamp()) AS allocations, " +
          "(SELECT COUNT(*)::int FROM admission_reservations WHERE server_instance_id = $1 " +
          "AND status = 'reserved' AND expires_at > clock_timestamp()) AS reservations",
          [server.server_instance_id],
        );
        if (active.rows[0]?.allocations === 0 && active.rows[0]?.reservations === 0) nextStatus = "ready";
      }

      await client.query(
        "UPDATE server_instances SET status = $2, current_players = $3, " +
        "heartbeat_sequence = $4, last_heartbeat_at = clock_timestamp(), updated_at = clock_timestamp() " +
        "WHERE server_instance_id = $1",
        [server.server_instance_id, nextStatus, heartbeat.currentPlayers, heartbeat.sequence],
      );
      await client.query("COMMIT");
      return { status: "accepted", serverInstanceId: server.server_instance_id, serverStatus: nextStatus };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Marks a live instance as draining; it can finish existing matches but receives no new allocation. */
  async markDraining(serverInstanceId: string): Promise<"draining" | "bootstrap_pending" | "not_found" | "invalid_state"> {
    if (typeof serverInstanceId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serverInstanceId)) {
      throw new TypeError("Invalid server instance ID.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query<{ status: string }>(
        "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId],
      );
      const server = selected.rows[0];
      if (!server) {
        await client.query("COMMIT");
        return "not_found";
      }
      if (server.status === "draining") {
        await client.query("COMMIT");
        return "draining";
      }
      if (!["provisioning", "starting", "ready", "allocated", "in_match", "unhealthy"].includes(server.status)) {
        await client.query("COMMIT");
        return "invalid_state";
      }
      const bootstrap = await client.query<{ pending: boolean }>(
        "SELECT EXISTS (" +
        " SELECT 1 FROM provider_provisioning_operations AS provisioning " +
        " JOIN server_registration_outbox AS registration " +
        " ON registration.registration_request_id = provisioning.registration_request_id " +
        " AND registration.provider_server_id = provisioning.provider_server_id " +
        " JOIN server_instances AS managed_server " +
        " ON managed_server.server_instance_id = $1::uuid " +
        " AND managed_server.provider_server_id = provisioning.provider_server_id " +
        " WHERE provisioning.status IN ('registration_pending', 'completed') " +
        " AND (provisioning.server_instance_id IS NULL OR provisioning.server_instance_id = managed_server.server_instance_id) " +
        " AND (registration.server_instance_id IS NULL OR registration.server_instance_id = managed_server.server_instance_id) " +
        " AND NOT EXISTS (SELECT 1 FROM server_process_bootstrap_operations AS operation " +
        " WHERE operation.server_instance_id = $1::uuid AND operation.status IN ('ready', 'dead_letter'))" +
        ") AS pending",
        [serverInstanceId],
      );
      if (bootstrap.rows[0]?.pending) {
        await client.query("COMMIT");
        return "bootstrap_pending";
      }
      await client.query(
        "UPDATE server_instances SET status = 'draining', updated_at = clock_timestamp() " +
        "WHERE server_instance_id = $1::uuid",
        [serverInstanceId],
      );
      await client.query("COMMIT");
      return "draining";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Termination is allowed only after drain/offline and after all players and live reservations are gone. */
  async markTerminated(serverInstanceId: string): Promise<
    | { status: "termination_queued"; operationId: string }
    | { status: "terminated"; operationId: string }
    | { status: "termination_failed"; operationId: string }
    | "not_found" | "not_drained" | "still_in_use"
  > {
    if (typeof serverInstanceId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(serverInstanceId)) {
      throw new TypeError("Invalid server instance ID.");
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query<{
        status: string; current_players: number; provider_server_id: string; registration_request_id: string | null;
      }>(
        "SELECT status, current_players, provider_server_id, registration_request_id FROM server_instances " +
        "WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId],
      );
      const server = selected.rows[0];
      if (!server) {
        await client.query("COMMIT");
        return "not_found";
      }
      if (server.status === "terminated") {
        await cancelPendingServerRegistration(client, server.registration_request_id);
        const operation = await ensureProviderTerminationOperation(client, serverInstanceId, server.provider_server_id);
        await client.query("COMMIT");
        return operation.status === "completed" && operation.providerConfirmationStatus !== null
          ? { status: "terminated", operationId: operation.operationId }
          : operation.status === "dead_letter" || operation.status === "completed"
            ? { status: "termination_failed", operationId: operation.operationId }
            : { status: "termination_queued", operationId: operation.operationId };
      }
      if (server.status !== "draining" && server.status !== "offline") {
        await client.query("COMMIT");
        return "not_drained";
      }
      await client.query(
        "UPDATE match_allocations SET status = 'expired' " +
        "WHERE server_instance_id = $1 AND status = 'allocated' AND expires_at <= clock_timestamp()",
        [serverInstanceId],
      );
      await client.query(
        "UPDATE admission_reservations SET status = 'expired' " +
        "WHERE server_instance_id = $1 AND status = 'reserved' AND expires_at <= clock_timestamp()",
        [serverInstanceId],
      );
      const usage = await client.query<{
        active_allocations: number;
        active_reservations: number;
        unresolved_matches: number;
        bootstrap_pending: boolean;
      }>(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM match_allocations WHERE server_instance_id = $1 " +
        "AND status = 'allocated' AND expires_at > clock_timestamp()) AS active_allocations, " +
        "(SELECT COUNT(*)::int FROM admission_reservations WHERE server_instance_id = $1 " +
        "AND status = 'reserved' AND expires_at > clock_timestamp()) AS active_reservations, " +
        "(SELECT COUNT(*)::int FROM matchmaking_matches WHERE server_instance_id = $1::uuid " +
        "AND status IN ('allocated', 'in_progress')) AS unresolved_matches, " +
        "EXISTS (SELECT 1 FROM provider_provisioning_operations AS provisioning " +
        "JOIN server_registration_outbox AS registration " +
        "ON registration.registration_request_id = provisioning.registration_request_id " +
        "AND registration.provider_server_id = provisioning.provider_server_id " +
        "JOIN server_instances AS managed_server ON managed_server.server_instance_id = $1::uuid " +
        "AND managed_server.provider_server_id = provisioning.provider_server_id " +
        "WHERE provisioning.status IN ('registration_pending', 'completed') " +
        "AND (provisioning.server_instance_id IS NULL OR provisioning.server_instance_id = managed_server.server_instance_id) " +
        "AND (registration.server_instance_id IS NULL OR registration.server_instance_id = managed_server.server_instance_id) " +
        "AND NOT EXISTS (SELECT 1 FROM server_process_bootstrap_operations AS bootstrap " +
        "WHERE bootstrap.server_instance_id = $1::uuid AND bootstrap.status IN ('ready', 'dead_letter'))) " +
        "AS bootstrap_pending",
        [serverInstanceId],
      );
      const counts = usage.rows[0];
      if (server.current_players !== 0 || !counts ||
          counts.active_allocations !== 0 || counts.active_reservations !== 0 ||
          counts.unresolved_matches !== 0 || counts.bootstrap_pending) {
        await client.query("COMMIT");
        return "still_in_use";
      }
      await client.query(
        "UPDATE server_instances SET status = 'terminated', heartbeat_token_hash = $2, " +
        "admission_credential_hash = NULL, updated_at = clock_timestamp() WHERE server_instance_id = $1::uuid",
        [serverInstanceId, hashToken(`pszsrv_${randomBytes(32).toString("base64url")}`)],
      );
      await cancelPendingServerRegistration(client, server.registration_request_id);
      const operation = await ensureProviderTerminationOperation(client, serverInstanceId, server.provider_server_id);
      await client.query("COMMIT");
      return operation.status === "completed" && operation.providerConfirmationStatus !== null
        ? { status: "terminated", operationId: operation.operationId }
        : operation.status === "dead_letter" || operation.status === "completed"
          ? { status: "termination_failed", operationId: operation.operationId }
          : { status: "termination_queued", operationId: operation.operationId };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Bounded stale sweep; rows are retained for reconciliation and audit. */
  async markStale(options: {
    staleAfterSeconds: number;
    provisioningTimeoutSeconds?: number;
    limit?: number;
  }): Promise<number> {
    const limit = options.limit ?? 1000;
    const provisioningTimeoutSeconds = options.provisioningTimeoutSeconds ?? 300;
    if (!Number.isSafeInteger(options.staleAfterSeconds) ||
        options.staleAfterSeconds < 5 || options.staleAfterSeconds > 3600 ||
        !Number.isSafeInteger(provisioningTimeoutSeconds) ||
        provisioningTimeoutSeconds < 30 || provisioningTimeoutSeconds > 3600 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new TypeError("Invalid stale-server sweep bounds.");
    }
    const result = await this.pool.query(
      "WITH stale AS (" +
      " SELECT server_instance_id FROM server_instances " +
      " WHERE (status IN ('starting', 'ready', 'allocated', 'in_match', 'draining', 'unhealthy') " +
      " AND (last_heartbeat_at IS NULL OR last_heartbeat_at < clock_timestamp() - ($1 * INTERVAL '1 second'))) " +
      " OR (status = 'provisioning' AND created_at < clock_timestamp() - ($2 * INTERVAL '1 second')) " +
      " ORDER BY CASE WHEN status = 'provisioning' THEN created_at ELSE COALESCE(last_heartbeat_at, created_at) END " +
      " LIMIT $3 FOR UPDATE SKIP LOCKED" +
      // Heartbeat expiry proves only loss of telemetry. Preserve current_players so
      // termination cannot mistake a stale report for a confirmed zero-player process.
      ") UPDATE server_instances AS server SET status = 'offline', updated_at = clock_timestamp() " +
      "FROM stale WHERE server.server_instance_id = stale.server_instance_id",
      [options.staleAfterSeconds, provisioningTimeoutSeconds, limit],
    );
    return result.rowCount ?? 0;
  }
}
