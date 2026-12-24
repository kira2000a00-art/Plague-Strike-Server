import type { Pool } from "pg";
import { PostgresExpiredMatchRecoveryShardLeases } from "./postgres-expired-match-recovery-shard-leases.js";

interface TransactionReleaseState {
  discardError?: Error;
}

async function rollbackPreservingError(
  client: import("pg").PoolClient,
  operationError: unknown,
  releaseState: TransactionReleaseState,
): Promise<never> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    const discardError = rollbackError instanceof Error
      ? rollbackError
      : new Error("PostgreSQL transaction rollback failed.", { cause: rollbackError });
    releaseState.discardError = discardError;
    throw new AggregateError(
      [operationError, rollbackError],
      "PostgreSQL operation failed and its transaction rollback also failed; the connection will be discarded.",
      { cause: operationError },
    );
  }
  throw operationError;
}

async function rollbackForResult(
  client: import("pg").PoolClient,
  releaseState: TransactionReleaseState,
): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    releaseState.discardError = rollbackError instanceof Error
      ? rollbackError
      : new Error("PostgreSQL transaction rollback failed.", { cause: rollbackError });
    throw rollbackError;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ExpiredMatchLeaseRecoveryResult {
  examined: number;
  recovered: number;
  skipped: number;
  inconsistent: number;
}

/** Recovery counters plus the number of shard leases actually acquired by this cycle. */
export interface ShardedExpiredMatchLeaseRecoveryResult extends ExpiredMatchLeaseRecoveryResult {
  shardsClaimed: number;
}

/**
 * Reconciles allocated matches whose admission window expired and in-progress matches whose trusted Dedicated Server lease expired.
 *
 * An expired allocation window or lease is not a trustworthy game result. Recovery therefore
 * fails the match without creating a result row, expires its ten allocations,
 * invalidates pending admission grants, expires the ten queue tickets and
 * takes the assigned server out of the admission/allocation path.
 */
