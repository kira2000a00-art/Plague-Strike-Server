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
 * Shared allocator-state adapter. Only the trusted matchmaking process should
 * receive a write-capable instance; game clients must never write allocations.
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
    if (!command.accountId || !command.allocationRequestId || !command.matchId ||
        !command.serverInstanceId || !Number.isSafeInteger(command.expiresAtSeconds)) {
      throw new TypeError("A valid trusted allocation is required.");
    }

    const client: PoolClient = await this.pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      // Serialize replacement for one account across all API instances.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [command.accountId],
      );
      await client.query(
        "UPDATE match_allocations SET status = 'expired' " +
        "WHERE account_id = $1 AND status = 'allocated' AND expires_at <= clock_timestamp()",
        [command.accountId],
      );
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
      "AND server.status IN ('ready', 'allocated', 'in_match') " +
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
