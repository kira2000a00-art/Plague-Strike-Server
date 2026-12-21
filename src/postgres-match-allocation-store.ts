import type { Pool, PoolClient } from "pg";
import type { TrustedMatchAllocation } from "./reservation-issuer.js";
import type { ActiveMatchAllocationStore } from "./trusted-reservation-command.js";

export interface CreateMatchAllocationCommand extends TrustedMatchAllocation {
  accountId: string;
  expiresAtSeconds: number;
}

export type CreateMatchAllocationResult =
  | { status: "created" }
  | { status: "allocation_conflict" };

export interface AllocateMatchCommand {
  matchId: string;
  region: "europe" | "north_america" | "south_america" | "asia" | "oceania" | "middle_east" | "africa";
  buildId: string;
  accountIds: string[];
  allocationRequestIds: string[];
  expiresAtSeconds: number;
}

export type AllocateMatchResult =
  | { status: "allocated"; serverInstanceId: string; allocations: Array<{ accountId: string; allocationRequestId: string }> }
  | { status: "no_server_capacity" }
  | { status: "allocation_conflict" };

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: unknown }).code === "23505";
}

/**
 * Shared allocator-state adapter. Only trusted matchmaking/orchestration code
 * may create allocations. Every write is serialized against both the account
 * and target server row, and requires a fresh, ready/allocated server.
 */
export class PostgresMatchAllocationStore implements ActiveMatchAllocationStore {
  constructor(
    private readonly pool: Pool,
    private readonly serverHeartbeatMaxAgeSeconds: number,
  ) {
    if (!Number.isSafeInteger(serverHeartbeatMaxAgeSeconds) ||
        serverHeartbeatMaxAgeSeconds < 5 || serverHeartbeatMaxAgeSeconds > 3600) {
      throw new TypeError("serverHeartbeatMaxAgeSeconds must be from 5 to 3600.");
    }
  }

