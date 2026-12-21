import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { PostgresExpiredMatchLeaseRecoveryStore, type ExpiredMatchLeaseRecoveryResult, type ShardedExpiredMatchLeaseRecoveryResult } from "./postgres-expired-match-lease-recovery-store.js";
import { PostgresExpiredMatchRecoveryShardLeases, type ExpiredMatchRecoveryShardLease } from "./postgres-expired-match-recovery-shard-leases.js";

export interface MaintenancePlanItem {
  key: string;
  description: string;
  retention: string;
  eligibleRows: string;
}
export interface MaintenanceResult {
  key: string;
  deletedRows: number;
  batches: number;
}

/**
 * Deliberately conservative cleanup allowlist.
 * Idempotency, replay-protection and audit records without an approved expiry
 * policy are intentionally retained.
 */
const TASKS = [
  {
    key: "service_request_nonces",
    table: "service_request_nonces",
    description: "Expired backend request nonces",
    retention: "expires_at older than 10 minutes",
    predicate: "expires_at < clock_timestamp() - INTERVAL '10 minutes'",
  },
  {
    key: "steam_auth_rate_limit_buckets",
    table: "steam_auth_rate_limit_buckets",
    description: "Old Steam authentication rate-limit windows",
    retention: "window start older than 24 hours",
    predicate: "window_started_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "session_rate_limit_buckets",
    table: "session_rate_limit_buckets",
    description: "Old session rate-limit windows",
    retention: "window start older than 24 hours",
    predicate: "window_started_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "account_link_rate_limit_buckets",
    table: "account_link_rate_limit_buckets",
    description: "Old account-link rate-limit windows",
    retention: "window start older than 24 hours",
    predicate: "window_started_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "community_agent_rate_limit_buckets",
    table: "community_agent_rate_limit_buckets",
    description: "Old Community Agent rate-limit windows",
    retention: "window start older than 24 hours",
    predicate: "window_started_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "community_agent_pairing_challenges",
    table: "community_agent_pairing_challenges",
    description: "Expired Community Agent pairing challenges after a 24-hour investigation/retry grace period",
    retention: "expires_at older than 24 hours",
    predicate: "expires_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "account_identity_link_challenges",
    table: "account_identity_link_challenges",
    description: "Expired account-link challenges after a 24-hour investigation/retry grace period",
    retention: "expires_at older than 24 hours",
    predicate: "expires_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "account_identity_unlink_challenges",
    table: "account_identity_unlink_challenges",
    description: "Expired account-unlink challenges after a 24-hour investigation/retry grace period",
    retention: "expires_at older than 24 hours",
    predicate: "expires_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "mobile_auth_challenges",
    table: "mobile_auth_challenges",
    description: "Expired Apple/Google first-login nonce challenges after a 24-hour investigation/retry grace period",
    retention: "expires_at older than 24 hours",
    predicate: "expires_at < clock_timestamp() - INTERVAL '24 hours'",
  },
  {
    key: "account_sessions",
    table: "account_sessions",
    description: "Expired or revoked sessions after a 30-day retention period",
    retention: "latest of idle expiry, absolute expiry and revocation older than 30 days",
    predicate: "GREATEST(expires_at, absolute_expires_at, COALESCE(revoked_at, expires_at)) < clock_timestamp() - INTERVAL '30 days'",
  },
] as const;


export interface DedicatedServerMaintenancePlan {
  staleAfterSeconds: number;
  provisioningTimeoutSeconds: number;
  eligibleServers: string;
}
export interface DedicatedServerMaintenanceResult {
  markedOffline: number;
}

function validateServerTimeouts(staleAfterSeconds: number, provisioningTimeoutSeconds: number): void {
  if (!Number.isSafeInteger(staleAfterSeconds) || staleAfterSeconds < 5 || staleAfterSeconds > 3600) {
    throw new TypeError("staleAfterSeconds must be from 5 to 3600.");
  }
  if (!Number.isSafeInteger(provisioningTimeoutSeconds) ||
      provisioningTimeoutSeconds < 30 || provisioningTimeoutSeconds > 3600) {
    throw new TypeError("provisioningTimeoutSeconds must be from 30 to 3600.");
  }
}

/** Preview live servers by heartbeat age and provisioning instances by startup age. */
export async function inspectDedicatedServerMaintenance(
  pool: Pool,
  staleAfterSeconds = 30,
  provisioningTimeoutSeconds = 300,
): Promise<DedicatedServerMaintenancePlan> {
  validateServerTimeouts(staleAfterSeconds, provisioningTimeoutSeconds);
  const result = await pool.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM server_instances " +
    "WHERE (status IN ('starting', 'ready', 'allocated', 'in_match', 'draining', 'unhealthy') " +
    "AND (last_heartbeat_at IS NULL OR last_heartbeat_at < clock_timestamp() - ($1 * INTERVAL '1 second'))) " +
    "OR (status = 'provisioning' AND created_at < clock_timestamp() - ($2 * INTERVAL '1 second'))",
    [staleAfterSeconds, provisioningTimeoutSeconds],
  );
  return { staleAfterSeconds, provisioningTimeoutSeconds, eligibleServers: result.rows[0]?.count ?? "0" };
}

