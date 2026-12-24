import type { Pool, PoolClient } from "pg";

export const EXPIRED_MATCH_RECOVERY_SHARD_COUNT = 16;

interface TransactionReleaseState {
  discardError?: Error;
}

async function rollbackPreservingError(
  client: PoolClient,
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
  client: PoolClient,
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

export interface ExpiredMatchRecoveryShardLease {
  shardId: number;
  ownerId: string;
  ownershipEpoch: string;
  leaseExpiresAt: Date;
}

/**
 * PostgreSQL-backed shard ownership. Epochs are monotonically increased on
 * every acquisition, so a process incarnation can never reuse an old lease.
 */
export class PostgresExpiredMatchRecoveryShardLeases {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async claimNext(ownerId: string, leaseSeconds: number): Promise<ExpiredMatchRecoveryShardLease | null> {
    validateOwner(ownerId);
    validateLeaseSeconds(leaseSeconds);
    const result = await this.pool.query<LeaseRow>(
      "WITH candidate AS (" +
      "SELECT shard_id FROM expired_match_recovery_shard_ownership " +
      "WHERE owner_id IS NULL OR lease_expires_at <= clock_timestamp() " +
      "ORDER BY shard_id FOR UPDATE SKIP LOCKED LIMIT 1" +
      ") UPDATE expired_match_recovery_shard_ownership AS lease SET owner_id = $1::uuid, " +
      "ownership_epoch = lease.ownership_epoch + 1, " +
      "lease_expires_at = clock_timestamp() + ($2::int * INTERVAL '1 second'), " +
      "updated_at = clock_timestamp() FROM candidate " +
      "WHERE lease.shard_id = candidate.shard_id " +
      "RETURNING lease.shard_id, lease.owner_id, lease.ownership_epoch::text AS ownership_epoch, lease.lease_expires_at",
      [ownerId, leaseSeconds],
    );
    return result.rows[0] ? toLease(result.rows[0]) : null;
  }

  async renew(lease: ExpiredMatchRecoveryShardLease, leaseSeconds: number): Promise<boolean> {
    validateLease(lease);
    validateLeaseSeconds(leaseSeconds);
    const result = await this.pool.query(
      "UPDATE expired_match_recovery_shard_ownership SET " +
      "lease_expires_at = clock_timestamp() + ($4::int * INTERVAL '1 second'), " +
      "updated_at = clock_timestamp() " +
      "WHERE shard_id = $1 AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
      "AND lease_expires_at > clock_timestamp()",
      [lease.shardId, lease.ownerId, lease.ownershipEpoch, leaseSeconds],
    );
    return result.rowCount === 1;
  }

  async release(lease: ExpiredMatchRecoveryShardLease): Promise<boolean> {
    validateLease(lease);
    const result = await this.pool.query(
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = NULL, " +
      "lease_expires_at = clock_timestamp(), updated_at = clock_timestamp() " +
      "WHERE shard_id = $1 AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
      "AND lease_expires_at > clock_timestamp()",
      [lease.shardId, lease.ownerId, lease.ownershipEpoch],
    );
    return result.rowCount === 1;
  }

  /**
   * Holds FOR SHARE on the ownership row for the entire callback. A takeover
   * UPDATE therefore cannot advance the epoch until the callback commits.
   * Callers must perform the protected recovery SQL using the supplied client.
   */
  async withOwnedShard<T>(
    lease: ExpiredMatchRecoveryShardLease,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T | null> {
    validateLease(lease);
    if (typeof operation !== "function") throw new TypeError("A fenced operation is required.");
    const client = await this.pool.connect();
    const releaseState: TransactionReleaseState = {};
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      const current = await client.query(
        "SELECT shard_id FROM expired_match_recovery_shard_ownership " +
        "WHERE shard_id = $1 AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
        "AND lease_expires_at > clock_timestamp() FOR SHARE",
        [lease.shardId, lease.ownerId, lease.ownershipEpoch],
      );
      if (current.rowCount !== 1) {
        open = false;
        await rollbackForResult(client, releaseState);
        return null;
      }
      const result = await operation(client);
      await client.query("COMMIT");
      open = false;
      return result;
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

interface LeaseRow {
  shard_id: number;
  owner_id: string;
  ownership_epoch: string;
  lease_expires_at: Date;
}

function toLease(row: LeaseRow): ExpiredMatchRecoveryShardLease {
  return {
    shardId: row.shard_id,
    ownerId: row.owner_id,
    ownershipEpoch: row.ownership_epoch,
    leaseExpiresAt: row.lease_expires_at,
  };
}

function validateOwner(ownerId: string): void {
  if (typeof ownerId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ownerId)) {
    throw new TypeError("Recovery shard owner ID must be a UUID.");
  }
}

function validateLease(lease: ExpiredMatchRecoveryShardLease): void {
  if (!lease || !Number.isInteger(lease.shardId) ||
      lease.shardId < 0 || lease.shardId >= EXPIRED_MATCH_RECOVERY_SHARD_COUNT) {
    throw new TypeError("Recovery shard lease has an invalid shard ID.");
  }
  validateOwner(lease.ownerId);
  if (!/^(0|[1-9][0-9]*)$/.test(lease.ownershipEpoch)) {
    throw new TypeError("Recovery shard lease has an invalid ownership epoch.");
  }
}

function validateLeaseSeconds(seconds: number): void {
  if (!Number.isSafeInteger(seconds) || seconds < 10 || seconds > 900) {
    throw new TypeError("Recovery shard lease duration must be from 10 to 900 seconds.");
  }
}