export class PostgresExpiredMatchLeaseRecoveryStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async inspectExpired(limit = 1000): Promise<number> {
    validateLimit(limit);
    const result = await this.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM (" +
      "SELECT match_id FROM (" +
      "(SELECT match_id, lease_expires_at AS expires_at FROM matchmaking_matches " +
      "WHERE status = 'in_progress' AND lease_expires_at <= clock_timestamp() " +
      "ORDER BY lease_expires_at, match_id LIMIT $1) " +
      "UNION ALL " +
      "(SELECT match_id, allocation_expires_at AS expires_at FROM matchmaking_matches " +
      "WHERE status = 'allocated' AND allocation_expires_at <= clock_timestamp() " +
      "ORDER BY allocation_expires_at, match_id LIMIT $1)" +
      ") AS candidates ORDER BY expires_at, match_id LIMIT $1" +
      ") AS expired",
      [limit],
    );
    return Number(result.rows[0]?.count ?? "0");
  }

  async recoverExpired(limit = 100): Promise<ExpiredMatchLeaseRecoveryResult> {
    validateLimit(limit);
    const candidates = await this.claimExpiredCandidates(limit);
    const result: ExpiredMatchLeaseRecoveryResult = {
      examined: candidates.length,
      recovered: 0,
      skipped: 0,
      inconsistent: 0,
    };
    for (const candidate of candidates) {
      const outcome = await this.recoverOne(candidate.match_id, candidate.server_instance_id);
      if (outcome === "recovered") result.recovered += 1;
      else if (outcome === "skipped") result.skipped += 1;
      else result.inconsistent += 1;
    }
    return result;
  }


  /** Process one leased shard using its own durable scan cursor. */
  async recoverExpiredShard(
    lease: import("./postgres-expired-match-recovery-shard-leases.js").ExpiredMatchRecoveryShardLease,
    limit = 100,
    leaseSeconds = 900,
  ): Promise<ExpiredMatchLeaseRecoveryResult> {
    validateLimit(limit);
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 900) {
      throw new TypeError("Recovery shard lease duration must be from 10 to 900 seconds.");
    }
    if (!lease || !Number.isInteger(lease.shardId) || lease.shardId < 0 || lease.shardId >= 16 ||
        typeof lease.ownerId !== "string" || !UUID.test(lease.ownerId) ||
        typeof lease.ownershipEpoch !== "string" || !/^(0|[1-9][0-9]*)$/.test(lease.ownershipEpoch)) {
      throw new TypeError("A valid recovery shard lease is required.");
    }
    const candidates = await this.claimExpiredShardCandidates(lease, limit);
    const result: ExpiredMatchLeaseRecoveryResult = {
      examined: candidates.length, recovered: 0, skipped: 0, inconsistent: 0,
    };
    const leases = new PostgresExpiredMatchRecoveryShardLeases(this.pool);
    for (const candidate of candidates) {
      // Refresh ownership before each match transaction. If the lease expired or
      // another worker took over, fail closed and let the next sweep rediscover
      // the unprocessed candidates from the durable cursor.
      if (!(await leases.renew(lease, leaseSeconds))) {
        throw new Error("Recovery shard lease expired before candidate reconciliation.");
      }
      const outcome = await this.recoverOne(candidate.match_id, candidate.server_instance_id, lease);
      if (outcome === "recovered") result.recovered += 1;
      else if (outcome === "skipped") result.skipped += 1;
      else result.inconsistent += 1;
    }
    return result;
  }

  private async claimExpiredShardCandidates(
    lease: import("./postgres-expired-match-recovery-shard-leases.js").ExpiredMatchRecoveryShardLease,
    limit: number,
  ): Promise<Array<{ match_id: string; server_instance_id: string | null }>> {
    const client = await this.pool.connect();
    const releaseState: TransactionReleaseState = {};
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const owner = await client.query(
        "SELECT shard_id FROM expired_match_recovery_shard_ownership WHERE shard_id = $1 " +
        "AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
        "AND lease_expires_at > clock_timestamp() FOR SHARE",
        [lease.shardId, lease.ownerId, lease.ownershipEpoch],
      );
      if (owner.rowCount !== 1) throw new Error("Recovery shard lease is stale.");
      const cursor = await client.query<{last_scan_id:string;scan_ceiling_id:string}>(
        "SELECT last_scan_id::text, scan_ceiling_id::text FROM expired_match_recovery_shard_cursor " +
        "WHERE shard_id = $1 FOR UPDATE", [lease.shardId],
      );
      if (cursor.rowCount !== 1) throw new Error("Recovery shard cursor is missing; apply migrations.");
      let last = BigInt(cursor.rows[0]!.last_scan_id);
      let ceiling = BigInt(cursor.rows[0]!.scan_ceiling_id);
      const select = () => client.query<{match_id:string;server_instance_id:string|null;recovery_scan_id:string}>(
        "SELECT match_id, server_instance_id, recovery_scan_id::text FROM matchmaking_matches " +
        "WHERE recovery_shard_id = $1 AND recovery_scan_id > $2::bigint AND recovery_scan_id <= $3::bigint " +
        "AND ((status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR " +
        "(status = 'allocated' AND allocation_expires_at <= clock_timestamp())) " +
        "ORDER BY recovery_scan_id LIMIT $4",
        [lease.shardId, last.toString(), ceiling.toString(), limit],
      );
      let rows = await select();
      if (rows.rows.length === 0) {
        last = 0n;
        const max = await client.query<{max_id:string}>(
          "SELECT COALESCE(MAX(recovery_scan_id), 0)::text AS max_id FROM matchmaking_matches WHERE recovery_shard_id = $1",
          [lease.shardId],
        );
        ceiling = BigInt(max.rows[0]!.max_id);
        rows = await select();
      }
      const next = rows.rows.length ? BigInt(rows.rows[rows.rows.length - 1]!.recovery_scan_id) : 0n;
      await client.query(
        "UPDATE expired_match_recovery_shard_cursor SET last_scan_id = $2, scan_ceiling_id = $3, " +
        "updated_at = clock_timestamp() WHERE shard_id = $1",
        [lease.shardId, next.toString(), ceiling.toString()],
      );
      await client.query("COMMIT");
      open = false;
      return rows.rows.map(({match_id,server_instance_id}) => ({match_id,server_instance_id}));
    } catch (error) {
      if (open) {
        open = false;
        await rollbackPreservingError(client, error, releaseState);
      }
      throw error;
    } finally {
      client.release(releaseState.discardError);
    }
  }

  /**
   * Claims a bounded, monotonic scan window. The global transaction advisory
   * lock serializes cursor advancement across API/maintenance processes. The
   * cursor is committed before per-match work: a crashed batch is revisited
   * after the scan wraps, while persistent inconsistent rows cannot pin the
   * scan at the beginning on every invocation.
   */
  private async claimExpiredCandidates(limit: number): Promise<Array<{
    match_id: string;
    server_instance_id: string | null;
  }>> {
    const client = await this.pool.connect();
    const releaseState: TransactionReleaseState = {};
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["psz:expired-match-recovery-cursor"],
      );
      const cursor = await client.query<{ last_scan_id: string; scan_ceiling_id: string }>(
        "SELECT last_scan_id, scan_ceiling_id FROM expired_match_recovery_cursor WHERE singleton = TRUE FOR UPDATE",
      );
      if (cursor.rowCount !== 1) {
        throw new Error("Expired match recovery cursor is missing; apply database migrations before recovery.");
      }
      let lastScanId = BigInt(cursor.rows[0]!.last_scan_id);
      let scanCeilingId = BigInt(cursor.rows[0]!.scan_ceiling_id);
      let candidates = await this.selectExpiredCandidates(client, lastScanId, scanCeilingId, limit);
      if (candidates.length === 0) {
        // Finish this finite sweep even when newer expired rows keep arriving.
        // The next sweep takes a fresh high-water mark and revisits old IDs.
        lastScanId = 0n;
        const ceiling = await client.query<{ max_scan_id: string }>(
          "SELECT COALESCE(MAX(recovery_scan_id), 0)::text AS max_scan_id FROM matchmaking_matches",
        );
        scanCeilingId = BigInt(ceiling.rows[0]!.max_scan_id);
        candidates = await this.selectExpiredCandidates(client, lastScanId, scanCeilingId, limit);
      }
      const nextScanId = candidates.length > 0
        ? candidates[candidates.length - 1]!.recovery_scan_id
        : 0n;
      if (nextScanId !== BigInt(cursor.rows[0]!.last_scan_id) ||
          scanCeilingId !== BigInt(cursor.rows[0]!.scan_ceiling_id)) {
        await client.query(
          "UPDATE expired_match_recovery_cursor SET last_scan_id = $1, scan_ceiling_id = $2, " +
          "updated_at = clock_timestamp() WHERE singleton = TRUE",
          [nextScanId.toString(), scanCeilingId.toString()],
        );
      }
      await client.query("COMMIT");
      open = false;
      return candidates.map(({ match_id, server_instance_id }) => ({ match_id, server_instance_id }));
    } catch (error) {
      if (open) {
        open = false;
        await rollbackPreservingError(client, error, releaseState);
      }
      throw error;
    } finally {
      client.release(releaseState.discardError);
    }
  }

  private async selectExpiredCandidates(
    client: import("pg").PoolClient,
    afterScanId: bigint,
    throughScanId: bigint,
    limit: number,
  ): Promise<Array<{
    match_id: string;
    server_instance_id: string | null;
    recovery_scan_id: bigint;
  }>> {
    const result = await client.query<{
      match_id: string;
      server_instance_id: string | null;
      recovery_scan_id: string;
    }>(
      "SELECT match_id, server_instance_id, recovery_scan_id FROM matchmaking_matches " +
      "WHERE recovery_scan_id > $1 AND recovery_scan_id <= $2 AND (" +
      "(status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR " +
      "(status = 'allocated' AND allocation_expires_at <= clock_timestamp())) " +
      "ORDER BY recovery_scan_id LIMIT $3",
      [afterScanId.toString(), throughScanId.toString(), limit],
    );
    return result.rows.map(row => ({
      ...row,
      recovery_scan_id: BigInt(row.recovery_scan_id),
    }));
  }

  private async recoverOne(
    matchId: string,
    candidateServerId: string | null,
    lease?: import("./postgres-expired-match-recovery-shard-leases.js").ExpiredMatchRecoveryShardLease,
  ): Promise<"recovered" | "skipped" | "inconsistent"> {
    if (!UUID.test(matchId) || typeof candidateServerId !== "string" || !UUID.test(candidateServerId)) {
      return "inconsistent";
    }
    const client = await this.pool.connect();
    const releaseState: TransactionReleaseState = {};
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      if (lease) {
        const ownership = await client.query(
          "SELECT shard_id FROM expired_match_recovery_shard_ownership WHERE shard_id = $1 " +
          "AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
          "AND lease_expires_at > clock_timestamp() FOR SHARE",
          [lease.shardId, lease.ownerId, lease.ownershipEpoch],
        );
        if (ownership.rowCount !== 1) {
          open = false;
          await rollbackForResult(client, releaseState);
          return "skipped";
        }
      }
      // Match lifecycle writes use this advisory lock, then server row, then match row.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["match:" + matchId]);

      const server = await client.query<{ server_instance_id: string; process_generation: string }>(
        "SELECT server_instance_id, process_generation FROM server_instances " +
        "WHERE server_instance_id = $1::uuid FOR UPDATE",
        [candidateServerId],
      );
      if (server.rowCount !== 1) {
        open = false;
        await rollbackForResult(client, releaseState);
        return "inconsistent";
      }

      const match = await client.query<{
        status: string;
        server_instance_id: string | null;
        lease_expired: boolean | null;
        allocation_expired: boolean;
      }>(
        "SELECT status, server_instance_id, " +
        "(lease_expires_at <= clock_timestamp()) AS lease_expired, " +
        "(allocation_expires_at <= clock_timestamp()) AS allocation_expired " +
        "FROM matchmaking_matches WHERE match_id = $1::uuid FOR UPDATE",
        [matchId],
      );
      const row = match.rows[0];
      const expiryConfirmed = row?.status === "in_progress"
        ? row.lease_expired === true
        : row?.status === "allocated" && row.allocation_expired === true;
      if (!row || (row.status !== "in_progress" && row.status !== "allocated") ||
          row.server_instance_id !== candidateServerId || !expiryConfirmed) {
        await client.query("COMMIT");
        open = false;
        return "skipped";
      }

      const allocationSet = await client.query<{
        total: number;
        allocated: number;
        assigned: number;
        generations: number;
        current_generation: number;
        expired: number;
      }>(
        "SELECT COUNT(*)::int AS total, " +
        "COUNT(*) FILTER (WHERE status = 'allocated')::int AS allocated, " +
        "COUNT(*) FILTER (WHERE server_instance_id = $2)::int AS assigned, " +
        "COUNT(DISTINCT server_process_generation)::int AS generations, " +
        "COUNT(*) FILTER (WHERE server_process_generation = $3)::int AS current_generation, " +
        "COUNT(*) FILTER (WHERE expires_at <= clock_timestamp())::int AS expired " +
        "FROM match_allocations WHERE match_id = $1::text",
        [matchId, candidateServerId, server.rows[0]!.process_generation],
      );
      if (allocationSet.rows[0]?.total !== 10 ||
          allocationSet.rows[0]?.allocated !== 10 ||
          allocationSet.rows[0]?.assigned !== 10 ||
          allocationSet.rows[0]?.generations !== 1 ||
          allocationSet.rows[0]?.current_generation !== 10 ||
          allocationSet.rows[0]?.expired !== 10) {
        open = false;
        await rollbackForResult(client, releaseState);
        return "inconsistent";
      }

      const otherActiveMatches = await client.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM matchmaking_matches " +
        "WHERE server_instance_id = $1::uuid AND match_id <> $2::uuid " +
        "AND status IN ('allocated', 'in_progress')",
        [candidateServerId, matchId],
      );
      if (otherActiveMatches.rows[0]?.count !== 0) {
        open = false;
        await rollbackForResult(client, releaseState);
        return "inconsistent";
      }

      const roster = await client.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM matchmaking_match_players AS player " +
        "JOIN match_allocations AS allocation ON allocation.match_id = player.match_id::text " +
        "AND allocation.account_id = player.account_id " +
        "AND allocation.allocation_request_id = player.allocation_request_id " +
        "AND allocation.server_instance_id = $2 AND allocation.status = 'allocated' " +
        "WHERE player.match_id = $1::uuid",
        [matchId, candidateServerId],
      );
      const matchedTickets = await client.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM matchmaking_match_players AS player " +
        "JOIN matchmaking_tickets AS ticket ON ticket.ticket_id = player.ticket_id " +
        "AND ticket.account_id = player.account_id AND ticket.match_id = player.match_id::text " +
        "AND ticket.status = 'matched' WHERE player.match_id = $1::uuid",
        [matchId],
      );
      if (roster.rows[0]?.count !== 10 || matchedTickets.rows[0]?.count !== 10) {
        open = false;
        await rollbackForResult(client, releaseState);
        return "inconsistent";
      }

      const released = await client.query(
        "UPDATE match_allocations SET status = 'expired' " +
        "WHERE match_id = $1::text AND server_instance_id = $2 AND status = 'allocated'",
        [matchId, candidateServerId],
      );
      if (released.rowCount !== 10) throw new Error("Expired match allocations could not be reconciled atomically.");

      await client.query(
        "UPDATE admission_reservations SET status = CASE " +
        "WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'cancelled' END, " +
        "protected_grant_token = NULL " +
        "WHERE match_id = $1 AND server_instance_id = $2 AND status = 'reserved'",
        [matchId, candidateServerId],
      );

      const tickets = await client.query(
        "UPDATE matchmaking_tickets SET status = 'expired', match_id = NULL, updated_at = clock_timestamp() " +
        "WHERE match_id = $1::text AND status = 'matched'",
        [matchId],
      );
      if (tickets.rowCount !== 10) {
        throw new Error("Expired match queue tickets could not be reconciled atomically.");
      }

      await client.query(
        "UPDATE server_instances SET status = 'offline', updated_at = clock_timestamp() " +
        "WHERE server_instance_id = $1::uuid AND status <> 'terminated'",
        [candidateServerId],
      );

      const failed = await client.query(
        "UPDATE matchmaking_matches SET status = 'failed', server_instance_id = NULL, allocated_at = NULL, " +
        "started_at = NULL, lease_expires_at = NULL, last_error_code = $2, " +
        "updated_at = clock_timestamp() " +
        "WHERE match_id = $1::uuid AND status IN ('allocated', 'in_progress')",
        [matchId, row.status === "allocated" ? "allocation_window_expired" : "match_lease_expired"],
      );
      if (failed.rowCount !== 1) throw new Error("Expired match state could not be reconciled atomically.");

      await client.query("COMMIT");
      open = false;
      return "recovered";
    } catch (error) {
      if (open) {
        open = false;
        await rollbackPreservingError(client, error, releaseState);
      }
      throw error;
    } finally {
      client.release(releaseState.discardError);
    }
  }
}

function validateLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new TypeError("Expired match recovery limit must be from 1 to 1000.");
  }
}
