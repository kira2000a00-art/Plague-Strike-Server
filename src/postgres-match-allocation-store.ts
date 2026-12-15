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

  async createAllocation(command: CreateMatchAllocationCommand): Promise<CreateMatchAllocationResult> {
    if (typeof command.accountId !== "string" || !command.accountId ||
        typeof command.allocationRequestId !== "string" || !command.allocationRequestId ||
        typeof command.matchId !== "string" || !command.matchId ||
        typeof command.serverInstanceId !== "string" || !command.serverInstanceId ||
        !Number.isSafeInteger(command.expiresAtSeconds)) {
      throw new TypeError("A valid trusted allocation is required.");
    }

    const client: PoolClient = await this.pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      // Stable lock order: account first, then server. Concurrent requests for
      // one account or one server cannot over-allocate either resource.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [command.accountId],
      );
      const serverResult = await client.query<{
        status: string;
        current_players: number;
        max_players: number;
        heartbeat_fresh: boolean;
      }>(
        "SELECT status, current_players, max_players, " +
        "(last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
        "FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [command.serverInstanceId, this.serverHeartbeatMaxAgeSeconds],
      );
      const server = serverResult.rows[0];
      if (!server || server.heartbeat_fresh !== true) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_conflict" };
      }

      await client.query(
        "UPDATE match_allocations SET status = 'expired' " +
        "WHERE account_id = $1 AND status = 'allocated' AND expires_at <= clock_timestamp()",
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
        "(allocation_request_id, account_id, match_id, server_instance_id, expires_at) " +
        "VALUES ($1, $2, $3, $4, to_timestamp($5))",
        [command.allocationRequestId, command.accountId, command.matchId,
          command.serverInstanceId, command.expiresAtSeconds],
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
    }>(
      "SELECT allocation.allocation_request_id, allocation.match_id, allocation.server_instance_id " +
      "FROM match_allocations AS allocation " +
      "INNER JOIN server_instances AS server " +
      "ON server.server_instance_id::text = allocation.server_instance_id " +
      "WHERE allocation.account_id = $1 AND allocation.status = 'allocated' " +
      "AND allocation.expires_at > clock_timestamp() " +
      "AND server.status IN ('allocated', 'in_match') " +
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
    };
  }
}
