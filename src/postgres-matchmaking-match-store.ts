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

  /**
   * Form complete Mutation Wars 5v5 matches. Each region/build queue has its
   * own transaction-scoped advisory lock, so unrelated queues can progress
   * concurrently without sharing a global formation lock.
   */
  async formReadyMatches(limit = 10): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new TypeError("limit is outside safe bounds.");
    }

    // Fetch more groups than the requested match count so workers can skip
    // busy queues and still make progress on independent region/build pairs.
    const groups = await this.pool.query<{
      region: MatchmakingRegion; build_id: string;
    }>(
      "SELECT region, build_id FROM matchmaking_tickets " +
      "WHERE status = 'waiting' AND playlist = 'mutation-wars' AND expires_at > clock_timestamp() " +
      "GROUP BY region, build_id HAVING COUNT(*) >= 10 " +
      "ORDER BY MIN(created_at), region, build_id LIMIT $1",
      [Math.min(limit * 10, 1_000)],
    );

    let formed = 0;
    for (let groupIndex = 0; groupIndex < groups.rows.length && formed < limit; groupIndex += 1) {
      const group = groups.rows[groupIndex]!;
      const groupsRemaining = groups.rows.length - groupIndex;
      // Distribute the remaining batch budget across the remaining groups.
      // A single busy region/build can still drain multiple matches per cycle.
      const groupBudget = Math.max(1, Math.ceil((limit - formed) / groupsRemaining));
      const client: PoolClient = await this.pool.connect();
      let open = false;
      let formedInGroup = 0;
      try {
        await client.query("BEGIN");
        open = true;

        const lockKey = "psz:mutation-wars:match-formation:" +
          group.region + ":" + group.build_id;
        const lock = await client.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
          [lockKey],
        );
        if (lock.rows[0]?.acquired === true) {
          while (formed + formedInGroup < limit && formedInGroup < groupBudget) {
            const candidates = await client.query<{
              ticket_id: string; account_id: string;
            }>(
              "SELECT ticket_id, account_id FROM matchmaking_tickets " +
              "WHERE status = 'waiting' AND playlist = 'mutation-wars' AND region = $1 AND build_id = $2 " +
              "AND expires_at > clock_timestamp() ORDER BY created_at, ticket_id LIMIT 10",
              [group.region, group.build_id],
            );
            if (candidates.rows.length !== 10 ||
                new Set(candidates.rows.map(row => row.account_id)).size !== 10) break;

            // Match the lock order used by enqueue() and cancel() to avoid
            // deadlocks when queue intake races with match formation.
            const accountIds = candidates.rows.map(row => row.account_id).sort();
            await client.query(
              "WITH ordered_accounts AS MATERIALIZED (" +
              " SELECT account_id FROM unnest($1::text[]) AS candidate(account_id) ORDER BY account_id" +
              ") SELECT pg_advisory_xact_lock(" +
              "hashtextextended('matchmaking-account:' || account_id, 0)) " +
              "FROM ordered_accounts ORDER BY account_id",
              [accountIds],
            );

            // Revalidate after acquiring account locks: a candidate may have
            // been cancelled or expired while this transaction waited.
            const candidateTicketIds = candidates.rows.map(row => row.ticket_id);
            const tickets = await client.query<{
              ticket_id: string; account_id: string;
            }>(
              "SELECT ticket_id, account_id FROM matchmaking_tickets " +
              "WHERE ticket_id = ANY($1::uuid[]) AND status = 'waiting' AND playlist = 'mutation-wars' " +
              "AND region = $2 AND build_id = $3 AND expires_at > clock_timestamp() " +
              "ORDER BY created_at, ticket_id FOR UPDATE",
              [candidateTicketIds, group.region, group.build_id],
            );
            if (tickets.rows.length !== 10 ||
                new Set(tickets.rows.map(row => row.account_id)).size !== 10) break;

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
            const roster = shuffled.map((ticket, index) => ({
              ticketId: ticket.ticket_id,
              accountId: ticket.account_id,
              allocationRequestId: randomUUID(),
              team: index < 5 ? 0 : 1,
              teamSlot: index < 5 ? index : index - 5,
            }));
            await client.query(
              "INSERT INTO matchmaking_match_players " +
              "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
              "SELECT $1::uuid, roster.ticket_id, roster.account_id, roster.allocation_request_id, " +
              "roster.team, roster.team_slot FROM unnest(" +
              "$2::uuid[], $3::text[], $4::text[], $5::smallint[], $6::smallint[]) " +
              "AS roster(ticket_id, account_id, allocation_request_id, team, team_slot)",
              [
                matchId,
                roster.map(player => player.ticketId),
                roster.map(player => player.accountId),
                roster.map(player => player.allocationRequestId),
                roster.map(player => player.team),
                roster.map(player => player.teamSlot),
              ],
            );
            const ticketIds = tickets.rows.map(row => row.ticket_id);
            const changed = await client.query(
              "UPDATE matchmaking_tickets SET status = 'matched', match_id = $1, updated_at = clock_timestamp() " +
              "WHERE ticket_id = ANY($2::uuid[]) AND status = 'waiting' AND expires_at > clock_timestamp()",
              [matchId, ticketIds],
            );
            if (changed.rowCount !== 10) throw new Error("Queue changed while forming match.");
            formedInGroup += 1;
          }
        }

        await client.query("COMMIT");
        open = false;
        formed += formedInGroup;
      } catch (error) {
        if (open) await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
    return formed;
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
    const result = await this.pool.query(
      "UPDATE matchmaking_matches SET status = 'allocated', server_instance_id = $3::uuid, " +
      "allocated_at = clock_timestamp(), worker_id = NULL, lease_token = NULL, locked_until = NULL, " +
      "last_error_code = NULL, updated_at = clock_timestamp() " +
      "WHERE match_id = $1::uuid AND status = 'allocation_pending' AND lease_token = $2::uuid " +
      "AND locked_until > clock_timestamp()",
      [matchId, leaseToken, serverInstanceId],
    );
    return result.rowCount === 1;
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