  /**
   * Atomically selects one healthy idle server for an already-formed match and
   * creates every player's allocation in the same transaction. Matchmaking
   * policy/party formation stays outside this persistence adapter.
   */
  async allocateMatch(command: AllocateMatchCommand): Promise<AllocateMatchResult> {
    const { matchId, region, buildId, accountIds, allocationRequestIds, expiresAtSeconds } = command;
    const regions = new Set(["europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa"]);
    const matchUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (typeof matchId !== "string" || !matchUuid.test(matchId) ||
        !regions.has(region) || typeof buildId !== "string" ||
        !/^[A-Za-z0-9._+-]{1,128}$/.test(buildId) ||
        !Array.isArray(accountIds) || accountIds.length !== 10 ||
        !Array.isArray(allocationRequestIds) || allocationRequestIds.length !== accountIds.length ||
        !Number.isSafeInteger(expiresAtSeconds)) {
      throw new TypeError("Invalid trusted match allocation command.");
    }
    const validIds = (values: string[]) => values.every(value =>
      typeof value === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(value));
    if (!validIds(accountIds) || !validIds(allocationRequestIds) ||
        new Set(accountIds).size !== accountIds.length ||
        new Set(allocationRequestIds).size !== allocationRequestIds.length) {
      throw new TypeError("Match allocation account and request IDs must be valid and unique.");
    }

    const client: PoolClient = await this.pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      // A match ID is a one-server capability. Serialize all allocators for
      // this match before taking account and server locks.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["match:" + matchId],
      );
      // The allocator accepts only the exact roster persisted by the matcher.
      // Lock the canonical match before reading its player rows so status and roster
      // cannot change while reservations are being created.
      const canonicalMatch = await client.query<{
        playlist: string;
        region: string;
        build_id: string;
        status: string;
        server_instance_id: string | null;
        allocation_window_open: boolean;
        allocation_expires_at_seconds: string;
      }>(
        "SELECT playlist, region, build_id, status, server_instance_id, " +
        "FLOOR(EXTRACT(EPOCH FROM allocation_expires_at))::bigint::text AS allocation_expires_at_seconds, " +
        "(allocation_expires_at > clock_timestamp()) AS allocation_window_open " +
        "FROM matchmaking_matches WHERE match_id = $1::uuid FOR UPDATE",
        [matchId],
      );
      const canonical = canonicalMatch.rows[0];
      if (!canonical || canonical.playlist !== "containment" ||
          canonical.region !== region || canonical.build_id !== buildId ||
          canonical.allocation_expires_at_seconds !== String(expiresAtSeconds) ||
          (canonical.status !== "allocation_pending" && canonical.status !== "allocated") ||
          canonical.allocation_window_open !== true ||
          (canonical.status === "allocated" && !canonical.server_instance_id)) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      const canonicalPlayers = await client.query<{
        account_id: string;
        allocation_request_id: string;
        team: number;
        team_slot: number;
      }>(
        "SELECT account_id, allocation_request_id, team, team_slot " +
        "FROM matchmaking_match_players WHERE match_id = $1::uuid " +
        "ORDER BY team, team_slot FOR UPDATE",
        [matchId],
      );
      const players = canonicalPlayers.rows;
      const teamZero = players.filter(player => player.team === 0);
      const teamOne = players.filter(player => player.team === 1);
      const validSlots = (team: typeof players) =>
        team.length === 5 && team.map(player => player.team_slot).sort((a, b) => a - b)
          .every((slot, index) => slot === index);
      const canonicalByAccount = new Map(players.map(player =>
        [player.account_id, player.allocation_request_id]));
      const rosterMatches = players.length === 10 &&
        validSlots(teamZero) && validSlots(teamOne) &&
        new Set(players.map(player => player.account_id)).size === 10 &&
        new Set(players.map(player => player.allocation_request_id)).size === 10 &&
        accountIds.every((accountId, index) =>
          canonicalByAccount.get(accountId) === allocationRequestIds[index]);
      if (!rosterMatches) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      const existingMatch = await client.query<{
        allocation_request_id: string;
        account_id: string;
        server_instance_id: string;
        server_process_generation: string;
        process_generation: string | null;
        status: string;
        expires_at_seconds: string;
        is_active: boolean;
        server_status: string;
        heartbeat_fresh: boolean;
      }>(
        "SELECT allocation.allocation_request_id, allocation.account_id, allocation.server_instance_id, allocation.server_process_generation, server.process_generation, allocation.status, " +
        "EXTRACT(EPOCH FROM allocation.expires_at)::bigint::text AS expires_at_seconds, " +
        "(allocation.expires_at > clock_timestamp()) AS is_active, server.status AS server_status, " +
        "(server.last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
        "FROM match_allocations AS allocation LEFT JOIN server_instances AS server " +
        "ON server.server_instance_id::text = allocation.server_instance_id " +
        "WHERE allocation.match_id = $1",
        [matchId, this.serverHeartbeatMaxAgeSeconds],
      );
      if (existingMatch.rows.length > 0) {
        const first = existingMatch.rows[0]!;
        const existingByAccount = new Map(existingMatch.rows.map(row =>
          [row.account_id, row.allocation_request_id]));
        const sameRoster = existingMatch.rows.length === accountIds.length &&
          accountIds.every((accountId, index) =>
            existingByAccount.get(accountId) === allocationRequestIds[index]);
        const exactRetry = sameRoster &&
          existingMatch.rows.every(row =>
            row.server_instance_id === first.server_instance_id &&
            (canonical.status !== "allocated" || canonical.server_instance_id === first.server_instance_id) &&
            row.server_process_generation === row.process_generation &&
            row.status === "allocated" && row.is_active === true &&
            (row.server_status === "allocated" || row.server_status === "in_match" || row.server_status === "draining") &&
            row.heartbeat_fresh === true &&
            row.expires_at_seconds === String(expiresAtSeconds));
        await client.query("COMMIT");
        transactionOpen = false;
        if (exactRetry) {
          return {
            status: "allocated",
            serverInstanceId: first.server_instance_id,
            allocations: accountIds.map((accountId, index) => ({
              accountId,
              allocationRequestId: allocationRequestIds[index]!,
            })),
          };
        }
        return { status: "allocation_conflict" };
      }
      if (canonical.status === "allocated") {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }
      const expiry = await client.query<{ expiry_future: boolean }>(
        "SELECT to_timestamp($1) > clock_timestamp() AS expiry_future",
        [expiresAtSeconds],
      );
      if (expiry.rows[0]?.expiry_future !== true) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      // Stable ordering prevents deadlocks when matches overlap account sets.
      for (const accountId of [...accountIds].sort()) {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [accountId],
        );
        await client.query(
          "UPDATE match_allocations SET status = 'expired' " +
          "WHERE account_id = $1 AND status = 'allocated' AND expires_at <= clock_timestamp() " +
          "AND NOT EXISTS (SELECT 1 FROM matchmaking_matches AS active_match " +
          "WHERE active_match.match_id::text = match_allocations.match_id " +
          "AND active_match.status IN ('allocated', 'in_progress'))",
          [accountId],
        );
      }

      const candidate = await client.query<{ server_instance_id: string; process_generation: string }>(
        "SELECT server.server_instance_id, server.process_generation FROM server_instances AS server " +
        "WHERE server.region = $1 AND server.build_id = $2 AND server.status = 'ready' " +
        "AND server.current_players = 0 AND server.max_players >= $4 " +
        "AND server.last_heartbeat_at > clock_timestamp() - ($3 * INTERVAL '1 second') " +
        "AND NOT EXISTS (SELECT 1 FROM match_allocations AS allocation " +
        "WHERE allocation.server_instance_id = server.server_instance_id::text " +
        "AND allocation.status = 'allocated' AND allocation.expires_at > clock_timestamp()) " +
        "AND NOT EXISTS (SELECT 1 FROM matchmaking_matches AS active_match " +
        "WHERE active_match.server_instance_id = server.server_instance_id " +
        "AND active_match.status IN ('allocated', 'in_progress')) " +
        "ORDER BY server.last_heartbeat_at DESC, server.created_at ASC " +
        "FOR UPDATE OF server SKIP LOCKED LIMIT 1",
        [region, buildId, this.serverHeartbeatMaxAgeSeconds, accountIds.length],
      );
      const serverInstanceId = candidate.rows[0]?.server_instance_id;
      const serverProcessGeneration = Number(candidate.rows[0]?.process_generation);
      if (!serverInstanceId || !Number.isSafeInteger(serverProcessGeneration) || serverProcessGeneration < 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "no_server_capacity" };
      }

      const transitioned = await client.query(
        "UPDATE server_instances SET status = 'allocated', updated_at = clock_timestamp() " +
        "WHERE server_instance_id = $1::uuid AND status = 'ready'",
        [serverInstanceId],
      );
      if (transitioned.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "no_server_capacity" };
      }

      for (let index = 0; index < accountIds.length; index += 1) {
        await client.query(
          "INSERT INTO match_allocations " +
          "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
          "VALUES ($1, $2, $3, $4, $5, to_timestamp($6))",
          [allocationRequestIds[index], accountIds[index], matchId, serverInstanceId, serverProcessGeneration, expiresAtSeconds],
        );
      }

      const deadline = await client.query<{ expiry_future: boolean }>(
        "SELECT to_timestamp($1) > clock_timestamp() AS expiry_future",
        [expiresAtSeconds],
      );
      if (deadline.rows[0]?.expiry_future !== true) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      await client.query("COMMIT");
      transactionOpen = false;
      return {
        status: "allocated",
        serverInstanceId,
        allocations: accountIds.map((accountId, index) => ({
          accountId,
          allocationRequestId: allocationRequestIds[index]!,
        })),
      };
    } catch (error) {
      if (transactionOpen) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original failure */ }
      }
      if (isUniqueViolation(error)) return { status: "allocation_conflict" };
      throw error;
    } finally {
      client.release();
    }
  }

  async createAllocation(command: CreateMatchAllocationCommand): Promise<CreateMatchAllocationResult> {
    if (typeof command.accountId !== "string" || !command.accountId ||
        typeof command.allocationRequestId !== "string" || !command.allocationRequestId ||
        typeof command.matchId !== "string" || !command.matchId ||
        typeof command.serverInstanceId !== "string" || !command.serverInstanceId ||
        !Number.isSafeInteger(command.serverProcessGeneration) || command.serverProcessGeneration < 1 ||
        !Number.isSafeInteger(command.expiresAtSeconds)) {
      throw new TypeError("A valid trusted allocation is required.");
    }

    const client: PoolClient = await this.pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      // Lock match before account/server so every player in one match is
      // constrained to the same Dedicated Server.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["match:" + command.matchId],
      );
      const existingMatch = await client.query<{ server_instance_id: string; server_process_generation: string }>(
        "SELECT server_instance_id, server_process_generation FROM match_allocations WHERE match_id = $1 LIMIT 1",
        [command.matchId],
      );
      if (existingMatch.rows[0] &&
          (existingMatch.rows[0].server_instance_id !== command.serverInstanceId ||
           Number(existingMatch.rows[0].server_process_generation) !== command.serverProcessGeneration)) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      // Stable lock order: account first, then server.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [command.accountId],
      );
      const serverResult = await client.query<{
        status: string;
        current_players: number;
        max_players: number;
        process_generation: string;
        heartbeat_fresh: boolean;
      }>(
        "SELECT status, current_players, max_players, process_generation, " +
        "(last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
        "FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [command.serverInstanceId, this.serverHeartbeatMaxAgeSeconds],
      );
      const server = serverResult.rows[0];
      if (!server || server.heartbeat_fresh !== true ||
          Number(server.process_generation) !== command.serverProcessGeneration) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      const unresolvedMatch = await client.query<{ active_match: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM matchmaking_matches " +
        "WHERE server_instance_id = $1::uuid AND status IN ('allocated', 'in_progress')) AS active_match",
        [command.serverInstanceId],
      );
      if (unresolvedMatch.rows[0]?.active_match === true) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      await client.query(
        "UPDATE match_allocations SET status = 'expired' " +
        "WHERE account_id = $1 AND status = 'allocated' AND expires_at <= clock_timestamp() " +
        "AND NOT EXISTS (SELECT 1 FROM matchmaking_matches AS active_match " +
        "WHERE active_match.match_id::text = match_allocations.match_id " +
        "AND active_match.status IN ('allocated', 'in_progress'))",
        [command.accountId],
      );

      // An allocated server can return to ready only after every prior player
      // reservation expired and the heartbeat reports zero connected players.
      if (server.status === "allocated" && server.current_players === 0) {
        await client.query(
          "UPDATE server_instances SET status = 'ready', updated_at = clock_timestamp() " +
          "WHERE server_instance_id = $1::uuid AND status = 'allocated' " +
          "AND NOT EXISTS (SELECT 1 FROM match_allocations " +
          "WHERE server_instance_id = $1::text AND status = 'allocated' " +
          "AND expires_at > clock_timestamp())",
          [command.serverInstanceId],
        );
      }

      const currentServerResult = await client.query<{
        status: string;
        current_players: number;
        max_players: number;
      }>(
        "SELECT status, current_players, max_players FROM server_instances " +
        "WHERE server_instance_id = $1::uuid",
        [command.serverInstanceId],
      );
      const currentServer = currentServerResult.rows[0];
      if (!currentServer ||
          (currentServer.status !== "ready" && currentServer.status !== "allocated")) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      const activeResult = await client.query<{
        active_count: number;
        conflicting_match: boolean;
        expiry_future: boolean;
      }>(
        "SELECT COUNT(*)::int AS active_count, " +
        "COALESCE(BOOL_OR(match_id <> $2), false) AS conflicting_match, " +
        "(to_timestamp($3) > clock_timestamp()) AS expiry_future " +
        "FROM match_allocations WHERE server_instance_id = $1 " +
        "AND status = 'allocated' AND expires_at > clock_timestamp()",
        [command.serverInstanceId, command.matchId, command.expiresAtSeconds],
      );
      const active = activeResult.rows[0];
      if (!active || !active.expiry_future || active.conflicting_match ||
          (currentServer.current_players > 0 && active.active_count === 0) ||
          currentServer.current_players + active.active_count >= currentServer.max_players) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      if (currentServer.status === "ready") {
        const transitioned = await client.query(
          "UPDATE server_instances SET status = 'allocated', updated_at = clock_timestamp() " +
          "WHERE server_instance_id = $1::uuid AND status = 'ready'",
          [command.serverInstanceId],
        );
        if (transitioned.rowCount !== 1) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return { status: "allocation_conflict" };
        }
      }

      await client.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, to_timestamp($6))",
        [command.allocationRequestId, command.accountId, command.matchId,
          command.serverInstanceId, command.serverProcessGeneration, command.expiresAtSeconds],
      );
      await client.query("COMMIT");
      transactionOpen = false;
      return { status: "created" };
    } catch (error) {
      if (transactionOpen) {
        try { await client.query("ROLLBACK"); } catch { /* preserve original failure */ }
      }
      if (isUniqueViolation(error)) return { status: "allocation_conflict" };
      throw error;
    } finally {
      client.release();
    }
  }

  async findActiveAllocation(accountId: string): Promise<TrustedMatchAllocation | null> {
    const result = await this.pool.query<{
      allocation_request_id: string;
      match_id: string;
      server_instance_id: string;
      server_process_generation: string;
    }>(
      "SELECT allocation.allocation_request_id, allocation.match_id, allocation.server_instance_id, allocation.server_process_generation " +
      "FROM match_allocations AS allocation " +
      "INNER JOIN server_instances AS server " +
      "ON server.server_instance_id::text = allocation.server_instance_id " +
      "WHERE allocation.account_id = $1 AND allocation.status = 'allocated' " +
      "AND allocation.expires_at > clock_timestamp() " +
      "AND allocation.server_process_generation = server.process_generation " +
      "AND server.status IN ('allocated', 'in_match', 'draining') " +
      "AND server.last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second') " +
      "ORDER BY allocation.created_at DESC LIMIT 1",
      [accountId, this.serverHeartbeatMaxAgeSeconds],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      allocationRequestId: row.allocation_request_id,
      matchId: row.match_id,
      serverInstanceId: row.server_instance_id,
      serverProcessGeneration: Number(row.server_process_generation),
    };
  }

  async findActiveAllocationWithBuild(
    accountId: string,
  ): Promise<TrustedMatchAllocation & { buildId: string } | null> {
    const result = await this.pool.query<{
      allocation_request_id: string;
      match_id: string;
      server_instance_id: string;
      server_process_generation: string;
      process_generation: string;
      build_id: string;
    }>(
      "SELECT allocation.allocation_request_id, allocation.match_id, allocation.server_instance_id, allocation.server_process_generation, server.process_generation, server.build_id " +
      "FROM match_allocations AS allocation " +
      "INNER JOIN server_instances AS server " +
      "ON server.server_instance_id::text = allocation.server_instance_id " +
      "WHERE allocation.account_id = $1 AND allocation.status = 'allocated' " +
      "AND allocation.expires_at > clock_timestamp() " +
      "AND allocation.server_process_generation = server.process_generation " +
      "AND server.status IN ('allocated', 'in_match', 'draining') " +
      "AND server.last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second') " +
      "ORDER BY allocation.created_at DESC LIMIT 1",
      [accountId, this.serverHeartbeatMaxAgeSeconds],
    );
    const row = result.rows[0];
    if (!row || row.server_process_generation !== row.process_generation || typeof row.build_id !== "string" ||
        !/^[A-Za-z0-9._+-]{1,128}$/.test(row.build_id)) return null;
    return {
      allocationRequestId: row.allocation_request_id,
      matchId: row.match_id,
      serverInstanceId: row.server_instance_id,
      serverProcessGeneration: Number(row.server_process_generation),
      buildId: row.build_id,
    };
  }
}
