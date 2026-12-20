import { randomInt, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { MatchmakingRegion } from "./postgres-matchmaking-ticket-store.js";

export interface PendingMatchPlayer {
  accountId: string;
  allocationRequestId: string;
  team: 0 | 1;
  teamSlot: number;
}
export interface ClaimedMatchmakingMatch {
  matchId: string;
  region: MatchmakingRegion;
  buildId: string;
  allocationExpiresAtSeconds: number;
  attempt: number;
  leaseToken: string;
  players: PendingMatchPlayer[];
}
export type MatchAllocationFailureResult = "retry_scheduled" | "failed" | "lease_lost";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class PostgresMatchmakingMatchStore {
  constructor(private readonly pool: Pool) {}

  /** Form only complete Mutation Wars 5v5 matches; no other playlist is implicitly enabled. */
  async formReadyMatches(limit = 10): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit is outside safe bounds.");
    const client: PoolClient = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const lock = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('psz:mutation-wars:match-formation', 0)) AS acquired",
      );
      if (lock.rows[0]?.acquired !== true) {
        await client.query("COMMIT");
        open = false;
        return 0;
      }

      const groups = await client.query<{ region: MatchmakingRegion; build_id: string }>(
        "SELECT region, build_id FROM matchmaking_tickets " +
        "WHERE status = 'waiting' AND playlist = 'mutation-wars' AND expires_at > clock_timestamp() " +
        "GROUP BY region, build_id HAVING COUNT(*) >= 10 " +
        "ORDER BY MIN(created_at), region, build_id LIMIT $1",
        [limit],
      );
      let formed = 0;
      for (const group of groups.rows) {
        const tickets = await client.query<{
          ticket_id: string; account_id: string;
        }>(
          "SELECT ticket_id, account_id FROM matchmaking_tickets " +
          "WHERE status = 'waiting' AND playlist = 'mutation-wars' AND region = $1 AND build_id = $2 " +
          "AND expires_at > clock_timestamp() ORDER BY created_at, ticket_id " +
          "LIMIT 10 FOR UPDATE SKIP LOCKED",
          [group.region, group.build_id],
        );
        if (tickets.rows.length !== 10 || new Set(tickets.rows.map(row => row.account_id)).size !== 10) continue;

        const matchId = randomUUID();
        const expiry = await client.query<{ expires_at: Date }>(
          "SELECT date_trunc('second', clock_timestamp() + interval '15 minutes') AS expires_at",
        );
        const inserted = await client.query(
          "INSERT INTO matchmaking_matches (match_id, playlist, region, build_id, allocation_expires_at) " +
          "VALUES ($1::uuid, 'mutation-wars', $2, $3, $4) ON CONFLICT DO NOTHING",
          [matchId, group.region, group.build_id, expiry.rows[0]!.expires_at],
        );
        if (inserted.rowCount !== 1) throw new Error("Match ID collision.");

        const shuffled = [...tickets.rows];
        for (let index = shuffled.length - 1; index > 0; index -= 1) {
          const swapIndex = randomInt(index + 1);
          [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex]!, shuffled[index]!];
        }
        for (let index = 0; index < shuffled.length; index += 1) {
          const ticket = shuffled[index]!;
          await client.query(
            "INSERT INTO matchmaking_match_players (match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
            "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
            [matchId, ticket.ticket_id, ticket.account_id, randomUUID(), index < 5 ? 0 : 1, index < 5 ? index : index - 5],
          );
        }
        const ticketIds = tickets.rows.map(row => row.ticket_id);
        const changed = await client.query(
          "UPDATE matchmaking_tickets SET status = 'matched', match_id = $1, updated_at = clock_timestamp() " +
          "WHERE ticket_id = ANY($2::uuid[]) AND status = 'waiting' AND expires_at > clock_timestamp()",
          [matchId, ticketIds],
        );
        if (changed.rowCount !== 10) throw new Error("Queue changed while forming match.");
        formed += 1;
      }
      await client.query("COMMIT");
      open = false;
      return formed;
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async claimPendingMatches(input: { workerId: string; limit: number; leaseSeconds: number }): Promise<ClaimedMatchmakingMatch[]> {
    if (!UUID.test(input.workerId) || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100 ||
        !Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 10 || input.leaseSeconds > 900) {
      throw new TypeError("Invalid matchmaking worker claim.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const expired = await client.query<{ match_id: string }>(
        "UPDATE matchmaking_matches SET status = 'failed', last_error_code = 'allocation_window_expired', " +
        "worker_id = NULL, lease_token = NULL, locked_until = NULL, updated_at = clock_timestamp() " +
        "WHERE status = 'allocation_pending' AND allocation_expires_at <= clock_timestamp() " +
        "AND (locked_until IS NULL OR locked_until <= clock_timestamp()) RETURNING match_id",
      );
      if (expired.rows.length > 0) {
        await client.query(
          "UPDATE matchmaking_tickets SET status = 'expired', match_id = NULL, updated_at = clock_timestamp() " +
          "WHERE match_id = ANY($1::text[]) AND status = 'matched'",
          [expired.rows.map(row => row.match_id)],
        );
      }
      const claimed = await client.query<{
        match_id: string; region: MatchmakingRegion; build_id: string;
        allocation_expires_at: Date; attempts: number; lease_token: string;
      }>(
        "WITH candidates AS (" +
        " SELECT match_id FROM matchmaking_matches WHERE status = 'allocation_pending' " +
        " AND available_at <= clock_timestamp() AND allocation_expires_at > clock_timestamp() " +
        " AND (locked_until IS NULL OR locked_until <= clock_timestamp()) " +
        " ORDER BY available_at, created_at LIMIT $1 FOR UPDATE SKIP LOCKED" +
        ") UPDATE matchmaking_matches AS target SET worker_id = $2::uuid, lease_token = gen_random_uuid(), " +
        " locked_until = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
        " attempts = target.attempts + 1, updated_at = clock_timestamp() " +
        "FROM candidates WHERE target.match_id = candidates.match_id " +
        "RETURNING target.match_id, target.region, target.build_id, target.allocation_expires_at, target.attempts, target.lease_token",
        [input.limit, input.workerId, input.leaseSeconds],
      );
      const matches: ClaimedMatchmakingMatch[] = [];
      for (const row of claimed.rows) {
        const players = await client.query<{
          account_id: string; allocation_request_id: string; team: 0 | 1; team_slot: number;
        }>(
          "SELECT account_id, allocation_request_id, team, team_slot FROM matchmaking_match_players " +
          "WHERE match_id = $1::uuid ORDER BY team, team_slot",
          [row.match_id],
        );
        if (players.rows.length !== 10) throw new Error("Formed match roster must contain exactly ten players.");
        matches.push({
          matchId: row.match_id,
          region: row.region,
          buildId: row.build_id,
          allocationExpiresAtSeconds: Math.floor(new Date(row.allocation_expires_at).getTime() / 1000),
          attempt: row.attempts,
          leaseToken: row.lease_token,
          players: players.rows.map(player => ({
            accountId: player.account_id,
            allocationRequestId: player.allocation_request_id,
            team: player.team,
            teamSlot: player.team_slot,
          })),
        });
      }
      await client.query("COMMIT");
      open = false;
      return matches;
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async completeAllocation(matchId: string, leaseToken: string, serverInstanceId: string): Promise<boolean> {
    if (!UUID.test(matchId) || !UUID.test(leaseToken) || !UUID.test(serverInstanceId)) {
      throw new TypeError("Invalid match allocation completion.");
    }
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const match = await client.query<{
        allocation_expires_at: Date;
      }>(
        "SELECT allocation_expires_at FROM matchmaking_matches " +
        "WHERE match_id = $1::uuid AND status = 'allocation_pending' " +
        "AND lease_token = $2::uuid AND locked_until > clock_timestamp() " +
        "AND allocation_expires_at > clock_timestamp() FOR UPDATE",
        [matchId, leaseToken],
      );
      if (match.rows.length !== 1) {
        await client.query("COMMIT");
        open = false;
        return false;
      }

      const validation = await client.query<{
        roster_count: number;
        allocation_count: number;
        distinct_accounts: number;
        distinct_requests: number;
        distinct_servers: number;
        allocation_total_count: number;
        valid_allocations: boolean;
      }>(
        "SELECT COUNT(*)::int AS roster_count, " +
        "COUNT(allocation.allocation_request_id)::int AS allocation_count, " +
        "COUNT(DISTINCT player.account_id)::int AS distinct_accounts, " +
        "COUNT(DISTINCT player.allocation_request_id)::int AS distinct_requests, " +
        "COUNT(DISTINCT allocation.server_instance_id)::int AS distinct_servers, " +
        "(SELECT COUNT(*)::int FROM match_allocations AS all_allocations " +
        "WHERE all_allocations.match_id = $1::text) AS allocation_total_count, " +
        "COALESCE(BOOL_AND(" +
        "allocation.allocation_request_id IS NOT NULL " +
        "AND allocation.server_instance_id = $2 " +
        "AND allocation.status = 'allocated' " +
        "AND allocation.expires_at > clock_timestamp() " +
        "AND allocation.server_process_generation >= 1 " +
        "AND server.server_instance_id IS NOT NULL " +
        "AND server.process_generation = allocation.server_process_generation " +
        "), false) AS valid_allocations " +
        "FROM matchmaking_match_players AS player " +
        "LEFT JOIN match_allocations AS allocation " +
        "ON allocation.match_id = player.match_id::text " +
        "AND allocation.account_id = player.account_id " +
        "AND allocation.allocation_request_id = player.allocation_request_id " +
        "LEFT JOIN server_instances AS server " +
        "ON server.server_instance_id::text = allocation.server_instance_id " +
        "WHERE player.match_id = $1::uuid",
        [matchId, serverInstanceId],
      );
      const row = validation.rows[0];
      if (!row || row.roster_count !== 10 || row.allocation_count !== 10 ||
          row.distinct_accounts !== 10 || row.distinct_requests !== 10 ||
          row.distinct_servers !== 1 || row.allocation_total_count !== 10 ||
          row.valid_allocations !== true) {
        await client.query("COMMIT");
        open = false;
        return false;
      }

      const result = await client.query(
        "UPDATE matchmaking_matches SET status = 'allocated', server_instance_id = $3::uuid, " +
        "allocated_at = clock_timestamp(), worker_id = NULL, lease_token = NULL, locked_until = NULL, " +
        "last_error_code = NULL, updated_at = clock_timestamp() " +
        "WHERE match_id = $1::uuid AND status = 'allocation_pending' AND lease_token = $2::uuid " +
        "AND locked_until > clock_timestamp() AND allocation_expires_at > clock_timestamp()",
        [matchId, leaseToken, serverInstanceId],
      );
      await client.query("COMMIT");
      open = false;
      return result.rowCount === 1;
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async failAllocation(input: {
    matchId: string; leaseToken: string; retryable: boolean; maxAttempts: number;
    retryDelaySeconds: number; errorCode: string;
  }): Promise<MatchAllocationFailureResult> {
    if (!UUID.test(input.matchId) || !UUID.test(input.leaseToken) ||
        !Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > 100 ||
        !Number.isSafeInteger(input.retryDelaySeconds) || input.retryDelaySeconds < 1 || input.retryDelaySeconds > 3600 ||
        !/^[a-z0-9_]{1,64}$/.test(input.errorCode)) throw new TypeError("Invalid match allocation failure.");
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const current = await client.query<{ attempts: number; retry_window_open: boolean }>(
        "SELECT attempts, (allocation_expires_at > clock_timestamp() + ($3 * INTERVAL '1 second')) AS retry_window_open " +
        "FROM matchmaking_matches WHERE match_id = $1::uuid AND status = 'allocation_pending' " +
        "AND lease_token = $2::uuid AND locked_until > clock_timestamp() FOR UPDATE",
        [input.matchId, input.leaseToken, input.retryDelaySeconds],
      );
      const row = current.rows[0];
      if (!row) {
        await client.query("COMMIT"); open = false; return "lease_lost";
      }
      const canRetry = input.retryable && row.attempts < input.maxAttempts && row.retry_window_open;
      if (canRetry) {
        await client.query(
          "UPDATE matchmaking_matches SET available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
          "worker_id = NULL, lease_token = NULL, locked_until = NULL, last_error_code = $4, updated_at = clock_timestamp() " +
          "WHERE match_id = $1::uuid AND lease_token = $2::uuid",
          [input.matchId, input.leaseToken, input.retryDelaySeconds, input.errorCode],
        );
        await client.query("COMMIT"); open = false; return "retry_scheduled";
      }
      await client.query(
        "UPDATE matchmaking_matches SET status = 'failed', worker_id = NULL, lease_token = NULL, locked_until = NULL, " +
        "last_error_code = $3, updated_at = clock_timestamp() WHERE match_id = $1::uuid AND lease_token = $2::uuid",
        [input.matchId, input.leaseToken, input.errorCode],
      );
      await client.query(
        "UPDATE matchmaking_tickets SET status = 'expired', match_id = NULL, updated_at = clock_timestamp() " +
        "WHERE match_id = $1 AND status = 'matched'",
        [input.matchId],
      );
      await client.query("COMMIT"); open = false; return "failed";
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
}
