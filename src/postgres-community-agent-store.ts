import {
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type CommunityAgentOperation =
  | "server.start" | "server.stop" | "server.restart"
  | "server.update" | "server.status.refresh";
export type CommunityAgentProcessState =
  | "stopped" | "starting" | "running" | "stopping" | "failed" | "unknown";

export interface CommunityAgentHeartbeat {
  protocolVersion: 1;
  agentVersion: string;
  processGeneration: string;
  sequence: number;
  processState: CommunityAgentProcessState;
  build?: string;
  map?: string;
  mode?: string;
  playerCount?: number;
  cpuPercent?: number;
  memoryBytes?: number;
  diskFreeBytes?: number;
}
export interface CommunityAgentCommand {
  commandId: string;
  communityServerId: string;
  operation: CommunityAgentOperation;
  issuedAt: string;
  expiresAt: string;
  idempotencyKey: string;
  parameters: Record<string, unknown>;
  protocolVersion: 1;
}
export type CommunityAgentAckResult = "updated" | "duplicate" | "not_found" | "conflict";

const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;
const LABEL = /^[^\u0000-\u001f\u007f]{1,80}$/;
const TOKEN = /^psza_[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const AGENT_VERSION = /^[A-Za-z0-9._+-]{1,64}$/;
const BUILD = /^[A-Za-z0-9._+-]{1,64}$/;
const MAP = /^[A-Za-z0-9._-]{1,96}$/;
const MODE = /^[A-Za-z0-9._-]{1,48}$/;
const RESULT_CODE = /^[a-z0-9_]{1,64}$/;

function validOwnerCommandParameters(operation: CommunityAgentOperation, parameters?: Record<string, unknown>): boolean {
  const value = parameters ?? {};
  const keys = Object.keys(value);
  if (operation === "server.start" || operation === "server.status.refresh") return keys.length === 0;
  if (operation === "server.stop" || operation === "server.restart") {
    return keys.length === 1 && keys[0] === "gracefulTimeoutSeconds" &&
      Number.isSafeInteger(value.gracefulTimeoutSeconds) &&
      (value.gracefulTimeoutSeconds as number) >= 1 && (value.gracefulTimeoutSeconds as number) <= 120;
  }
  return false;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
function validHeartbeat(value: CommunityAgentHeartbeat): boolean {
  return value.protocolVersion === 1 &&
    typeof value.agentVersion === "string" && AGENT_VERSION.test(value.agentVersion) &&
    UUID.test(value.processGeneration) &&
    Number.isSafeInteger(value.sequence) && value.sequence >= 0 &&
    ["stopped", "starting", "running", "stopping", "failed", "unknown"].includes(value.processState) &&
    (value.build === undefined || (typeof value.build === "string" && BUILD.test(value.build))) &&
    (value.map === undefined || (typeof value.map === "string" && MAP.test(value.map))) &&
    (value.mode === undefined || (typeof value.mode === "string" && MODE.test(value.mode))) &&
    (value.playerCount === undefined || (Number.isSafeInteger(value.playerCount) && value.playerCount >= 0 && value.playerCount <= 512)) &&
    (value.cpuPercent === undefined || (Number.isFinite(value.cpuPercent) && value.cpuPercent >= 0 && value.cpuPercent <= 100)) &&
    (value.memoryBytes === undefined || (Number.isSafeInteger(value.memoryBytes) && value.memoryBytes >= 0)) &&
    (value.diskFreeBytes === undefined || (Number.isSafeInteger(value.diskFreeBytes) && value.diskFreeBytes >= 0));
}

export interface CommunityAgentStoreConfig {
  pairingLifetimeSeconds?: number;
  commandLifetimeSeconds?: number;
  rateLimitWindowSeconds?: number;
  rateLimitPepper: string;
}

/** PostgreSQL source of truth for community VPS Agent enrollment and command lifecycle. */
export class PostgresCommunityAgentStore {
  private readonly pairingLifetimeSeconds: number;
  private readonly commandLifetimeSeconds: number;
  private readonly rateLimitWindowSeconds: number;

  constructor(private readonly pool: Pool, private readonly config: CommunityAgentStoreConfig) {
    this.pairingLifetimeSeconds = config.pairingLifetimeSeconds ?? 600;
    this.commandLifetimeSeconds = config.commandLifetimeSeconds ?? 120;
    this.rateLimitWindowSeconds = config.rateLimitWindowSeconds ?? 60;
    if (!Number.isSafeInteger(this.pairingLifetimeSeconds) || this.pairingLifetimeSeconds < 60 || this.pairingLifetimeSeconds > 1800) {
      throw new TypeError("Pairing lifetime must be from 60 to 1800 seconds.");
    }
    if (!Number.isSafeInteger(this.commandLifetimeSeconds) || this.commandLifetimeSeconds < 15 || this.commandLifetimeSeconds > 900) {
      throw new TypeError("Command lifetime must be from 15 to 900 seconds.");
    }
    if (!Number.isSafeInteger(this.rateLimitWindowSeconds) || this.rateLimitWindowSeconds < 10 || this.rateLimitWindowSeconds > 3600) {
      throw new TypeError("Rate-limit window must be from 10 to 3600 seconds.");
    }
    if (typeof config.rateLimitPepper !== "string" || config.rateLimitPepper.length < 32 || config.rateLimitPepper.length > 512) {
      throw new TypeError("Community Agent rate-limit pepper must be 32–512 characters.");
    }
  }

  createPairingCode(): { code: string; digest: string; challengeId: string; expiresAt: string } {
    const code = "pszp_" + randomBytes(32).toString("base64url");
    const created = new Date();
    return {
      code,
      digest: sha256(code),
      challengeId: randomUUID(),
      expiresAt: new Date(created.getTime() + this.pairingLifetimeSeconds * 1000).toISOString(),
    };
  }

  async redeemPairingChallenge(input: {
    codeDigest: string;
    enrollmentIdempotencyKey: string;
    communityServerId: string;
    credentialId: string;
    tokenDigest: string;
  }): Promise<{
    status: "enrolled" | "existing" | "conflict" | "superseded";
    communityServerId: string;
    credentialId: string;
    ownerAccountId: string;
  } | null> {
    if (!DIGEST.test(input.codeDigest) || !UUID.test(input.enrollmentIdempotencyKey) ||
        !UUID.test(input.communityServerId) || !UUID.test(input.credentialId) ||
        !DIGEST.test(input.tokenDigest)) {
      throw new TypeError("Invalid Agent enrollment input.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;

      // Serialize retries using the same idempotency key before reading or locking
      // either the idempotency record or the one-time pairing challenge.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [input.enrollmentIdempotencyKey],
      );

      const prior = await client.query<{
        community_server_id: string;
        credential_id: string;
        owner_account_id: string;
        code_digest: string;
        token_digest: string;
        credential_revoked_at: string | null;
        server_revoked_at: string | null;
      }>(
        "SELECT request.community_server_id, request.credential_id, server.owner_account_id, " +
        "encode(request.code_digest, 'hex') AS code_digest, encode(request.token_digest, 'hex') AS token_digest, " +
        "credential.revoked_at AS credential_revoked_at, server.revoked_at AS server_revoked_at " +
        "FROM community_agent_enrollment_requests AS request " +
        "JOIN community_servers AS server ON server.community_server_id = request.community_server_id " +
        "JOIN community_agent_credentials AS credential ON credential.credential_id = request.credential_id " +
        "WHERE request.idempotency_key = $1::uuid",
        [input.enrollmentIdempotencyKey],
      );
      const existing = prior.rows[0];
      if (existing) {
        const sameRequest = existing.code_digest === input.codeDigest &&
          existing.token_digest === input.tokenDigest;
        const active = existing.credential_revoked_at === null && existing.server_revoked_at === null;
        await client.query("COMMIT"); open = false;
        return {
          status: !sameRequest ? "conflict" : !active ? "superseded" : "existing",
          communityServerId: existing.community_server_id,
          credentialId: existing.credential_id,
          ownerAccountId: existing.owner_account_id,
        };
      }

      const challenge = await client.query<{
        account_id: string; server_label: string; challenge_id: string;
      }>(
        "SELECT challenge_id, account_id, server_label FROM community_agent_pairing_challenges " +
        "WHERE code_digest = decode($1, 'hex') AND consumed_at IS NULL AND revoked_at IS NULL " +
        "AND expires_at > clock_timestamp() FOR UPDATE",
        [input.codeDigest],
      );
      const row = challenge.rows[0];
      if (!row) {
        await client.query("ROLLBACK"); open = false;
        return null;
      }

      await client.query(
        "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) VALUES ($1::uuid, $2, $3)",
        [input.communityServerId, row.account_id, row.server_label],
      );
      await client.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [input.credentialId, input.communityServerId, input.tokenDigest],
      );
      const consumed = await client.query(
        "UPDATE community_agent_pairing_challenges SET consumed_at = clock_timestamp() " +
        "WHERE challenge_id = $1::uuid AND consumed_at IS NULL AND revoked_at IS NULL " +
        "AND expires_at > clock_timestamp()",
        [row.challenge_id],
      );
      if (consumed.rowCount !== 1) throw new Error("Pairing challenge redemption lost its lock.");

      await client.query(
        "INSERT INTO community_agent_enrollment_requests " +
        "(idempotency_key, challenge_id, code_digest, token_digest, community_server_id, credential_id) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'), decode($4, 'hex'), $5::uuid, $6::uuid)",
        [input.enrollmentIdempotencyKey, row.challenge_id, input.codeDigest, input.tokenDigest,
          input.communityServerId, input.credentialId],
      );
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, actor_account_id, event_type) " +
        "VALUES ($1::uuid, $2, 'agent.enrolled')",
        [input.communityServerId, row.account_id],
      );
      await client.query("COMMIT"); open = false;
      return {
        status: "enrolled",
        communityServerId: input.communityServerId,
        credentialId: input.credentialId,
        ownerAccountId: row.account_id,
      };
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async authenticateAgent(token: string): Promise<{ communityServerId: string; credentialId: string } | null> {
    if (typeof token !== "string" || !TOKEN.test(token)) return null;
    const digest = sha256(token);
    const result = await this.pool.query<{ community_server_id: string; credential_id: string }>(
      "SELECT credential.community_server_id, credential.credential_id " +
      "FROM community_agent_credentials AS credential " +
      "JOIN community_servers AS server ON server.community_server_id = credential.community_server_id " +
      "WHERE credential.token_digest = decode($1, 'hex') " +
      "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL",
      [digest],
    );
    const row = result.rows[0];
    return row ? { communityServerId: row.community_server_id, credentialId: row.credential_id } : null;
  }

  /** Update last-used metadata only after request rate limiting and body validation. */
  async touchAgentCredential(identity: {
    communityServerId: string;
    credentialId: string;
  }): Promise<boolean> {
    if (!UUID.test(identity.communityServerId) || !UUID.test(identity.credentialId)) {
      throw new TypeError("Invalid Agent credential identity.");
    }
    const result = await this.pool.query(
      "UPDATE community_agent_credentials AS credential SET last_used_at = clock_timestamp() " +
      "FROM community_servers AS server WHERE credential.credential_id = $1::uuid " +
      "AND credential.community_server_id = $2::uuid " +
      "AND credential.community_server_id = server.community_server_id " +
      "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL " +
      "RETURNING credential.credential_id",
      [identity.credentialId, identity.communityServerId],
    );
    return result.rowCount === 1;
  }

  async heartbeat(
    identity: { communityServerId: string; credentialId: string },
    heartbeat: CommunityAgentHeartbeat,
  ): Promise<{ status: "accepted" | "stale_generation" | "stale_sequence" | "not_found"; serverTime?: string }> {
    if (!UUID.test(identity.communityServerId) || !UUID.test(identity.credentialId) || !validHeartbeat(heartbeat)) {
      throw new TypeError("Invalid community Agent heartbeat.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      const locked = await client.query<{
        process_generation: string | null; heartbeat_sequence: string;
      }>(
        "SELECT server.process_generation, server.heartbeat_sequence::text " +
        "FROM community_servers AS server JOIN community_agent_credentials AS credential " +
        "ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid AND credential.credential_id = $2::uuid " +
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server",
        [identity.communityServerId, identity.credentialId],
      );
      const server = locked.rows[0];
      if (!server) { await client.query("ROLLBACK"); open = false; return { status: "not_found" }; }
      // Recheck the credential in a fresh statement after acquiring the server lock.
      // This closes the race where this request's initial JOIN snapshot predates revocation.
      const activeCredential = await client.query(
        "SELECT 1 FROM community_agent_credentials WHERE community_server_id = $1::uuid " +
        "AND credential_id = $2::uuid AND revoked_at IS NULL",
        [identity.communityServerId, identity.credentialId],
      );
      if (activeCredential.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return { status: "not_found" };
      }
      const currentGeneration = server.process_generation?.toLowerCase() ?? null;
      const incomingGeneration = heartbeat.processGeneration.toLowerCase();
      const isNewGeneration = currentGeneration !== incomingGeneration;
      if (isNewGeneration) {
        const priorGeneration = await client.query(
          "SELECT 1 FROM community_agent_process_generations " +
          "WHERE community_server_id = $1::uuid AND process_generation = $2::uuid AND retired_at IS NOT NULL",
          [identity.communityServerId, incomingGeneration],
        );
        if (priorGeneration.rowCount === 1) {
          await client.query("ROLLBACK"); open = false; return { status: "stale_generation" };
        }
      }
      if (!isNewGeneration && BigInt(heartbeat.sequence) <= BigInt(server.heartbeat_sequence)) {
        await client.query("ROLLBACK"); open = false; return { status: "stale_sequence" };
      }
      if (isNewGeneration) {
        await client.query(
          "UPDATE community_agent_process_generations SET retired_at = clock_timestamp() " +
          "WHERE community_server_id = $1::uuid AND retired_at IS NULL",
          [identity.communityServerId],
        );
        await client.query(
          "INSERT INTO community_agent_process_generations " +
          "(community_server_id, process_generation, last_sequence) VALUES ($1::uuid, $2::uuid, $3) " +
          "ON CONFLICT (community_server_id, process_generation) DO UPDATE SET " +
          "first_seen_at = clock_timestamp(), last_seen_at = clock_timestamp(), last_sequence = EXCLUDED.last_sequence, retired_at = NULL",
          [identity.communityServerId, incomingGeneration, heartbeat.sequence],
        );
      } else {
        await client.query(
          "UPDATE community_agent_process_generations SET last_seen_at = clock_timestamp(), last_sequence = $3 " +
          "WHERE community_server_id = $1::uuid AND process_generation = $2::uuid AND retired_at IS NULL",
          [identity.communityServerId, incomingGeneration, heartbeat.sequence],
        );
      }
      const updated = await client.query<{ last_seen_at: Date }>(
        "UPDATE community_servers SET last_seen_at = clock_timestamp(), agent_version = $2, protocol_version = 1, " +
        "process_generation = $3::uuid, heartbeat_sequence = $4, server_process_state = $5, " +
        "server_build = $6, current_map = $7, current_mode = $8, player_count = $9, " +
        "cpu_percent = $10, memory_bytes = $11, disk_free_bytes = $12 " +
        "WHERE community_server_id = $1::uuid RETURNING last_seen_at",
        [identity.communityServerId, heartbeat.agentVersion, incomingGeneration,
          heartbeat.sequence, heartbeat.processState, heartbeat.build ?? null, heartbeat.map ?? null,
          heartbeat.mode ?? null, heartbeat.playerCount ?? null, heartbeat.cpuPercent ?? null,
          heartbeat.memoryBytes ?? null, heartbeat.diskFreeBytes ?? null],
      );
      await client.query("COMMIT"); open = false;
      return { status: "accepted", serverTime: new Date(updated.rows[0]!.last_seen_at).toISOString() };
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async pollCommand(
    identity: { communityServerId: string; credentialId: string },
    processGeneration: string,
  ): Promise<CommunityAgentCommand | "stale_generation" | null> {
    if (!UUID.test(identity.communityServerId) || !UUID.test(identity.credentialId) || !UUID.test(processGeneration)) {
      throw new TypeError("Invalid Agent command poll identity.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      const server = await client.query<{ process_generation: string | null }>(
        "SELECT server.process_generation FROM community_servers AS server JOIN community_agent_credentials AS credential " +
        "ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid AND credential.credential_id = $2::uuid " +
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server",
        [identity.communityServerId, identity.credentialId],
      );
      if (server.rowCount !== 1) { await client.query("ROLLBACK"); open = false; return null; }
      // Recheck after the server lock so credential revocation is linearized with polling.
      const activeCredential = await client.query(
        "SELECT 1 FROM community_agent_credentials WHERE community_server_id = $1::uuid " +
        "AND credential_id = $2::uuid AND revoked_at IS NULL",
        [identity.communityServerId, identity.credentialId],
      );
      if (activeCredential.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return null;
      }
      if (server.rows[0]?.process_generation?.toLowerCase() !== processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "stale_generation";
      }
      await client.query(
        "UPDATE community_server_commands SET status = 'expired', completed_at = clock_timestamp(), " +
        "last_transition_at = clock_timestamp() WHERE community_server_id = $1::uuid " +
        "AND status = 'queued' AND expires_at <= clock_timestamp()",
        [identity.communityServerId],
      );
      const queued = await client.query<{
        command_id: string; community_server_id: string; idempotency_key: string;
        operation: CommunityAgentOperation; parameters: Record<string, unknown>; created_at: Date; expires_at: Date;
      }>(
        "SELECT command_id, community_server_id, idempotency_key, operation, parameters, created_at, expires_at FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid AND status = 'queued' AND expires_at > clock_timestamp() " +
        "ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED",
        [identity.communityServerId],
      );
      const command = queued.rows[0];
      if (!command) { await client.query("COMMIT"); open = false; return null; }
      const delivered = await client.query(
        "UPDATE community_server_commands SET status = 'delivered', delivered_at = clock_timestamp(), " +
        "delivered_process_generation = $2::uuid, last_transition_at = clock_timestamp() " +
        "WHERE command_id = $1::uuid AND status = 'queued'",
        [command.command_id, processGeneration],
      );
      if (delivered.rowCount !== 1) throw new Error("Command delivery state changed while locked.");
      await client.query("COMMIT"); open = false;
      return {
        commandId: command.command_id,
        communityServerId: command.community_server_id,
        operation: command.operation,
        issuedAt: new Date(command.created_at).toISOString(),
        expiresAt: new Date(command.expires_at).toISOString(),
        idempotencyKey: command.idempotency_key,
        parameters: command.parameters,
        protocolVersion: 1,
      };
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async acknowledgeCommand(input: {
    identity: { communityServerId: string; credentialId: string };
    processGeneration: string; commandId: string; accepted: boolean; reasonCode?: string;
  }): Promise<CommunityAgentAckResult> {
    if (!UUID.test(input.identity.communityServerId) || !UUID.test(input.identity.credentialId) ||
        !UUID.test(input.processGeneration) || !UUID.test(input.commandId) || typeof input.accepted !== "boolean" ||
        (input.reasonCode !== undefined && (typeof input.reasonCode !== "string" || !RESULT_CODE.test(input.reasonCode)))) {
      throw new TypeError("Invalid command acknowledgement.");
    }
    const next = input.accepted ? "accepted" : "rejected";
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      // Global lock order is server -> credential -> command, matching owner revoke/rotate.
      const serverLock = await client.query(
        "SELECT process_generation FROM community_servers WHERE community_server_id = $1::uuid " +
        "AND revoked_at IS NULL FOR UPDATE",
        [input.identity.communityServerId],
      );
      if (serverLock.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      const activeCredential = await client.query(
        "SELECT 1 FROM community_agent_credentials WHERE community_server_id = $1::uuid " +
        "AND credential_id = $2::uuid AND revoked_at IS NULL",
        [input.identity.communityServerId, input.identity.credentialId],
      );
      if (activeCredential.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      await client.query(
        "UPDATE community_server_commands SET status = 'expired', completed_at = clock_timestamp(), " +
        "last_transition_at = clock_timestamp() WHERE command_id = $1::uuid AND community_server_id = $2::uuid " +
        "AND status IN ('delivered','accepted','running') AND expires_at <= clock_timestamp()",
        [input.commandId, input.identity.communityServerId],
      );
      const result = await client.query<{ status: string; delivered_process_generation: string }>(
        "SELECT command.status, command.delivered_process_generation " +
        "FROM community_server_commands AS command JOIN community_servers AS server " +
        "ON server.community_server_id = command.community_server_id " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE command.command_id = $1::uuid AND server.community_server_id = $2::uuid " +
        "AND credential.credential_id = $3::uuid AND credential.revoked_at IS NULL AND server.revoked_at IS NULL " +
        "AND server.process_generation = $4::uuid FOR UPDATE OF command, server",
        [input.commandId, input.identity.communityServerId, input.identity.credentialId, input.processGeneration],
      );
      const row = result.rows[0];
      if (!row) { await client.query("ROLLBACK"); open = false; return "not_found"; }
      if (row.delivered_process_generation?.toLowerCase() !== input.processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
      if (row.status === next) { await client.query("COMMIT"); open = false; return "duplicate"; }
      if (row.status !== "delivered") { await client.query("ROLLBACK"); open = false; return "conflict"; }
      await client.query(
        "UPDATE community_server_commands SET status = $2, result_code = $3, acknowledged_at = clock_timestamp(), " +
        "last_transition_at = clock_timestamp(), completed_at = CASE WHEN $2 = 'rejected' THEN clock_timestamp() ELSE completed_at END " +
        "WHERE command_id = $1::uuid",
        [input.commandId, next, input.reasonCode ?? null],
      );
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, event_type, command_id, outcome_code) " +
        "VALUES ($1::uuid, 'command.acknowledged', $2::uuid, $3)",
        [input.identity.communityServerId, input.commandId, next],
      );
      await client.query("COMMIT"); open = false;
      return "updated";
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async reportCommandResult(input: {
    identity: { communityServerId: string; credentialId: string };
    processGeneration: string; commandId: string;
    state: "running" | "succeeded" | "failed";
    resultCode?: string; safeMessage?: string;
  }): Promise<CommunityAgentAckResult> {
    if (!UUID.test(input.identity.communityServerId) || !UUID.test(input.identity.credentialId) ||
        !UUID.test(input.processGeneration) || !UUID.test(input.commandId) ||
        !["running", "succeeded", "failed"].includes(input.state) ||
        (input.resultCode !== undefined && (typeof input.resultCode !== "string" || !RESULT_CODE.test(input.resultCode))) ||
        (input.safeMessage !== undefined && (input.safeMessage.length > 1000 || /[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]/.test(input.safeMessage)))) {
      throw new TypeError("Invalid command result.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      // Acquire the server lock before any command row to avoid lock inversion with credential changes.
      const serverLock = await client.query(
        "SELECT process_generation FROM community_servers WHERE community_server_id = $1::uuid " +
        "AND revoked_at IS NULL FOR UPDATE",
        [input.identity.communityServerId],
      );
      if (serverLock.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      const activeCredential = await client.query(
        "SELECT 1 FROM community_agent_credentials WHERE community_server_id = $1::uuid " +
        "AND credential_id = $2::uuid AND revoked_at IS NULL",
        [input.identity.communityServerId, input.identity.credentialId],
      );
      if (activeCredential.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      await client.query(
        "UPDATE community_server_commands SET status = 'expired', completed_at = clock_timestamp(), " +
        "last_transition_at = clock_timestamp() WHERE command_id = $1::uuid AND community_server_id = $2::uuid " +
        "AND status IN ('delivered','accepted','running') AND expires_at <= clock_timestamp()",
        [input.commandId, input.identity.communityServerId],
      );
      const result = await client.query<{ status: string; delivered_process_generation: string }>(
        "SELECT command.status, command.delivered_process_generation " +
        "FROM community_server_commands AS command JOIN community_servers AS server " +
        "ON server.community_server_id = command.community_server_id " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE command.command_id = $1::uuid AND server.community_server_id = $2::uuid " +
        "AND credential.credential_id = $3::uuid AND credential.revoked_at IS NULL AND server.revoked_at IS NULL " +
        "AND server.process_generation = $4::uuid FOR UPDATE OF command, server",
        [input.commandId, input.identity.communityServerId, input.identity.credentialId, input.processGeneration],
      );
      const row = result.rows[0];
      if (!row) { await client.query("ROLLBACK"); open = false; return "not_found"; }
      if (row.delivered_process_generation?.toLowerCase() !== input.processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
      if (row.status === input.state) { await client.query("COMMIT"); open = false; return "duplicate"; }
      const allowed = input.state === "running"
        ? row.status === "accepted"
        : row.status === "running" || row.status === "accepted";
      if (!allowed) { await client.query("ROLLBACK"); open = false; return "conflict"; }
      await client.query(
        "UPDATE community_server_commands SET status = $2, result_code = $3, safe_message = $4, " +
        "started_at = CASE WHEN $2 = 'running' THEN COALESCE(started_at, clock_timestamp()) ELSE started_at END, " +
        "completed_at = CASE WHEN $2 IN ('succeeded','failed') THEN clock_timestamp() ELSE completed_at END, " +
        "last_transition_at = clock_timestamp() WHERE command_id = $1::uuid",
        [input.commandId, input.state, input.resultCode ?? null, input.safeMessage ?? null],
      );
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, event_type, command_id, outcome_code) " +
        "VALUES ($1::uuid, 'command.result', $2::uuid, $3)",
        [input.identity.communityServerId, input.commandId, input.state],
      );
      await client.query("COMMIT"); open = false;
      return "updated";
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async listOwnedServers(accountId: string, limit = 50): Promise<Array<{
    communityServerId: string; displayName: string; createdAt: string; lastSeenAt: string | null;
    agentVersion: string | null; protocolVersion: number; processState: CommunityAgentProcessState;
    build: string | null; map: string | null; mode: string | null; playerCount: number | null;
    cpuPercent: number | null; memoryBytes: string | null; diskFreeBytes: string | null;
  }>> {
    if (!ACCOUNT.test(accountId) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("Invalid owned community server list request.");
    }
    const result = await this.pool.query<{
      community_server_id: string; display_name: string; created_at: Date; last_seen_at: Date | null;
      agent_version: string | null; protocol_version: number; server_process_state: CommunityAgentProcessState;
      server_build: string | null; current_map: string | null; current_mode: string | null;
      player_count: number | null; cpu_percent: string | null; memory_bytes: string | null; disk_free_bytes: string | null;
    }>(
      "SELECT community_server_id, display_name, created_at, last_seen_at, agent_version, protocol_version, " +
      "server_process_state, server_build, current_map, current_mode, player_count, cpu_percent::text, " +
      "memory_bytes::text, disk_free_bytes::text FROM community_servers " +
      "WHERE owner_account_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC, community_server_id DESC LIMIT $2",
      [accountId, limit],
    );
    return result.rows.map(row => ({
      communityServerId: row.community_server_id, displayName: row.display_name,
      createdAt: row.created_at.toISOString(), lastSeenAt: row.last_seen_at?.toISOString() ?? null,
      agentVersion: row.agent_version, protocolVersion: row.protocol_version,
      processState: row.server_process_state, build: row.server_build, map: row.current_map,
      mode: row.current_mode, playerCount: row.player_count, cpuPercent: row.cpu_percent === null ? null : Number(row.cpu_percent),
      memoryBytes: row.memory_bytes, diskFreeBytes: row.disk_free_bytes,
    }));
  }

  async getOwnedServer(accountId: string, communityServerId: string): Promise<{
    communityServerId: string; displayName: string; createdAt: string; lastSeenAt: string | null;
    agentVersion: string | null; protocolVersion: number; processState: CommunityAgentProcessState;
    build: string | null; map: string | null; mode: string | null; playerCount: number | null;
    cpuPercent: number | null; memoryBytes: string | null; diskFreeBytes: string | null;
    credentialStatus: "active" | "revoked" | "missing";
  } | null> {
    if (!ACCOUNT.test(accountId) || !UUID.test(communityServerId)) {
      throw new TypeError("Invalid owned community server detail request.");
    }
    const result = await this.pool.query<{
      community_server_id: string; display_name: string; created_at: Date; last_seen_at: Date | null;
      agent_version: string | null; protocol_version: number; server_process_state: CommunityAgentProcessState;
      server_build: string | null; current_map: string | null; current_mode: string | null;
      player_count: number | null; cpu_percent: string | null; memory_bytes: string | null; disk_free_bytes: string | null;
      credential_status: "active" | "revoked" | "missing";
    }>(
      "SELECT server.community_server_id, server.display_name, server.created_at, server.last_seen_at, " +
      "server.agent_version, server.protocol_version, server.server_process_state, server.server_build, " +
      "server.current_map, server.current_mode, server.player_count, server.cpu_percent::text, " +
      "server.memory_bytes::text, server.disk_free_bytes::text, " +
      "CASE WHEN server.revoked_at IS NOT NULL THEN 'revoked' " +
      "WHEN EXISTS (SELECT 1 FROM community_agent_credentials credential WHERE credential.community_server_id = server.community_server_id AND credential.revoked_at IS NULL) THEN 'active' " +
      "ELSE 'missing' END AS credential_status " +
      "FROM community_servers server WHERE server.community_server_id = $1::uuid " +
      "AND server.owner_account_id = $2",
      [communityServerId, accountId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      communityServerId: row.community_server_id, displayName: row.display_name,
      createdAt: row.created_at.toISOString(), lastSeenAt: row.last_seen_at?.toISOString() ?? null,
      agentVersion: row.agent_version, protocolVersion: row.protocol_version,
      processState: row.server_process_state, build: row.server_build, map: row.current_map,
      mode: row.current_mode, playerCount: row.player_count, cpuPercent: row.cpu_percent === null ? null : Number(row.cpu_percent),
      memoryBytes: row.memory_bytes, diskFreeBytes: row.disk_free_bytes, credentialStatus: row.credential_status,
    };
  }

  private async cancelCommandsForCredentialChange(
    client: PoolClient, communityServerId: string, actorAccountId: string,
  ): Promise<number> {
    const active = await client.query<{ command_id: string; previous_status: string }>(
      "SELECT command_id, status AS previous_status FROM community_server_commands " +
      "WHERE community_server_id = $1::uuid AND status IN ('queued','delivered','accepted','running') " +
      "FOR UPDATE",
      [communityServerId],
    );
    if (active.rowCount === 0) return 0;
    await client.query(
      "UPDATE community_server_commands SET status = 'cancelled', result_code = 'credential_revoked', " +
      "safe_message = 'Agent credential changed; execution outcome may be unknown.', " +
      "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
      "WHERE community_server_id = $1::uuid AND status IN ('queued','delivered','accepted','running')",
      [communityServerId],
    );
    for (const command of active.rows) {
      await client.query(
        "INSERT INTO community_server_audit_events " +
        "(community_server_id, actor_account_id, event_type, command_id, outcome_code) " +
        "VALUES ($1::uuid, $2, 'command.cancelled', $3::uuid, $4)",
        [communityServerId, actorAccountId, command.command_id,
          command.previous_status === "queued" ? "not_started" : "execution_unknown"],
      );
    }
    return active.rowCount ?? active.rows.length;
  }

  async revokeOwnedAgentCredential(input: {
    accountId: string; communityServerId: string;
  }): Promise<{ status: "revoked" | "already_revoked"; cancelledCommands: number }> {
    if (!ACCOUNT.test(input.accountId) || !UUID.test(input.communityServerId)) {
      throw new TypeError("Invalid Agent credential revocation request.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      const server = await client.query(
        "SELECT community_server_id FROM community_servers WHERE community_server_id = $1::uuid " +
        "AND owner_account_id = $2 AND revoked_at IS NULL FOR UPDATE",
        [input.communityServerId, input.accountId],
      );
      if (server.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false;
        throw new Error("COMMUNITY_SERVER_NOT_FOUND");
      }
      const revoked = await client.query<{ credential_id: string }>(
        "UPDATE community_agent_credentials SET revoked_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid AND revoked_at IS NULL RETURNING credential_id",
        [input.communityServerId],
      );
      const cancelledCommands = await this.cancelCommandsForCredentialChange(
        client, input.communityServerId, input.accountId,
      );
      if (revoked.rowCount === 1) {
        await client.query(
          "INSERT INTO community_server_audit_events (community_server_id, actor_account_id, event_type) " +
          "VALUES ($1::uuid, $2, 'agent.credential.revoked')",
          [input.communityServerId, input.accountId],
        );
      }
      await client.query("COMMIT"); open = false;
      return { status: revoked.rowCount === 1 ? "revoked" : "already_revoked", cancelledCommands };
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async rotateOwnedAgentCredential(input: {
    accountId: string; communityServerId: string; idempotencyKey: string; agentCredential: string;
  }): Promise<{ status: "rotated" | "existing" | "superseded" | "conflict"; credentialId: string | null; cancelledCommands: number }> {
    if (!ACCOUNT.test(input.accountId) || !UUID.test(input.communityServerId) ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(input.idempotencyKey) ||
        !TOKEN.test(input.agentCredential)) {
      throw new TypeError("Invalid Agent credential rotation request.");
    }
    const tokenDigest = sha256(input.agentCredential);
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      const server = await client.query(
        "SELECT community_server_id FROM community_servers WHERE community_server_id = $1::uuid " +
        "AND owner_account_id = $2 AND revoked_at IS NULL FOR UPDATE",
        [input.communityServerId, input.accountId],
      );
      if (server.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false;
        throw new Error("COMMUNITY_SERVER_NOT_FOUND");
      }
      const prior = await client.query<{
        credential_id: string; token_digest: string; credential_revoked_at: Date | null;
      }>(
        "SELECT request.credential_id, encode(request.token_digest, 'hex') AS token_digest, " +
        "credential.revoked_at AS credential_revoked_at " +
        "FROM community_agent_credential_rotation_requests request " +
        "JOIN community_agent_credentials credential ON credential.credential_id = request.credential_id " +
        // The server row is already locked above, serializing all rotations for this server.
        // Avoid SELECT FOR UPDATE here so the API role needs no UPDATE privilege on this append-only table.
        "WHERE request.community_server_id = $1::uuid AND request.idempotency_key = $2",
        [input.communityServerId, input.idempotencyKey],
      );
      const previous = prior.rows[0];
      if (previous) {
        const same = previous.token_digest === tokenDigest;
        await client.query("COMMIT"); open = false;
        return {
          status: !same ? "conflict" : previous.credential_revoked_at === null ? "existing" : "superseded",
          credentialId: same ? previous.credential_id : null,
          cancelledCommands: 0,
        };
      }

      await client.query(
        "UPDATE community_agent_credentials SET revoked_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid AND revoked_at IS NULL",
        [input.communityServerId],
      );
      const cancelledCommands = await this.cancelCommandsForCredentialChange(
        client, input.communityServerId, input.accountId,
      );
      const credentialId = randomUUID();
      await client.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [credentialId, input.communityServerId, tokenDigest],
      );
      await client.query(
        "INSERT INTO community_agent_credential_rotation_requests " +
        "(community_server_id, idempotency_key, credential_id, token_digest, actor_account_id) " +
        "VALUES ($1::uuid, $2, $3::uuid, decode($4, 'hex'), $5)",
        [input.communityServerId, input.idempotencyKey, credentialId, tokenDigest, input.accountId],
      );
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, actor_account_id, event_type) " +
        "VALUES ($1::uuid, $2, 'agent.credential.rotated')",
        [input.communityServerId, input.accountId],
      );
      await client.query("COMMIT"); open = false;
      return { status: "rotated", credentialId, cancelledCommands };
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async consumeRateLimit(input: {
    scopeType: "account" | "client" | "credential";
    scopeValue: string;
    action: "pairing_create" | "pairing_redeem" | "heartbeat" | "poll" | "ack" | "result" | "owner_command" | "owner_credential_revoke" | "owner_credential_rotate";
    maxRequests: number;
  }): Promise<boolean> {
    if (!["account", "client", "credential"].includes(input.scopeType) ||
        !["pairing_create", "pairing_redeem", "heartbeat", "poll", "ack", "result", "owner_command", "owner_credential_revoke", "owner_credential_rotate"].includes(input.action) ||
        typeof input.scopeValue !== "string" || input.scopeValue.length < 1 || input.scopeValue.length > 512 ||
        !Number.isSafeInteger(input.maxRequests) || input.maxRequests < 1 || input.maxRequests > 10000) {
      throw new TypeError("Invalid Community Agent rate-limit request.");
    }
    const scopeHash = createHash("sha256").update(this.config.rateLimitPepper, "utf8")
      .update("\0").update(input.scopeValue, "utf8").digest("hex");
    const result = await this.pool.query<{ allowed: boolean }>(
      "WITH bucket AS (SELECT date_bin(make_interval(secs => $4::integer), clock_timestamp(), " +
      "TIMESTAMPTZ '1970-01-01 00:00:00+00') AS window_started_at), " +
      "upserted AS (INSERT INTO community_agent_rate_limit_buckets " +
      "(scope_type, scope_hash, action, window_started_at, request_count) " +
      "SELECT $1, $2::char(64), $3, window_started_at, 1 FROM bucket " +
      "ON CONFLICT (scope_type, scope_hash, action, window_started_at) " +
      "DO UPDATE SET request_count = community_agent_rate_limit_buckets.request_count + 1 " +
      "RETURNING request_count) SELECT request_count <= $5::integer AS allowed FROM upserted",
      [input.scopeType, scopeHash, input.action, this.rateLimitWindowSeconds, input.maxRequests],
    );
    return result.rows[0]?.allowed === true;
  }

  async createOwnerCommand(input: {
    accountId: string; communityServerId: string; idempotencyKey: string;
    operation: CommunityAgentOperation; parameters?: Record<string, unknown>;
  }): Promise<{ commandId: string; status: "queued" | "existing" | "conflict" }> {
    if (!ACCOUNT.test(input.accountId) || !UUID.test(input.communityServerId) ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(input.idempotencyKey) ||
        !["server.start", "server.stop", "server.restart", "server.update", "server.status.refresh"].includes(input.operation) ||
        (input.parameters !== undefined && (typeof input.parameters !== "object" || input.parameters === null || Array.isArray(input.parameters)))) {
      throw new TypeError("Invalid owner command.");
    }
    if (input.operation === "server.update") {
      throw new TypeError("server.update is disabled until signed artifact verification and rollback are implemented.");
    }
    if (!validOwnerCommandParameters(input.operation, input.parameters)) {
      throw new TypeError("Invalid parameters for community server operation.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      const server = await client.query(
        "SELECT community_server_id FROM community_servers WHERE community_server_id = $1::uuid " +
        "AND owner_account_id = $2 AND revoked_at IS NULL FOR UPDATE",
        [input.communityServerId, input.accountId],
      );
      if (server.rowCount !== 1) { await client.query("ROLLBACK"); open = false; throw new Error("COMMUNITY_SERVER_NOT_FOUND"); }
      const prior = await client.query<{ command_id: string; operation: string; parameters: Record<string, unknown> }>(
        "SELECT command_id, operation, parameters FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid AND idempotency_key = $2",
        [input.communityServerId, input.idempotencyKey],
      );
      const existing = prior.rows[0];
      if (existing) {
        const same = existing.operation === input.operation &&
          JSON.stringify(existing.parameters) === JSON.stringify(input.parameters ?? {});
        await client.query("COMMIT"); open = false;
        return { commandId: existing.command_id, status: same ? "existing" : "conflict" };
      }
      const commandId = randomUUID();
      await client.query(
        "INSERT INTO community_server_commands " +
        "(command_id, community_server_id, actor_account_id, idempotency_key, operation, parameters, expires_at) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, clock_timestamp() + ($7 * INTERVAL '1 second'))",
        [commandId, input.communityServerId, input.accountId, input.idempotencyKey,
          input.operation, JSON.stringify(input.parameters ?? {}), this.commandLifetimeSeconds],
      );
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, actor_account_id, event_type, command_id) " +
        "VALUES ($1::uuid, $2, 'command.queued', $3::uuid)",
        [input.communityServerId, input.accountId, commandId],
      );
      await client.query("COMMIT"); open = false;
      return { commandId, status: "queued" };
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
