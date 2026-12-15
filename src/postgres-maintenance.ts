import type { Pool } from "pg";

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
    key: "account_identity_link_challenges",
    table: "account_identity_link_challenges",
    description: "Expired account-link challenges after a 24-hour investigation/retry grace period",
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
