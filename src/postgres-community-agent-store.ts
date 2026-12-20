import {
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { isIP } from "node:net";

export type CommunityAgentOperation =
  | "server.start" | "server.stop" | "server.restart"
  | "server.update" | "server.status.refresh";
export type CommunityAgentProcessState =
  | "stopped" | "starting" | "running" | "stopping" | "failed" | "unknown";

export type CommunityServerRegion =
  | "europe" | "north_america" | "south_america" | "asia"
  | "oceania" | "middle_east" | "africa" | "unknown";

export interface CommunityAgentPublicListing {
  enabled: boolean;
  address: string;
  gamePort: number;
  queryPort: number | null;
  maxPlayers: number;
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
  publicListing?: CommunityAgentPublicListing;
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
function validPublicListing(value: CommunityAgentPublicListing): boolean {
  const address = value.address;
  const validAddress = typeof address === "string" && address.length <= 253 &&
    (isIP(address) !== 0 || /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/.test(address));
  const regions: readonly string[] = ["europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa", "unknown"];
  return typeof value.enabled === "boolean" && validAddress &&
    Number.isInteger(value.gamePort) && value.gamePort >= 1 && value.gamePort <= 65535 &&
    (value.queryPort === null || (Number.isInteger(value.queryPort) && value.queryPort >= 1 && value.queryPort <= 65535)) &&
    Number.isInteger(value.maxPlayers) && value.maxPlayers >= 1 && value.maxPlayers <= 512 &&
    regions.includes(value.region) && typeof value.passwordProtected === "boolean" &&
    Array.isArray(value.tags) && value.tags.length <= 32 &&
    value.tags.every(tag => typeof tag === "string" && tag.length >= 1 && tag.length <= 32 && /^[A-Za-z0-9._-]+$/.test(tag)) &&
    new Set(value.tags).size === value.tags.length;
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
    (value.diskFreeBytes === undefined || (Number.isSafeInteger(value.diskFreeBytes) && value.diskFreeBytes >= 0)) &&
    (value.publicListing === undefined || (validPublicListing(value.publicListing) &&
      (value.playerCount === undefined || value.playerCount <= value.publicListing.maxPlayers)));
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
        "UPDATE community_servers SET is_listed = FALSE WHERE community_server_id = $1::uuid",
        [input.communityServerId],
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
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server",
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
      if (isNewGeneration) {
        // A new process generation proves the prior Agent process is no longer authoritative.
        // Never replay its in-flight lifecycle operations: persist them as indeterminate.
        await client.query(
          "WITH fenced AS (" +
          "UPDATE community_server_commands SET status = 'expired', " +
          "result_code = 'execution_indeterminate', " +
          "safe_message = 'Agent process generation changed; inspect server state before retrying.', " +
          "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
          "WHERE community_server_id = $1::uuid " +
          "AND status IN ('delivered','accepted','running','executing','execution_indeterminate') " +
          "AND delivered_process_generation IS DISTINCT FROM $2::uuid " +
          "RETURNING community_server_id, command_id, result_code" +
          ") INSERT INTO community_server_audit_events " +
          "(community_server_id, event_type, command_id, outcome_code) " +
          "SELECT community_server_id, 'command.fenced_process_generation_changed', command_id, result_code FROM fenced",
          [identity.communityServerId, incomingGeneration],
        );
      }
      const updated = await client.query<{ last_seen_at: Date }>(
        "UPDATE community_servers SET last_seen_at = clock_timestamp(), agent_version = $2, protocol_version = 1, " +
        "process_generation = $3::uuid, heartbeat_sequence = $4, server_process_state = $5, " +
        "server_build = $6, current_map = $7, current_mode = $8, player_count = $9, " +
        "cpu_percent = $10, memory_bytes = $11, disk_free_bytes = $12, " +
        "public_address = COALESCE($13, public_address), game_port = COALESCE($14, game_port), " +
        "query_port = CASE WHEN $13::text IS NULL THEN query_port ELSE $15::integer END, " +
        "max_players = COALESCE($16, max_players), region = COALESCE($17, region), " +
        "password_protected = COALESCE($18, password_protected), tags = COALESCE($19::text[], tags), " +
        "is_listed = COALESCE($20, FALSE) " +
        "WHERE community_server_id = $1::uuid RETURNING last_seen_at",
        [identity.communityServerId, heartbeat.agentVersion, incomingGeneration,
          heartbeat.sequence, heartbeat.processState, heartbeat.build ?? null, heartbeat.map ?? null,
          heartbeat.mode ?? null, heartbeat.playerCount ?? null, heartbeat.cpuPercent ?? null,
          heartbeat.memoryBytes ?? null, heartbeat.diskFreeBytes ?? null,
          heartbeat.publicListing?.address ?? null, heartbeat.publicListing?.gamePort ?? null,
          heartbeat.publicListing?.queryPort ?? null, heartbeat.publicListing?.maxPlayers ?? null,
          heartbeat.publicListing?.region ?? null, heartbeat.publicListing?.passwordProtected ?? null,
          heartbeat.publicListing?.tags ?? null, heartbeat.publicListing?.enabled ?? null],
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
      // Lock the server first, matching credential rotation's lock order. Then read and
      // lock the credential in a separate READ COMMITTED statement so a poll that waited
      // behind rotation cannot continue using a pre-rotation credential snapshot.
      const server = await client.query<{ process_generation: string | null }>(
        "SELECT process_generation FROM community_servers " +
        "WHERE community_server_id = $1::uuid AND revoked_at IS NULL FOR UPDATE",
        [identity.communityServerId],
      );
      if (server.rowCount !== 1) { await client.query("ROLLBACK"); open = false; return null; }
      const credential = await client.query(
        "SELECT credential_id FROM community_agent_credentials " +
        "WHERE community_server_id = $1::uuid AND credential_id = $2::uuid " +
        "AND revoked_at IS NULL FOR UPDATE",
        [identity.communityServerId, identity.credentialId],
      );
      if (credential.rowCount !== 1) { await client.query("ROLLBACK"); open = false; return null; }
      if (server.rows[0]?.process_generation?.toLowerCase() !== processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "stale_generation";
      }
      await client.query(
        "WITH expired AS (" +
        "UPDATE community_server_commands SET status = 'expired', " +
        "result_code = CASE WHEN status = 'queued' THEN 'command_expired' ELSE 'execution_indeterminate' END, " +
        "safe_message = CASE WHEN status = 'queued' THEN 'Command expired before delivery.' " +
        "ELSE 'Execution may have started; inspect server state before retrying.' END, " +
        "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid " +
        "AND status IN ('queued','delivered','accepted','running') " +
        "AND expires_at <= clock_timestamp() " +
        "RETURNING community_server_id, command_id, status, result_code" +
        ") INSERT INTO community_server_audit_events " +
        "(community_server_id, event_type, command_id, outcome_code) " +
        "SELECT community_server_id, " +
        "CASE WHEN result_code = 'command_expired' THEN 'command.expired_before_delivery' " +
        "ELSE 'command.expired_indeterminate' END, command_id, result_code FROM expired",
        [identity.communityServerId],
      );
      const queued = await client.query<{
        command_id: string; community_server_id: string; idempotency_key: string;
        operation: CommunityAgentOperation; parameters: Record<string, unknown>; created_at: Date; expires_at: Date;
      }>(
        "SELECT candidate.command_id, candidate.community_server_id, candidate.idempotency_key, candidate.operation, candidate.parameters, candidate.created_at, candidate.expires_at " +
        "FROM community_server_commands AS candidate " +
        "WHERE candidate.community_server_id = $1::uuid AND candidate.status = 'queued' AND candidate.expires_at > clock_timestamp() " +
        "AND (candidate.operation NOT IN ('server.start','server.stop','server.restart','server.update') OR NOT EXISTS (" +
        "SELECT 1 FROM community_server_commands AS active WHERE active.community_server_id = candidate.community_server_id " +
        "AND active.status IN ('delivered','accepted','running') " +
        "AND active.operation IN ('server.start','server.stop','server.restart','server.update'))) " +
        "ORDER BY candidate.created_at ASC LIMIT 1 FOR UPDATE OF candidate SKIP LOCKED",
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
      const lockedServer = await client.query<{ process_generation: string | null }>(
        "SELECT server.process_generation FROM community_servers AS server " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid AND credential.credential_id = $2::uuid " +
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server",
        [input.identity.communityServerId, input.identity.credentialId],
      );
      if (lockedServer.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      if (lockedServer.rows[0]?.process_generation?.toLowerCase() !== input.processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
      const expired = await client.query(
        "WITH expired AS (" +
        "UPDATE community_server_commands SET status = 'expired', " +
        "result_code = 'execution_indeterminate', " +
        "safe_message = 'Execution may have started; inspect server state before retrying.', " +
        "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
        "WHERE command_id = $1::uuid AND community_server_id = $2::uuid " +
        "AND status IN ('delivered','accepted','running') AND expires_at <= clock_timestamp() " +
        "RETURNING community_server_id, command_id, result_code" +
        ") INSERT INTO community_server_audit_events " +
        "(community_server_id, event_type, command_id, outcome_code) " +
        "SELECT community_server_id, 'command.expired_indeterminate', command_id, result_code FROM expired",
        [input.commandId, input.identity.communityServerId],
      );
      // Persist the expiry transition and audit event before returning a late-result conflict.
      if (expired.rowCount === 1) {
        await client.query("COMMIT"); open = false; return "conflict";
      }
      const result = await client.query<{ status: string; delivered_process_generation: string; result_code: string | null }>(
        "SELECT command.status, command.delivered_process_generation, command.result_code " +
        "FROM community_server_commands AS command JOIN community_servers AS server " +
        "ON server.community_server_id = command.community_server_id " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE command.command_id = $1::uuid AND server.community_server_id = $2::uuid " +
        "AND credential.credential_id = $3::uuid AND credential.revoked_at IS NULL AND server.revoked_at IS NULL " +
        "AND server.process_generation = $4::uuid FOR UPDATE OF command",
        [input.commandId, input.identity.communityServerId, input.identity.credentialId, input.processGeneration],
      );
      const row = result.rows[0];
      if (!row) { await client.query("ROLLBACK"); open = false; return "not_found"; }
      if (row.delivered_process_generation?.toLowerCase() !== input.processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
      if (row.status === next) {
        if (row.result_code === (input.reasonCode ?? null)) {
          await client.query("COMMIT"); open = false; return "duplicate";
        }
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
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
      const lockedServer = await client.query<{ process_generation: string | null }>(
        "SELECT server.process_generation FROM community_servers AS server " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid AND credential.credential_id = $2::uuid " +
        "AND credential.revoked_at IS NULL AND server.revoked_at IS NULL FOR UPDATE OF server",
        [input.identity.communityServerId, input.identity.credentialId],
      );
      if (lockedServer.rowCount !== 1) {
        await client.query("ROLLBACK"); open = false; return "not_found";
      }
      if (lockedServer.rows[0]?.process_generation?.toLowerCase() !== input.processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
      const expired = await client.query(
        "WITH expired AS (" +
        "UPDATE community_server_commands SET status = 'expired', " +
        "result_code = 'execution_indeterminate', " +
        "safe_message = 'Execution may have started; inspect server state before retrying.', " +
        "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
        "WHERE command_id = $1::uuid AND community_server_id = $2::uuid " +
        "AND status IN ('delivered','accepted','running') AND expires_at <= clock_timestamp() " +
        "RETURNING community_server_id, command_id, result_code" +
        ") INSERT INTO community_server_audit_events " +
        "(community_server_id, event_type, command_id, outcome_code) " +
        "SELECT community_server_id, 'command.expired_indeterminate', command_id, result_code FROM expired",
        [input.commandId, input.identity.communityServerId],
      );
      // Persist the expiry transition and audit event before returning a late-result conflict.
      if (expired.rowCount === 1) {
        await client.query("COMMIT"); open = false; return "conflict";
      }
      const result = await client.query<{ status: string; delivered_process_generation: string; result_code: string | null; safe_message: string | null }>(
        "SELECT command.status, command.delivered_process_generation, command.result_code, command.safe_message " +
        "FROM community_server_commands AS command JOIN community_servers AS server " +
        "ON server.community_server_id = command.community_server_id " +
        "JOIN community_agent_credentials AS credential ON credential.community_server_id = server.community_server_id " +
        "WHERE command.command_id = $1::uuid AND server.community_server_id = $2::uuid " +
        "AND credential.credential_id = $3::uuid AND credential.revoked_at IS NULL AND server.revoked_at IS NULL " +
        "AND server.process_generation = $4::uuid FOR UPDATE OF command",
        [input.commandId, input.identity.communityServerId, input.identity.credentialId, input.processGeneration],
      );
      const row = result.rows[0];
      if (!row) { await client.query("ROLLBACK"); open = false; return "not_found"; }
      if (row.delivered_process_generation?.toLowerCase() !== input.processGeneration.toLowerCase()) {
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
      const sameResultPayload = row.result_code === (input.resultCode ?? null) &&
        row.safe_message === (input.safeMessage ?? null);
      const sameIndeterminateResult = row.status === "expired" && input.state === "failed" &&
        input.resultCode === "execution_indeterminate" && row.result_code === "execution_indeterminate";
      if ((row.status === input.state || sameIndeterminateResult) && sameResultPayload) {
        await client.query("COMMIT"); open = false; return "duplicate";
      }
      if (row.status === input.state || sameIndeterminateResult) {
        await client.query("ROLLBACK"); open = false; return "conflict";
      }
      const allowed = input.state === "running"
        ? row.status === "accepted"
        : row.status === "running" || row.status === "accepted";
      if (!allowed) { await client.query("ROLLBACK"); open = false; return "conflict"; }
      // An Agent that restarted during an operation cannot know whether its side effect completed.
      // Preserve that uncertainty as an expired command, never as an ordinary execution failure.
      const indeterminate = input.state === "failed" && input.resultCode === "execution_indeterminate";
      const persistedState = indeterminate ? "expired" : input.state;
      const auditEvent = indeterminate ? "command.execution_indeterminate" : "command.result";
      await client.query(
        "UPDATE community_server_commands SET status = $2, result_code = $3, safe_message = $4, " +
        "started_at = CASE WHEN $2 = 'running' THEN COALESCE(started_at, clock_timestamp()) ELSE started_at END, " +
        "completed_at = CASE WHEN $2 IN ('succeeded','failed','expired') THEN clock_timestamp() ELSE completed_at END, " +
        "last_transition_at = clock_timestamp() WHERE command_id = $1::uuid",
        [input.commandId, persistedState, input.resultCode ?? null, input.safeMessage ?? null],
      );
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, event_type, command_id, outcome_code) " +
        "VALUES ($1::uuid, $2, $3::uuid, $4)",
        [input.identity.communityServerId, auditEvent, input.commandId, indeterminate ? "execution_indeterminate" : input.state],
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

  async consumeRateLimit(input: {
    scopeType: "account" | "client" | "credential";
    scopeValue: string;
    action: "agent_auth" | "pairing_create" | "pairing_redeem" | "heartbeat" | "poll" | "ack" | "result" | "owner_command" | "owner_credential" | "owner_list" | "owner_command_status";
    maxRequests: number;
  }): Promise<boolean> {
    if (!["account", "client", "credential"].includes(input.scopeType) ||
        !["agent_auth", "pairing_create", "pairing_redeem", "heartbeat", "poll", "ack", "result", "owner_command", "owner_credential", "owner_list", "owner_command_status"].includes(input.action) ||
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

  async getOwnerCommand(input: {
    accountId: string; communityServerId: string; commandId: string;
  }): Promise<{
    commandId: string; operation: CommunityAgentOperation; parameters: Record<string, unknown>;
    status: "queued" | "delivered" | "accepted" | "running" | "succeeded" | "failed" | "rejected" | "expired" | "cancelled";
    resultCode: string | null; safeMessage: string | null; createdAt: string; expiresAt: string;
    deliveredAt: string | null; startedAt: string | null; completedAt: string | null;
  } | null> {
    if (!ACCOUNT.test(input.accountId) || !UUID.test(input.communityServerId) || !UUID.test(input.commandId)) {
      throw new TypeError("Invalid owner command status request.");
    }
    const result = await this.pool.query<{
      command_id: string; operation: CommunityAgentOperation; parameters: Record<string, unknown>;
      status: "queued" | "delivered" | "accepted" | "running" | "succeeded" | "failed" | "rejected" | "expired" | "cancelled";
      result_code: string | null; safe_message: string | null; created_at: Date | string; expires_at: Date | string;
      delivered_at: Date | string | null; started_at: Date | string | null; completed_at: Date | string | null;
    }>(
      "SELECT command.command_id::text, command.operation, command.parameters, command.status, " +
      "command.result_code, command.safe_message, command.created_at, command.expires_at, " +
      "command.delivered_at, command.started_at, command.completed_at " +
      "FROM community_server_commands AS command " +
      "JOIN community_servers AS server ON server.community_server_id = command.community_server_id " +
      "WHERE command.command_id = $1::uuid AND command.community_server_id = $2::uuid " +
      "AND server.owner_account_id = $3",
      [input.commandId, input.communityServerId, input.accountId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const iso = (value: Date | string | null): string | null =>
      value === null ? null : new Date(value).toISOString();
    return {
      commandId: row.command_id,
      operation: row.operation,
      parameters: row.parameters,
      status: row.status,
      resultCode: row.result_code,
      safeMessage: row.safe_message,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      deliveredAt: iso(row.delivered_at),
      startedAt: iso(row.started_at),
      completedAt: iso(row.completed_at),
    };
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
    const parameters = input.parameters ?? {};
    if (input.operation === "server.update") {
      throw new TypeError("server.update is disabled until signed artifact verification and rollback are implemented.");
    }
    if (Object.keys(parameters).length !== 0) {
      throw new TypeError("Community Agent commands do not accept parameters.");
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
      // Expire timed-out commands while holding the server-row lock. This releases
      // lifecycle uniqueness slots even when the Agent is offline and cannot poll.
      // The state transition and its audit event commit atomically with the new request.
      await client.query(
        "WITH expired AS (" +
        "UPDATE community_server_commands SET status = 'expired', " +
        "result_code = CASE WHEN status = 'queued' THEN 'command_expired' ELSE 'execution_indeterminate' END, " +
        "safe_message = CASE WHEN status = 'queued' THEN 'Command expired before delivery.' " +
        "ELSE 'Execution may have started; inspect server state before retrying.' END, " +
        "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid " +
        "AND status IN ('queued','delivered','accepted','running') " +
        "AND expires_at <= clock_timestamp() " +
        "RETURNING community_server_id, command_id, result_code" +
        ") INSERT INTO community_server_audit_events " +
        "(community_server_id, event_type, command_id, outcome_code) " +
        "SELECT community_server_id, " +
        "CASE WHEN result_code = 'command_expired' THEN 'command.expired_before_delivery' " +
        "ELSE 'command.expired_indeterminate' END, command_id, result_code FROM expired",
        [input.communityServerId],
      );
      const prior = await client.query<{ command_id: string; operation: string; parameters: Record<string, unknown> }>(
        "SELECT command_id, operation, parameters FROM community_server_commands " +
        "WHERE community_server_id = $1::uuid AND idempotency_key = $2",
        [input.communityServerId, input.idempotencyKey],
      );
      const existing = prior.rows[0];
      if (existing) {
        const same = existing.operation === input.operation &&
          JSON.stringify(existing.parameters) === JSON.stringify(parameters);
        await client.query("COMMIT"); open = false;
        return { commandId: existing.command_id, status: same ? "existing" : "conflict" };
      }
      if (["server.start", "server.stop", "server.restart", "server.update"].includes(input.operation)) {
        const active = await client.query<{ command_id: string }>(
          "SELECT command_id FROM community_server_commands " +
          "WHERE community_server_id = $1::uuid AND status IN ('queued','delivered','accepted','running','executing','execution_indeterminate') " +
          "AND operation IN ('server.start','server.stop','server.restart','server.update') " +
          "ORDER BY created_at DESC LIMIT 1",
          [input.communityServerId],
        );
        const activeCommand = active.rows[0];
        if (activeCommand) {
          await client.query("COMMIT"); open = false;
          return { commandId: activeCommand.command_id, status: "conflict" };
        }
      }
      const commandId = randomUUID();
      await client.query(
        "INSERT INTO community_server_commands " +
        "(command_id, community_server_id, actor_account_id, idempotency_key, operation, parameters, expires_at) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, clock_timestamp() + ($7 * INTERVAL '1 second'))",
        [commandId, input.communityServerId, input.accountId, input.idempotencyKey,
          input.operation, JSON.stringify(parameters), this.commandLifetimeSeconds],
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

  async revokeOwnerAgentCredential(input: {
    accountId: string; communityServerId: string;
  }): Promise<boolean> {
    if (!ACCOUNT.test(input.accountId) || !UUID.test(input.communityServerId)) {
      throw new TypeError("Invalid owner credential revocation request.");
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
      const revoked = await client.query(
        "UPDATE community_agent_credentials SET revoked_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid AND revoked_at IS NULL RETURNING credential_id",
        [input.communityServerId],
      );
      await client.query(
        "WITH fenced AS (" +
        "UPDATE community_server_commands SET status = 'expired', result_code = 'execution_indeterminate', " +
        "safe_message = 'Agent credential revoked while command was in flight; inspect server state before retrying.', " +
        "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid AND status IN ('delivered','accepted','running') " +
        "RETURNING community_server_id, command_id, result_code" +
        ") INSERT INTO community_server_audit_events " +
        "(community_server_id, actor_account_id, event_type, command_id, outcome_code) " +
        "SELECT community_server_id, $2, 'command.fenced_credential_revoked', command_id, result_code FROM fenced",
        [input.communityServerId, input.accountId],
      );
      await client.query(
        "UPDATE community_servers SET is_listed = FALSE WHERE community_server_id = $1::uuid",
        [input.communityServerId],
      );
      if (revoked.rowCount === 1) {
        await client.query(
          "INSERT INTO community_server_audit_events (community_server_id, actor_account_id, event_type) " +
          "VALUES ($1::uuid, $2, 'agent.credential.revoked')",
          [input.communityServerId, input.accountId],
        );
      }
      await client.query("COMMIT"); open = false;
      return revoked.rowCount === 1;
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async rotateOwnerAgentCredential(input: {
    accountId: string; communityServerId: string; credentialId: string; tokenDigest: string;
  }): Promise<void> {
    if (!ACCOUNT.test(input.accountId) || !UUID.test(input.communityServerId) ||
        !UUID.test(input.credentialId) || !DIGEST.test(input.tokenDigest)) {
      throw new TypeError("Invalid owner credential rotation request.");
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
      await client.query(
        "UPDATE community_agent_credentials SET revoked_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid AND revoked_at IS NULL",
        [input.communityServerId],
      );
      await client.query(
        "WITH fenced AS (" +
        "UPDATE community_server_commands SET status = 'expired', result_code = 'execution_indeterminate', " +
        "safe_message = 'Agent credential rotated while command was in flight; inspect server state before retrying.', " +
        "completed_at = clock_timestamp(), last_transition_at = clock_timestamp() " +
        "WHERE community_server_id = $1::uuid AND status IN ('delivered','accepted','running') " +
        "RETURNING community_server_id, command_id, result_code" +
        ") INSERT INTO community_server_audit_events " +
        "(community_server_id, actor_account_id, event_type, command_id, outcome_code) " +
        "SELECT community_server_id, $2, 'command.fenced_credential_rotated', command_id, result_code FROM fenced",
        [input.communityServerId, input.accountId],
      );
      // A replacement credential requires a fresh authenticated heartbeat before public listing resumes.
      await client.query(
        "UPDATE community_servers SET is_listed = FALSE WHERE community_server_id = $1::uuid",
        [input.communityServerId],
      );
      await client.query(
        "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
        "VALUES ($1::uuid, $2::uuid, decode($3, 'hex'))",
        [input.credentialId, input.communityServerId, input.tokenDigest],
      );
      await client.query(
        "INSERT INTO community_server_audit_events (community_server_id, actor_account_id, event_type) " +
        "VALUES ($1::uuid, $2, 'agent.credential.rotated')",
        [input.communityServerId, input.accountId],
      );
      await client.query("COMMIT"); open = false;
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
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
      last_seen_at: Date | string | null; heartbeat_fresh: boolean; agent_credential_active: boolean; is_listed: boolean;
      public_address: string | null; game_port: number | null; query_port: number | null;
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

}