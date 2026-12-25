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
export type CommunityServerRegion =
  | "europe" | "north_america" | "south_america" | "asia" | "oceania" | "middle_east" | "africa" | "unknown";


export interface CommunityServerListingInput {
  enabled: boolean;
  address: string | null;
  gamePort: number | null;
  queryPort: number | null;
  maxPlayers: number | null;
  region: CommunityServerRegion;
  passwordProtected: boolean;
  tags: string[];
}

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
  deliveryLeaseSeconds?: number;
  rateLimitWindowSeconds?: number;
  rateLimitPepper: string;
}

/** PostgreSQL source of truth for community VPS Agent enrollment and command lifecycle. */
export class PostgresCommunityAgentStore {
  private readonly pairingLifetimeSeconds: number;
  private readonly commandLifetimeSeconds: number;
  private readonly deliveryLeaseSeconds: number;
  private readonly rateLimitWindowSeconds: number;

  constructor(private readonly pool: Pool, private readonly config: CommunityAgentStoreConfig) {
    this.pairingLifetimeSeconds = config.pairingLifetimeSeconds ?? 600;
    this.commandLifetimeSeconds = config.commandLifetimeSeconds ?? 120;
    this.deliveryLeaseSeconds = config.deliveryLeaseSeconds ?? 30;
    this.rateLimitWindowSeconds = config.rateLimitWindowSeconds ?? 60;
    if (!Number.isSafeInteger(this.pairingLifetimeSeconds) || this.pairingLifetimeSeconds < 60 || this.pairingLifetimeSeconds > 1800) {
      throw new TypeError("Pairing lifetime must be from 60 to 1800 seconds.");
    }
    if (!Number.isSafeInteger(this.commandLifetimeSeconds) || this.commandLifetimeSeconds < 15 || this.commandLifetimeSeconds > 900) {
      throw new TypeError("Command lifetime must be from 15 to 900 seconds.");
    }
    if (!Number.isSafeInteger(this.deliveryLeaseSeconds) || this.deliveryLeaseSeconds < 10 || this.deliveryLeaseSeconds > 300) {
      throw new TypeError("Command delivery lease must be from 10 to 300 seconds.");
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

  createAgentToken(): { token: string; digest: string; credentialId: string } {
    const token = "psza_" + randomBytes(32).toString("base64url");
    return { token, digest: sha256(token), credentialId: randomUUID() };
  }

  async insertPairingChallenge(input: {
    challengeId: string; codeDigest: string; accountId: string; serverLabel: string; expiresAt: string;
  }): Promise<void> {
    if (!UUID.test(input.challengeId) || !DIGEST.test(input.codeDigest) ||
        !ACCOUNT.test(input.accountId) || !LABEL.test(input.serverLabel.trim()) ||
        input.serverLabel.trim().length < 1 || !Number.isFinite(Date.parse(input.expiresAt))) {
      throw new TypeError("Invalid community Agent pairing challenge.");
    }
    await this.pool.query(
      "INSERT INTO community_agent_pairing_challenges " +
      "(challenge_id, code_digest, account_id, server_label, expires_at) " +
      "VALUES ($1::uuid, decode($2, 'hex'), $3, $4, $5)",
      [input.challengeId, input.codeDigest, input.accountId, input.serverLabel.trim(), input.expiresAt],
    );
  }

  async redeemPairingChallenge(input: {
    codeDigest: string; communityServerId: string; credentialId: string; tokenDigest: string;
  }): Promise<{ communityServerId: string; credentialId: string; ownerAccountId: string } | null> {
    if (!DIGEST.test(input.codeDigest) || !UUID.test(input.communityServerId) ||
        !UUID.test(input.credentialId) || !DIGEST.test(input.tokenDigest)) {
      throw new TypeError("Invalid Agent enrollment input.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const challenge = await client.query<{
        account_id: string; server_label: string;
      }>(
        "SELECT account_id, server_label FROM community_agent_pairing_challenges " +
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
        "WHERE code_digest = decode($1, 'hex') AND consumed_at IS NULL AND revoked_at IS NULL " +
        "AND expires_at > clock_timestamp()",
        [input.codeDigest],
      );
      if (consumed.rowCount !== 1) throw new Error("Pairing challenge redemption lost its lock.");
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, actor_account_id, event_type) " +
        "VALUES ($1::uuid, $2, 'agent.enrolled')",
        [input.communityServerId, row.account_id],
      );
      await client.query("COMMIT"); open = false;
      return { communityServerId: input.communityServerId, credentialId: input.credentialId, ownerAccountId: row.account_id };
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
      "UPDATE community_agent_credentials AS credential SET last_used_at = clock_timestamp() " +
      "FROM community_servers AS server WHERE credential.token_digest = decode($1, 'hex') " +
      "AND credential.community_server_id = server.community_server_id " +
      "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL " +
      "RETURNING credential.community_server_id, credential.credential_id",
      [digest],
    );
    const row = result.rows[0];
    return row ? { communityServerId: row.community_server_id, credentialId: row.credential_id } : null;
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
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server, credential",
        [identity.communityServerId, identity.credentialId],
      );
      const server = locked.rows[0];
      if (!server) { await client.query("ROLLBACK"); open = false; return { status: "not_found" }; }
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
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server, credential",
        [identity.communityServerId, identity.credentialId],
      );
      if (server.rowCount !== 1) { await client.query("ROLLBACK"); open = false; return null; }
      if (server.rows[0]?.process_generation?.toLowerCase() !== processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "stale_generation";
      }
      await client.query(
        "UPDATE community_server_commands SET status = 'expired', completed_at = clock_timestamp(), " +
        "last_transition_at = clock_timestamp() WHERE community_server_id = $1::uuid " +
        "AND status IN ('queued','delivered','accepted','running') AND expires_at <= clock_timestamp()",
        [identity.communityServerId],
      );
      // Only unacknowledged deliveries are reclaimable. An accepted/running
      // command is never redelivered because the Agent may already be executing it.
      // A new server process generation may reclaim immediately; otherwise wait
      // for the delivery lease to expire before making the same command ID visible.
      await client.query(
        "UPDATE community_server_commands SET status = 'queued', delivered_at = NULL, " +
        "delivered_process_generation = NULL, last_transition_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid AND status = 'delivered' " +
        "AND expires_at > clock_timestamp() AND " +
        "(delivered_process_generation IS DISTINCT FROM $2::uuid OR " +
        "last_transition_at <= clock_timestamp() - ($3 * INTERVAL '1 second'))",
        [identity.communityServerId, processGeneration, this.deliveryLeaseSeconds],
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
      // Lock the server before touching command rows. Poll, acknowledgement,
      // result reporting and credential changes must use the same lock order.
      const activeServer = await client.query<{ process_generation: string | null }>(
        "SELECT server.process_generation FROM community_servers AS server " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid AND credential.credential_id = $2::uuid " +
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server, credential",
        [input.identity.communityServerId, input.identity.credentialId],
      );
      if (activeServer.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      const expired = await client.query(
        "UPDATE community_server_commands SET status = 'expired', completed_at = clock_timestamp(), " +
        "last_transition_at = clock_timestamp() WHERE command_id = $1::uuid AND community_server_id = $2::uuid " +
        "AND status IN ('delivered','accepted','running') AND expires_at <= clock_timestamp() " +
        "RETURNING command_id",
        [input.commandId, input.identity.communityServerId],
      );
      if (expired.rowCount === 1) {
        // Persist expiry before returning conflict; rolling back here would
        // restore the expired command to an active state.
        await client.query("COMMIT"); open = false; return "conflict";
      }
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
      // Persist the expiry transition before returning the expected conflict.
      // Rolling back here would restore the command to delivered.
      if (row.status === "expired") { await client.query("COMMIT"); open = false; return "conflict"; }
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
        (input.safeMessage !== undefined && (input.safeMessage.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.safeMessage)))) {
      throw new TypeError("Invalid command result.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN"); open = true;
      // Lock the server before touching command rows. Poll, acknowledgement,
      // result reporting and credential changes must use the same lock order.
      const activeServer = await client.query<{ process_generation: string | null }>(
        "SELECT server.process_generation FROM community_servers AS server " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid AND credential.credential_id = $2::uuid " +
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server, credential",
        [input.identity.communityServerId, input.identity.credentialId],
      );
      if (activeServer.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      const expired = await client.query(
        "UPDATE community_server_commands SET status = 'expired', completed_at = clock_timestamp(), " +
        "last_transition_at = clock_timestamp() WHERE command_id = $1::uuid AND community_server_id = $2::uuid " +
        "AND status IN ('delivered','accepted','running') AND expires_at <= clock_timestamp() " +
        "RETURNING command_id",
        [input.commandId, input.identity.communityServerId],
      );
      if (expired.rowCount === 1) {
        // Persist expiry before returning conflict; rolling back here would
        // restore the expired command to an active state.
        await client.query("COMMIT"); open = false; return "conflict";
      }
      const result = await client.query<{ status: string; delivered_process_generation: string }>(
        "SELECT command.status, command.delivered_process_generation " +
        "FROM community_server_commands AS command JOIN community_servers AS server " +
        "ON server.community_server_id = command.community_server_id " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE command.command_id = $1::uuid AND server.community_server_id = $2::uuid " +
        "AND credential.credential_id = $3::uuid AND credential.revoked_at IS NULL AND server.revoked_at IS NULL " +
        "AND command.delivered_process_generation = $4::uuid FOR UPDATE OF command, server",
        [input.commandId, input.identity.communityServerId, input.identity.credentialId, input.processGeneration],
      );
      const row = result.rows[0];
      if (!row) { await client.query("ROLLBACK"); open = false; return "not_found"; }
      // Persist the expiry transition before returning the expected conflict.
      // Rolling back here would restore the command to delivered.
      if (row.status === "expired") { await client.query("COMMIT"); open = false; return "conflict"; }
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



  async updateOwnerServerListing(input: {
    accountId: string;
    communityServerId: string;
    listing: CommunityServerListingInput;
  }): Promise<boolean> {
    if (!ACCOUNT.test(input.accountId) || !UUID.test(input.communityServerId)) {
      throw new TypeError("Invalid community server owner or ID.");
    }
    const listing = input.listing;
    if (typeof listing.enabled !== "boolean" ||
        !(listing.address === null || (typeof listing.address === "string" && listing.address.length <= 253)) ||
        !(listing.gamePort === null || (Number.isSafeInteger(listing.gamePort) && listing.gamePort >= 1 && listing.gamePort <= 65535)) ||
        !(listing.queryPort === null || (Number.isSafeInteger(listing.queryPort) && listing.queryPort >= 1 && listing.queryPort <= 65535)) ||
        !(listing.maxPlayers === null || (Number.isSafeInteger(listing.maxPlayers) && listing.maxPlayers >= 1 && listing.maxPlayers <= 512)) ||
        !["europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa", "unknown"].includes(listing.region) ||
        typeof listing.passwordProtected !== "boolean" ||
        !Array.isArray(listing.tags) || listing.tags.length > 32 ||
        listing.tags.some(tag => typeof tag !== "string" || !/^[A-Za-z0-9_-]{1,24}$/.test(tag))) {
      throw new TypeError("Invalid community server public listing.");
    }
    if (listing.enabled && (!listing.address || listing.gamePort === null || listing.maxPlayers === null)) {
      throw new TypeError("Enabled public listing requires address, game port and max players.");
    }
    const result = await this.pool.query<{ community_server_id: string }>(
      "WITH updated AS (" +
      "UPDATE community_servers SET is_listed = $3, public_address = $4, game_port = $5, " +
      "query_port = $6, max_players = $7, region = $8, password_protected = $9, tags = $10 " +
      "WHERE community_server_id = $1::uuid AND owner_account_id = $2 AND revoked_at IS NULL " +
      "RETURNING community_server_id" +
      "), audited AS (" +
      "INSERT INTO community_server_audit_events " +
      "(community_server_id, actor_account_id, event_type, outcome_code) " +
      "SELECT community_server_id, $2, 'community_server.listing.updated', " +
      "CASE WHEN $3 THEN 'enabled' ELSE 'disabled' END FROM updated " +
      "RETURNING community_server_id" +
      ") SELECT community_server_id::text FROM audited",
      [input.communityServerId, input.accountId, listing.enabled, listing.address,
        listing.gamePort, listing.queryPort, listing.maxPlayers, listing.region,
        listing.passwordProtected, listing.tags],
    );
    return result.rowCount === 1;
  }

  async listOwnerServers(accountId: string): Promise<Array<{
    communityServerId: string;
    name: string;
    createdAt: string;
    revokedAt: string | null;
    agentVersion: string | null;
    serverProcessState: CommunityAgentProcessState;
    serverBuild: string | null;
    currentMap: string | null;
    currentMode: string | null;
    playerCount: number | null;
    lastSeenAt: string | null;
    heartbeatFresh: boolean;
    agentCredentialActive: boolean;
    publicListing: {
      enabled: boolean; address: string | null; gamePort: number | null; queryPort: number | null;
      maxPlayers: number | null; region: CommunityServerRegion; passwordProtected: boolean; tags: string[];
    };
  }>> {
    if (!ACCOUNT.test(accountId)) throw new TypeError("Invalid community server owner account.");
    const result = await this.pool.query<{
      community_server_id: string; display_name: string; created_at: Date | string;
      revoked_at: Date | string | null; agent_version: string | null;
      server_process_state: CommunityAgentProcessState; server_build: string | null;
      current_map: string | null; current_mode: string | null; player_count: number | null;
      last_seen_at: Date | string | null; heartbeat_fresh: boolean; agent_credential_active: boolean;
      is_listed: boolean; public_address: string | null; game_port: number | null; query_port: number | null;
      max_players: number | null; region: CommunityServerRegion; password_protected: boolean; tags: string[];
    }>(
      "SELECT community_server_id::text, display_name, created_at, revoked_at, agent_version, " +
      "server_process_state, server_build, current_map, current_mode, player_count, last_seen_at, " +
      "COALESCE(revoked_at IS NULL AND last_seen_at >= clock_timestamp() - INTERVAL '90 seconds', FALSE) AS heartbeat_fresh, " +
      "EXISTS (SELECT 1 FROM community_agent_credentials AS credential " +
      "WHERE credential.community_server_id = community_servers.community_server_id AND credential.revoked_at IS NULL) AS agent_credential_active, " +
      "is_listed, public_address, game_port, query_port, max_players, region, password_protected, tags " +
      "FROM community_servers WHERE owner_account_id = $1 " +
      "ORDER BY created_at DESC, community_server_id ASC LIMIT 100",
      [accountId],
    );
    const iso = (value: Date | string | null): string | null =>
      value === null ? null : new Date(value).toISOString();
    return result.rows.map(row => ({
      communityServerId: row.community_server_id,
      name: row.display_name,
      createdAt: new Date(row.created_at).toISOString(),
      revokedAt: iso(row.revoked_at),
      agentVersion: row.agent_version,
      serverProcessState: row.server_process_state,
      serverBuild: row.server_build,
      currentMap: row.current_map,
      currentMode: row.current_mode,
      playerCount: row.player_count,
      lastSeenAt: iso(row.last_seen_at),
      heartbeatFresh: row.heartbeat_fresh,
      agentCredentialActive: row.agent_credential_active,
      publicListing: {
        enabled: row.is_listed && row.revoked_at === null,
        address: row.public_address,
        gamePort: row.game_port,
        queryPort: row.query_port,
        maxPlayers: row.max_players,
        region: row.region,
        passwordProtected: row.password_protected,
        tags: row.tags,
      },
    }));
  }

  async consumeRateLimit(input: {
    scopeType: "account" | "client" | "credential";
    scopeValue: string;
    action: "pairing_create" | "pairing_redeem" | "heartbeat" | "poll" | "ack" | "result" | "owner_list" | "owner_update";
    maxRequests: number;
  }): Promise<boolean> {
    if (!["account", "client", "credential"].includes(input.scopeType) ||
        !["pairing_create", "pairing_redeem", "heartbeat", "poll", "ack", "result", "owner_list", "owner_update"].includes(input.action) ||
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
      const prior = await client.query<{ command_id: string; operation: string; parameters_match: boolean }>(
        "SELECT command_id, operation, parameters = $3::jsonb AS parameters_match FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid AND idempotency_key = $2",
        [input.communityServerId, input.idempotencyKey, JSON.stringify(input.parameters ?? {})],
      );
      const existing = prior.rows[0];
      if (existing) {
        const same = existing.operation === input.operation && existing.parameters_match === true;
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