/** Mark stale instances offline without deleting their provider or audit records. */
export async function runDedicatedServerMaintenance(
  pool: Pool,
  options: { staleAfterSeconds?: number; provisioningTimeoutSeconds?: number; limit?: number } = {},
): Promise<DedicatedServerMaintenanceResult> {
  const staleAfterSeconds = options.staleAfterSeconds ?? 30;
  const provisioningTimeoutSeconds = options.provisioningTimeoutSeconds ?? 300;
  validateServerTimeouts(staleAfterSeconds, provisioningTimeoutSeconds);
  const registry = new PostgresDedicatedServerRegistry(pool);
  const markedOffline = await registry.markStale({
    staleAfterSeconds,
    provisioningTimeoutSeconds,
    limit: options.limit ?? 1000,
  });
  return { markedOffline };
}

const DEFAULT_BATCH_SIZE = 1_000;
const MAX_BATCH_SIZE = 10_000;
const MAX_BATCHES_PER_TASK = 100;

export async function inspectMaintenance(pool: Pool): Promise<MaintenancePlanItem[]> {
  const results: MaintenancePlanItem[] = [];
  for (const task of TASKS) {
    const result = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${task.table} WHERE ${task.predicate}`,
    );
    results.push({
      key: task.key,
      description: task.description,
      retention: task.retention,
      eligibleRows: result.rows[0]?.count ?? "0",
    });
  }
  return results;
}

/**
 * Deletes eligible rows in small independent transactions.
 * SKIP LOCKED allows multiple maintenance workers without waiting on each other.
 * A hard batch ceiling bounds the amount of work per invocation.
 */
export async function runMaintenance(
  pool: Pool,
  options: { batchSize?: number; maxBatchesPerTask?: number } = {},
): Promise<MaintenanceResult[]> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const maxBatches = options.maxBatchesPerTask ?? MAX_BATCHES_PER_TASK;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new TypeError(`batchSize must be from 1 to ${MAX_BATCH_SIZE}.`);
  }
  if (!Number.isSafeInteger(maxBatches) || maxBatches < 1 || maxBatches > MAX_BATCHES_PER_TASK) {
    throw new TypeError(`maxBatchesPerTask must be from 1 to ${MAX_BATCHES_PER_TASK}.`);
  }

  const results: MaintenanceResult[] = [];
  for (const task of TASKS) {
    let deletedRows = 0;
    let batches = 0;
    while (batches < maxBatches) {
      const result = await pool.query(
        `WITH victims AS (
           SELECT ctid FROM ${task.table}
           WHERE ${task.predicate}
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         DELETE FROM ${task.table} AS target
         USING victims
         WHERE target.ctid = victims.ctid`,
        [batchSize],
      );
      const deleted = result.rowCount ?? 0;
      if (deleted === 0) break;
      deletedRows += deleted;
      batches += 1;
    }
    results.push({ key: task.key, deletedRows, batches });
  }
  return results;
}


/** Preview the bounded set of in-progress matches whose rolling server lease expired. */
export async function inspectExpiredMatchLeaseRecovery(
  pool: Pool,
  limit = 1000,
): Promise<number> {
  return new PostgresExpiredMatchLeaseRecoveryStore(pool).inspectExpired(limit);
}

/** Fail expired matches closed and atomically invalidate their allocations and pending grants. */
export async function runExpiredMatchLeaseRecovery(
  pool: Pool,
  limit = 100,
): Promise<ExpiredMatchLeaseRecoveryResult> {
  return new PostgresExpiredMatchLeaseRecoveryStore(pool).recoverExpired(limit);
}

/**
 * Recover expired matches only through fenced shard leases. All available shard
 * leases are claimed before work starts so a released low-numbered shard cannot
 * be reclaimed repeatedly by this same maintenance invocation.
 */
export async function runExpiredMatchLeaseShardRecovery(
  pool: Pool,
  options: { limit?: number; leaseSeconds?: number; maxShards?: number } = {},
): Promise<ShardedExpiredMatchLeaseRecoveryResult> {
  const limit = options.limit ?? 100;
  const leaseSeconds = options.leaseSeconds ?? 900;
  const maxShards = options.maxShards ?? 16;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new TypeError("Expired match recovery limit must be from 1 to 1000.");
  }
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 900) {
    throw new TypeError("Recovery shard lease duration must be from 10 to 900 seconds.");
  }
  if (!Number.isSafeInteger(maxShards) || maxShards < 1 || maxShards > 16) {
    throw new TypeError("maxShards must be from 1 to 16.");
  }

  const ownerId = randomUUID();
  const leases = new PostgresExpiredMatchRecoveryShardLeases(pool);
  const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
  const owned: ExpiredMatchRecoveryShardLease[] = [];
  try {
    for (let index = 0; index < maxShards; index += 1) {
      const lease = await leases.claimNext(ownerId, leaseSeconds);
      if (!lease) break;
      owned.push(lease);
    }

    const settled = await Promise.allSettled(
      owned.map(lease => recovery.recoverExpiredShard(lease, limit, leaseSeconds)),
    );
    const total: ShardedExpiredMatchLeaseRecoveryResult = {
      examined: 0, recovered: 0, skipped: 0, inconsistent: 0,
      shardsClaimed: owned.length,
    };
    for (const entry of settled) {
      if (entry.status === "rejected") throw entry.reason;
      total.examined += entry.value.examined;
      total.recovered += entry.value.recovered;
      total.skipped += entry.value.skipped;
      total.inconsistent += entry.value.inconsistent;
    }
    return total;
  } finally {
    await Promise.all(owned.map(lease => leases.release(lease).catch(() => false)));
  }
}
