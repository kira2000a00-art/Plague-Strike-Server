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
  constructor(
    private readonly pool: Pool,
    private readonly serverHeartbeatMaxAgeSeconds = 30,
  ) {
    if (!Number.isSafeInteger(serverHeartbeatMaxAgeSeconds) ||
        serverHeartbeatMaxAgeSeconds < 5 || serverHeartbeatMaxAgeSeconds > 300) {
      throw new TypeError("Server heartbeat age must be between 5 and 300 seconds.");
    }
  }

  /** Form only complete Mutation Wars 5v5 matches; no other playlist is implicitly enabled. */
  async formReadyMatches(limit = 10): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit is outside safe bounds.");
    const client: PoolClient = await this.pool.connect();
    let open = false;
    let releaseError: Error | undefined;
    try {
      open = true;
      await client.query("BEGIN");
      // No global formation lock: concurrent workers take disjoint row batches via SKIP LOCKED.
      const groups = await client.query<{ region: MatchmakingRegion; build_id: string }>(
        "SELECT region, build_id FROM matchmaking_tickets " +
        "WHERE status = 'waiting' AND playlist = 'mutation-wars' AND expires_at > clock_timestamp() " +
        "GROUP BY region, build_id HAVING COUNT(*) >= 10 " +
        "ORDER BY MIN(created_at), region, build_id LIMIT $1",
        [limit],
      );
      let formed = 0;
      for (const group of groups.rows) {
        // Matchmaking intake/cancellation serialize on the account advisory lock.
        // Acquire those locks before ticket row locks, in stable order, so an enqueue
        // cannot pass its active-match check while this transaction forms the match.
        const candidateAccounts = await client.query<{ account_id: string }>(
          "SELECT account_id FROM matchmaking_tickets " +
          "WHERE status = 'waiting' AND playlist = 'mutation-wars' AND region = $1 AND build_id = $2 " +
          "AND expires_at > clock_timestamp() GROUP BY account_id " +
          "ORDER BY MIN(created_at), account_id LIMIT 1000",
          [group.region, group.build_id],
        );
        // Try account locks before ticket row locks. Busy accounts are skipped so
        // concurrent formation workers can select disjoint batches instead of
        // blocking behind the same first ten candidates.
        const accountIds: string[] = [];
        for (const accountId of candidateAccounts.rows.map(row => row.account_id).sort()) {
          const lock = await client.query<{ locked: boolean }>(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked",
            ["matchmaking-account:" + accountId],
          );
          if (lock.rows[0]?.locked === true) accountIds.push(accountId);
          if (accountIds.length === 10) break;
        }
        if (accountIds.length !== 10) continue;
        const tickets = await client.query<{
          ticket_id: string; account_id: string;
        }>(
          "SELECT ticket_id, account_id FROM matchmaking_tickets " +
          "WHERE status = 'waiting' AND playlist = 'mutation-wars' AND region = $1 AND build_id = $2 " +
          "AND account_id = ANY($3::text[]) AND expires_at > clock_timestamp() " +
          "ORDER BY created_at, ticket_id LIMIT 10 FOR UPDATE SKIP LOCKED",
          [group.region, group.build_id, accountIds],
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
      if (open) {
        await client.query("ROLLBACK").catch(rollbackError => {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("PostgreSQL transaction rollback failed.");
        });
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async acquireWorkerLock(workerId: string): Promise<() => Promise<void>> {
    if (!UUID.test(workerId)) throw new TypeError("Invalid matchmaking worker ID.");
    const client = await this.pool.connect();
    let result: { rows: Array<{ acquired: boolean }> };
    try {
      result = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
        ["matchmaking-worker-owner:" + workerId],
      );
    } catch (error) {
      // The lock may have been acquired even if its acknowledgement was lost.
      // Destroy this session so PostgreSQL releases any uncertain session lock.
      client.release(error instanceof Error ? error : new Error("Worker lock acquisition outcome is uncertain."));
      throw error;
    }
    if (result.rows[0]?.acquired !== true) {
      client.release();
      throw new Error("A matchmaking worker with this stable ID is already running.");
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        const unlock = await client.query<{ unlocked: boolean }>(
          "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
          ["matchmaking-worker-owner:" + workerId],
        );
        if (unlock.rows[0]?.unlocked !== true) {
          throw new Error("Matchmaking worker advisory lock was not held at shutdown.");
        }
      } catch (error) {
        // Never return a session to the pool if it may still own the lock.
        client.release(error instanceof Error ? error : new Error("Worker lock release outcome is uncertain."));
        throw error;
      }
      client.release();
    };
  }

  async claimPendingMatches(input: { workerId: string; claimRequestId: string; limit: number; leaseSeconds: number }): Promise<ClaimedMatchmakingMatch[]> {
    if (!UUID.test(input.workerId) || !UUID.test(input.claimRequestId) || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100 ||
        !Number.isSafeInteger(input.leaseSeconds) || input.leaseSeconds < 10 || input.leaseSeconds > 900) {
      throw new TypeError("Invalid matchmaking worker claim.");
    }
    const client = await this.pool.connect();
    let open = false;
    let releaseError: Error | undefined;
    try {
      open = true;
      await client.query("BEGIN");
      // Serialize retries of one logical claim request. A committed request is
      // immutable: retries may recover its still-live leases, but never claim
      // additional matches or increment attempts again.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["matchmaking-worker-claim:" + input.workerId],
      );
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["match-request:" + input.claimRequestId],
      );
      const priorRequest = await client.query<{ worker_id: string }>(
        "SELECT worker_id FROM matchmaking_match_claim_requests WHERE claim_request_id = $1::uuid",
        [input.claimRequestId],
      );
      if (priorRequest.rows.length > 0) {
        if (priorRequest.rows[0]?.worker_id !== input.workerId) {
          throw new Error("Match claim request ID is already owned by another worker.");
        }
        const priorClaims = await client.query<{
          match_id: string; region: MatchmakingRegion; build_id: string;
          allocation_expires_at: Date; attempts: number; lease_token: string;
        }>(
          "SELECT match_id, region, build_id, allocation_expires_at, attempts, lease_token " +
          "FROM matchmaking_matches WHERE claim_request_id = $1::uuid AND worker_id = $2::uuid " +
          "AND status = 'allocation_pending' AND lease_token IS NOT NULL " +
          "AND locked_until > clock_timestamp() AND allocation_expires_at > clock_timestamp() " +
          "ORDER BY created_at, match_id",
          [input.claimRequestId, input.workerId],
        );
        const recovered = await this.loadClaimedMatches(client, priorClaims.rows);
        await client.query("COMMIT");
        open = false;
        return recovered;
      }

      // Recover unfinished leases from an earlier process incarnation of this worker.
      const recoveredRows = await client.query<{
        match_id: string; region: MatchmakingRegion; build_id: string;
        allocation_expires_at: Date; attempts: number; lease_token: string;
      }>(
        "WITH candidates AS (" +
        " SELECT match_id FROM matchmaking_matches WHERE status = 'allocation_pending' " +
        " AND worker_id = $1::uuid AND lease_token IS NOT NULL " +
        " AND allocation_expires_at > clock_timestamp() " +
        " ORDER BY created_at, match_id LIMIT $2 FOR UPDATE SKIP LOCKED" +
        "), request AS (" +
        " INSERT INTO matchmaking_match_claim_requests (claim_request_id, worker_id) " +
        " SELECT $3::uuid, $1::uuid WHERE EXISTS (SELECT 1 FROM candidates) " +
        " RETURNING claim_request_id" +
        ") UPDATE matchmaking_matches AS target SET claim_request_id = request.claim_request_id, " +
        " lease_token = gen_random_uuid(), locked_until = clock_timestamp() + ($4 * INTERVAL '1 second'), " +
        " updated_at = clock_timestamp() FROM candidates, request " +
        " WHERE target.match_id = candidates.match_id " +
        "RETURNING target.match_id, target.region, target.build_id, target.allocation_expires_at, target.attempts, target.lease_token",
        [input.workerId, input.limit, input.claimRequestId, input.leaseSeconds],
      );
      if (recoveredRows.rows.length > 0) {
        const recovered = await this.loadClaimedMatches(client, recoveredRows.rows);
        await client.query(
          "DELETE FROM matchmaking_match_claim_requests WHERE worker_id = $1::uuid " +
          "AND claim_request_id NOT IN (SELECT claim_request_id FROM matchmaking_match_claim_requests " +
          "WHERE worker_id = $1::uuid ORDER BY request_sequence DESC LIMIT 2)",
          [input.workerId],
        );
        await client.query("COMMIT");
        open = false;
        return recovered;
      }

      const expiredCandidates = await client.query<{ match_id: string }>(
        "SELECT match_id FROM matchmaking_matches WHERE status = 'allocation_pending' " +
        "AND allocation_expires_at <= clock_timestamp() " +
        "AND (locked_until IS NULL OR locked_until <= clock_timestamp()) " +
        "ORDER BY allocation_expires_at, match_id LIMIT $1",
        [input.limit],
      );
      for (const candidate of expiredCandidates.rows) {
        // Expiry cleanup uses the same match -> server -> match-row lock order
        // as allocation and lifecycle operations, so a late allocator commit
        // cannot race the terminal transition or leave reservations behind.
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          ["match:" + candidate.match_id],
        );
        const assigned = await client.query<{ server_instance_id: string }>(
          "SELECT DISTINCT server_instance_id FROM match_allocations " +
          "WHERE match_id = $1 AND status = 'allocated' ORDER BY server_instance_id",
          [candidate.match_id],
        );
        const serverIds = assigned.rows.map(row => row.server_instance_id);
        const lockedServers = serverIds.length > 0
          ? await client.query<{
            server_instance_id: string; status: string; current_players: number; heartbeat_fresh: boolean;
          }>(
            "SELECT server_instance_id, status, current_players, " +
            "(last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
            "FROM server_instances WHERE server_instance_id = ANY($1::uuid[]) " +
            "ORDER BY server_instance_id FOR UPDATE",
            [serverIds, this.serverHeartbeatMaxAgeSeconds],
          )
          : { rows: [] as Array<{ server_instance_id: string; status: string; current_players: number; heartbeat_fresh: boolean }> };
        const expired = await client.query(
          "UPDATE matchmaking_matches SET status = 'failed', last_error_code = 'allocation_window_expired', " +
          "worker_id = NULL, lease_token = NULL, locked_until = NULL, updated_at = clock_timestamp() " +
          "WHERE match_id = $1::uuid AND status = 'allocation_pending' " +
          "AND allocation_expires_at <= clock_timestamp() " +
          "AND (locked_until IS NULL OR locked_until <= clock_timestamp())",
          [candidate.match_id],
        );
        if (expired.rowCount !== 1) continue;
        await client.query(
          "UPDATE matchmaking_tickets SET status = 'expired', match_id = NULL, updated_at = clock_timestamp() " +
          "WHERE match_id = $1 AND status = 'matched'",
          [candidate.match_id],
        );
        await client.query(
          "UPDATE match_allocations SET status = 'expired' " +
          "WHERE match_id = $1 AND status = 'allocated'",
          [candidate.match_id],
        );
        await client.query(
          "UPDATE admission_reservations SET status = CASE " +
          "WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'cancelled' END, " +
          "protected_grant_token = NULL WHERE match_id = $1 AND status = 'reserved'",
          [candidate.match_id],
        );
        for (const server of lockedServers.rows) {
          if (server.status !== "allocated" || server.current_players !== 0) continue;
          await client.query(
            "UPDATE server_instances SET status = $2, updated_at = clock_timestamp() " +
            "WHERE server_instance_id = $1::uuid AND status = 'allocated' AND current_players = 0 " +
            "AND NOT EXISTS (SELECT 1 FROM match_allocations WHERE server_instance_id = $1::text " +
            "AND status = 'allocated' AND expires_at > clock_timestamp()) " +
            "AND NOT EXISTS (SELECT 1 FROM matchmaking_matches WHERE server_instance_id = $1::uuid " +
            "AND match_id <> $3::uuid AND status IN ('allocated', 'in_progress'))",
            [server.server_instance_id, server.heartbeat_fresh === true ? "ready" : "offline", candidate.match_id],
          );
        }
      }
      const candidates = await client.query<{ match_id: string }>(
        "SELECT match_id FROM matchmaking_matches WHERE status = 'allocation_pending' " +
        "AND available_at <= clock_timestamp() AND allocation_expires_at > clock_timestamp() " +
        "AND (locked_until IS NULL OR locked_until <= clock_timestamp()) " +
        "ORDER BY available_at, created_at LIMIT $1 FOR UPDATE SKIP LOCKED",
        [input.limit],
      );
      if (candidates.rows.length === 0) {
        // Empty polling cycles have no lease side effects. Do not persist a
        // permanent idempotency row for every idle worker poll.
        await client.query("COMMIT");
        open = false;
        return [];
      }
      const claimed = await client.query<{
        match_id: string; region: MatchmakingRegion; build_id: string;
        allocation_expires_at: Date; attempts: number; lease_token: string;
      }>(
        "WITH request AS (" +
        " INSERT INTO matchmaking_match_claim_requests (claim_request_id, worker_id) " +
        " VALUES ($4::uuid, $2::uuid) RETURNING claim_request_id" +
        ") UPDATE matchmaking_matches AS target SET worker_id = $2::uuid, lease_token = gen_random_uuid(), " +
        "locked_until = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
        "claim_request_id = request.claim_request_id, attempts = target.attempts + 1, updated_at = clock_timestamp() " +
        "FROM request WHERE target.match_id = ANY($1::uuid[]) " +
        "RETURNING target.match_id, target.region, target.build_id, target.allocation_expires_at, target.attempts, target.lease_token",
        [candidates.rows.map(row => row.match_id), input.workerId, input.leaseSeconds, input.claimRequestId],
      );
      const matches = await this.loadClaimedMatches(client, claimed.rows);
      await client.query(
        "DELETE FROM matchmaking_match_claim_requests WHERE worker_id = $1::uuid " +
          "AND claim_request_id NOT IN (SELECT claim_request_id FROM matchmaking_match_claim_requests " +
          "WHERE worker_id = $1::uuid ORDER BY request_sequence DESC LIMIT 2)",
        [input.workerId],
      );
      await client.query("COMMIT");
      open = false;
      return matches;
    } catch (error) {
      if (open) {
        await client.query("ROLLBACK").catch(rollbackError => {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("PostgreSQL transaction rollback failed.");
        });
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  private async loadClaimedMatches(
    client: PoolClient,
    rows: Array<{
      match_id: string; region: MatchmakingRegion; build_id: string;
      allocation_expires_at: Date; attempts: number; lease_token: string;
    }>,
  ): Promise<ClaimedMatchmakingMatch[]> {
    const matches: ClaimedMatchmakingMatch[] = [];
    for (const row of rows) {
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
    return matches;
  }

  async completeAllocation(matchId: string, leaseToken: string, serverInstanceId: string): Promise<boolean> {
    if (!UUID.test(matchId) || !UUID.test(leaseToken) || !UUID.test(serverInstanceId)) {
      throw new TypeError("Invalid match allocation completion.");
    }
    const client = await this.pool.connect();
    let transactionOpen = false;
    let releaseError: Error | undefined;
    try {
      // Use the same lock order as lifecycle processing: match advisory lock,
      // server row, then match row. This prevents a process-generation change
      // from racing the allocation completion decision.
      transactionOpen = true;
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["match:" + matchId],
      );
      const server = await client.query<{
        process_generation: string;
        status: string;
        heartbeat_fresh: boolean;
      }>(
        "SELECT process_generation, status, " +
        "(last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
        "FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [serverInstanceId, this.serverHeartbeatMaxAgeSeconds],
      );
      const match = await client.query<{
        status: string;
        lease_owned: boolean;
        lease_active: boolean;
        same_server: boolean;
      }>(
        "SELECT status, (lease_token = $2::uuid) AS lease_owned, " +
        "(locked_until > clock_timestamp()) AS lease_active, " +
        "(server_instance_id = $3::uuid) AS same_server " +
        "FROM matchmaking_matches WHERE match_id = $1::uuid FOR UPDATE",
        [matchId, leaseToken, serverInstanceId],
      );
      const serverRow = server.rows[0];
      const matchRow = match.rows[0];
      if (!serverRow || !matchRow || serverRow.heartbeat_fresh !== true ||
          !["allocated", "in_match", "draining"].includes(serverRow.status)) {
        await client.query("COMMIT");
        transactionOpen = false;
        return false;
      }

      const allocations = await client.query<{ active_count: number }>(
        "SELECT COUNT(*)::int AS active_count FROM match_allocations " +
        "WHERE match_id = $1::uuid::text AND server_instance_id = $2::uuid::text " +
        "AND server_process_generation = $3::bigint AND status = 'allocated' " +
        "AND expires_at > clock_timestamp()",
        [matchId, serverInstanceId, serverRow.process_generation],
      );
      if (allocations.rows[0]?.active_count !== 10) {
        await client.query("COMMIT");
        transactionOpen = false;
        return false;
      }

      if (matchRow.status === "allocation_pending" && matchRow.lease_owned && matchRow.lease_active) {
        const updated = await client.query(
          "UPDATE matchmaking_matches SET status = 'allocated', server_instance_id = $3::uuid, " +
          "allocated_at = clock_timestamp(), worker_id = NULL, lease_token = NULL, locked_until = NULL, " +
          "last_error_code = NULL, updated_at = clock_timestamp() " +
          "WHERE match_id = $1::uuid AND status = 'allocation_pending' AND lease_token = $2::uuid " +
          "AND locked_until > clock_timestamp()",
          [matchId, leaseToken, serverInstanceId],
        );
        await client.query("COMMIT");
        transactionOpen = false;
        return updated.rowCount === 1;
      }

      const replayed = matchRow.status === "allocated" && matchRow.same_server;
      await client.query("COMMIT");
      transactionOpen = false;
      return replayed;
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("Match completion rollback failed.");
        }
      }
      throw error;
    } finally {
      client.release(releaseError);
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
    let transactionOpen = false;
    let releaseError: Error | undefined;
    try {
      // Treat BEGIN as potentially successful even if its acknowledgement is lost.
      transactionOpen = true;
      await client.query("BEGIN");
      // Keep the same lock order as allocator/lifecycle operations: match
      // advisory lock, assigned server rows in stable order, then match row.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["match:" + input.matchId],
      );
      const assignedServers = await client.query<{ server_instance_id: string }>(
        "SELECT DISTINCT server_instance_id FROM match_allocations " +
        "WHERE match_id = $1 AND status = 'allocated' ORDER BY server_instance_id",
        [input.matchId],
      );
      const serverIds = assignedServers.rows.map(row => row.server_instance_id);
      const lockedServers = serverIds.length > 0
        ? await client.query<{
          server_instance_id: string;
          status: string;
          current_players: number;
          heartbeat_fresh: boolean;
        }>(
          "SELECT server_instance_id, status, current_players, " +
          "(last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
          "FROM server_instances WHERE server_instance_id = ANY($1::uuid[]) " +
          "ORDER BY server_instance_id FOR UPDATE",
          [serverIds, this.serverHeartbeatMaxAgeSeconds],
        )
        : { rows: [] as Array<{ server_instance_id: string; status: string; current_players: number; heartbeat_fresh: boolean }> };
      const current = await client.query<{ attempts: number; retry_window_open: boolean }>(
        "SELECT attempts, (allocation_expires_at > clock_timestamp() + ($3 * INTERVAL '1 second')) AS retry_window_open " +
        "FROM matchmaking_matches WHERE match_id = $1::uuid AND status = 'allocation_pending' " +
        "AND lease_token = $2::uuid AND locked_until > clock_timestamp() FOR UPDATE",
        [input.matchId, input.leaseToken, input.retryDelaySeconds],
      );
      const row = current.rows[0];
      if (!row) {
        const prior = await client.query<{ outcome: MatchAllocationFailureResult }>(
          "SELECT outcome FROM matchmaking_match_allocation_failures " +
          "WHERE match_id = $1::uuid AND lease_token = $2::uuid",
          [input.matchId, input.leaseToken],
        );
        await client.query("COMMIT");
        transactionOpen = false;
        return prior.rows[0]?.outcome ?? "lease_lost";
      }

      const canRetry = input.retryable && row.attempts < input.maxAttempts && row.retry_window_open;
      const outcome: "retry_scheduled" | "failed" = canRetry ? "retry_scheduled" : "failed";
      if (canRetry) {
        const changed = await client.query(
          "UPDATE matchmaking_matches SET available_at = clock_timestamp() + ($3 * INTERVAL '1 second'), " +
          "worker_id = NULL, lease_token = NULL, locked_until = NULL, last_error_code = $4, updated_at = clock_timestamp() " +
          "WHERE match_id = $1::uuid AND lease_token = $2::uuid",
          [input.matchId, input.leaseToken, input.retryDelaySeconds, input.errorCode],
        );
        if (changed.rowCount !== 1) throw new Error("Match allocation retry lost its lease while locked.");
      } else {
        const changed = await client.query(
          "UPDATE matchmaking_matches SET status = 'failed', worker_id = NULL, lease_token = NULL, locked_until = NULL, " +
          "last_error_code = $3, updated_at = clock_timestamp() WHERE match_id = $1::uuid AND lease_token = $2::uuid",
          [input.matchId, input.leaseToken, input.errorCode],
        );
        if (changed.rowCount !== 1) throw new Error("Match allocation failure lost its lease while locked.");
        await client.query(
          "UPDATE matchmaking_tickets SET status = 'expired', match_id = NULL, updated_at = clock_timestamp() " +
          "WHERE match_id = $1 AND status = 'matched'",
          [input.matchId],
        );

        // A terminal failure must release reservations committed by an earlier
        // allocator attempt. Otherwise the server remains 'allocated' and can
        // never be selected for another match after those reservations expire.
        await client.query(
          "UPDATE match_allocations SET status = 'expired' " +
          "WHERE match_id = $1 AND status = 'allocated'",
          [input.matchId],
        );
        await client.query(
          "UPDATE admission_reservations SET status = CASE " +
          "WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'cancelled' END, " +
          "protected_grant_token = NULL WHERE match_id = $1 AND status = 'reserved'",
          [input.matchId],
        );
        for (const server of lockedServers.rows) {
          if (server.status !== "allocated" || server.current_players !== 0) continue;
          const reusable = server.heartbeat_fresh === true;
          await client.query(
            "UPDATE server_instances SET status = $2, updated_at = clock_timestamp() " +
            "WHERE server_instance_id = $1::uuid AND status = 'allocated' AND current_players = 0 " +
            "AND NOT EXISTS (SELECT 1 FROM match_allocations WHERE server_instance_id = $1::text " +
            "AND status = 'allocated' AND expires_at > clock_timestamp()) " +
            "AND NOT EXISTS (SELECT 1 FROM matchmaking_matches WHERE server_instance_id = $1::uuid " +
            "AND match_id <> $3::uuid AND status IN ('allocated', 'in_progress'))",
            [server.server_instance_id, reusable ? "ready" : "offline", input.matchId],
          );
        }
      }

      await client.query(
        "INSERT INTO matchmaking_match_allocation_failures (match_id, lease_token, outcome, error_code) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4)",
        [input.matchId, input.leaseToken, outcome, input.errorCode],
      );
      await client.query("COMMIT");
      transactionOpen = false;
      return outcome;
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query("ROLLBACK");
          transactionOpen = false;
        } catch (rollbackError) {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("Match allocation failure rollback failed.");
        }
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
}
