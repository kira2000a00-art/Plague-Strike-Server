import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;
const SHARD_COUNT = 16;
const MATCH_COUNT = 48;

interface ClaimResult {
  ids: string[];
  lockWaitMs: number;
  transactionMs: number;
}

async function claimGlobal(pool: Pool, limit: number): Promise<ClaimResult> {
  const client = await pool.connect();
  const started = performance.now();
  let lockWaitMs = 0;
  try {
    await client.query("BEGIN");
    const lockStarted = performance.now();
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      ["psz:benchmark:global-recovery-cursor"],
    );
    lockWaitMs += performance.now() - lockStarted;

    const cursor = await client.query<{ last_scan_id: string; scan_ceiling_id: string }>(
      "SELECT last_scan_id, scan_ceiling_id FROM benchmark_global_cursor WHERE singleton = TRUE FOR UPDATE",
    );
    let last = BigInt(cursor.rows[0]!.last_scan_id);
    let ceiling = BigInt(cursor.rows[0]!.scan_ceiling_id);
    let candidates = await client.query<{ recovery_scan_id: string }>(
      "SELECT recovery_scan_id FROM benchmark_recovery_candidates " +
      "WHERE status = 'expired' AND recovery_scan_id > $1 AND recovery_scan_id <= $2 " +
      "ORDER BY recovery_scan_id LIMIT $3",
      [last.toString(), ceiling.toString(), limit],
    );

    if (candidates.rowCount === 0) {
      last = 0n;
      const max = await client.query<{ max_id: string }>(
        "SELECT COALESCE(MAX(recovery_scan_id), 0)::text AS max_id FROM benchmark_recovery_candidates",
      );
      ceiling = BigInt(max.rows[0]!.max_id);
      candidates = await client.query<{ recovery_scan_id: string }>(
        "SELECT recovery_scan_id FROM benchmark_recovery_candidates " +
        "WHERE status = 'expired' AND recovery_scan_id > 0 AND recovery_scan_id <= $1 " +
        "ORDER BY recovery_scan_id LIMIT $2",
        [ceiling.toString(), limit],
      );
    }

    const ids = candidates.rows.map(row => row.recovery_scan_id);
    const next = ids.length ? BigInt(ids[ids.length - 1]!) : 0n;
    await client.query(
      "UPDATE benchmark_global_cursor SET last_scan_id = $1, scan_ceiling_id = $2 WHERE singleton = TRUE",
      [next.toString(), ceiling.toString()],
    );
    await client.query("COMMIT");
    return { ids, lockWaitMs, transactionMs: performance.now() - started };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function claimShard(pool: Pool, shardId: number): Promise<ClaimResult> {
  const client: PoolClient = await pool.connect();
  const started = performance.now();
  let lockWaitMs = 0;
  try {
    await client.query("BEGIN");
    const lockStarted = performance.now();
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      ["psz:benchmark:recovery-cursor:shard:" + shardId],
    );
    lockWaitMs += performance.now() - lockStarted;

    const cursor = await client.query<{ last_scan_id: string; scan_ceiling_id: string }>(
      "SELECT last_scan_id, scan_ceiling_id FROM benchmark_shard_cursors WHERE shard_id = $1 FOR UPDATE",
      [shardId],
    );
    let last = BigInt(cursor.rows[0]!.last_scan_id);
    let ceiling = BigInt(cursor.rows[0]!.scan_ceiling_id);
    let candidates = await client.query<{ recovery_scan_id: string }>(
      "SELECT recovery_scan_id FROM benchmark_recovery_candidates " +
      "WHERE shard_id = $1 AND status = 'expired' AND recovery_scan_id > $2 AND recovery_scan_id <= $3 " +
      "ORDER BY recovery_scan_id LIMIT 1000",
      [shardId, last.toString(), ceiling.toString()],
    );

    if (candidates.rowCount === 0) {
      last = 0n;
      const max = await client.query<{ max_id: string }>(
        "SELECT COALESCE(MAX(recovery_scan_id), 0)::text AS max_id " +
        "FROM benchmark_recovery_candidates WHERE shard_id = $1",
        [shardId],
      );
      ceiling = BigInt(max.rows[0]!.max_id);
      candidates = await client.query<{ recovery_scan_id: string }>(
        "SELECT recovery_scan_id FROM benchmark_recovery_candidates " +
        "WHERE shard_id = $1 AND status = 'expired' AND recovery_scan_id > 0 AND recovery_scan_id <= $2 " +
        "ORDER BY recovery_scan_id LIMIT 1000",
        [shardId, ceiling.toString()],
      );
    }

    const ids = candidates.rows.map(row => row.recovery_scan_id);
    const next = ids.length ? BigInt(ids[ids.length - 1]!) : 0n;
    await client.query(
      "UPDATE benchmark_shard_cursors SET last_scan_id = $1, scan_ceiling_id = $2 WHERE shard_id = $3",
      [next.toString(), ceiling.toString(), shardId],
    );
    await client.query("COMMIT");
    return { ids, lockWaitMs, transactionMs: performance.now() - started };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function resetScenario(pool: Pool): Promise<void> {
  await pool.query("UPDATE benchmark_recovery_candidates SET status = 'expired'");
  await pool.query(
    "UPDATE benchmark_global_cursor SET last_scan_id = 0, " +
    "scan_ceiling_id = (SELECT COALESCE(MAX(recovery_scan_id), 0) FROM benchmark_recovery_candidates)",
  );
  await pool.query(
    "UPDATE benchmark_shard_cursors AS cursor SET last_scan_id = 0, " +
    "scan_ceiling_id = COALESCE((SELECT MAX(candidate.recovery_scan_id) " +
    "FROM benchmark_recovery_candidates AS candidate WHERE candidate.shard_id = cursor.shard_id), 0)",
  );
}

async function verifyWrap(pool: Pool, mode: "global" | "sharded"): Promise<void> {
  const inserted = await pool.query<{ recovery_scan_id: string }>(
    "INSERT INTO benchmark_recovery_candidates (shard_id, status) VALUES (0, 'expired') " +
    "RETURNING recovery_scan_id::text",
  );
  const id = inserted.rows[0]!.recovery_scan_id;
  const result = mode === "global"
    ? await claimGlobal(pool, 1)
    : await claimShard(pool, 0);
  assert.deepEqual(result.ids, [id], mode + " cursor must wrap and discover a newly inserted expired candidate");
  await pool.query(
    "UPDATE benchmark_recovery_candidates SET status = 'recovered' WHERE recovery_scan_id = $1",
    [id],
  );
  await pool.query("DELETE FROM benchmark_recovery_candidates WHERE recovery_scan_id = $1", [id]);
}

test("benchmark global versus sharded expired-match cursor claims", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_sharded_cursor_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 20,
    options: "-c search_path=" + schema,
  });

  try {
    await pool.query(
      "CREATE TABLE benchmark_recovery_candidates (" +
      "recovery_scan_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, " +
      "shard_id INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('expired', 'recovered')))"
    );
    await pool.query(
      "CREATE INDEX benchmark_recovery_candidates_shard_scan_idx " +
      "ON benchmark_recovery_candidates (shard_id, recovery_scan_id) WHERE status = 'expired'"
    );
    await pool.query(
      "CREATE TABLE benchmark_global_cursor (" +
      "singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton), " +
      "last_scan_id BIGINT NOT NULL DEFAULT 0, scan_ceiling_id BIGINT NOT NULL DEFAULT 0)"
    );
    await pool.query("INSERT INTO benchmark_global_cursor (singleton) VALUES (TRUE)");
    await pool.query(
      "CREATE TABLE benchmark_shard_cursors (" +
      "shard_id INTEGER PRIMARY KEY, last_scan_id BIGINT NOT NULL DEFAULT 0, " +
      "scan_ceiling_id BIGINT NOT NULL DEFAULT 0)"
    );
    for (let shard = 0; shard < SHARD_COUNT; shard += 1) {
      await pool.query("INSERT INTO benchmark_shard_cursors (shard_id) VALUES ($1)", [shard]);
    }
    for (let index = 0; index < MATCH_COUNT; index += 1) {
      await pool.query(
        "INSERT INTO benchmark_recovery_candidates (shard_id, status) VALUES ($1, 'expired')",
        [index % SHARD_COUNT],
      );
    }
    await resetScenario(pool);

    const workerCounts = [1, 2, 4, 8, 16] as const;
    const results: Array<{
      workers: number;
      global: { elapsedMs: number; lockWaitMs: number; claimTransactions: number };
      sharded: { elapsedMs: number; lockWaitMs: number; claimTransactions: number };
    }> = [];

    for (const workers of workerCounts) {
      await resetScenario(pool);
      const globalStarted = performance.now();
      const globalClaims = await Promise.all(
        Array.from({ length: workers }, () => claimGlobal(pool, MATCH_COUNT / workers)),
      );
      const globalIds = globalClaims.flatMap(result => result.ids);
      assert.equal(globalIds.length, MATCH_COUNT);
      assert.equal(new Set(globalIds).size, MATCH_COUNT, "global cursor must not return duplicate candidates");
      await pool.query(
        "UPDATE benchmark_recovery_candidates SET status = 'recovered' WHERE recovery_scan_id = ANY($1::bigint[])",
        [globalIds],
      );
      const globalElapsedMs = performance.now() - globalStarted;
      const globalState = await pool.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM benchmark_recovery_candidates WHERE status = 'recovered'",
      );
      assert.equal(globalState.rows[0]!.count, MATCH_COUNT);
      await verifyWrap(pool, "global");

      await resetScenario(pool);
      const shardedStarted = performance.now();
      const shardedClaims = await Promise.all(
        Array.from({ length: workers }, async (_, workerId) => {
          const claims: ClaimResult[] = [];
          for (let shard = 0; shard < SHARD_COUNT; shard += 1) {
            if (shard % workers === workerId) claims.push(await claimShard(pool, shard));
          }
          return claims;
        }),
      );
      const flatShardedClaims = shardedClaims.flat();
      const shardedIds = flatShardedClaims.flatMap(result => result.ids);
      assert.equal(shardedIds.length, MATCH_COUNT);
      assert.equal(new Set(shardedIds).size, MATCH_COUNT, "sharded cursors must not return duplicate candidates");
      await pool.query(
        "UPDATE benchmark_recovery_candidates SET status = 'recovered' WHERE recovery_scan_id = ANY($1::bigint[])",
        [shardedIds],
      );
      const shardedElapsedMs = performance.now() - shardedStarted;
      const shardedState = await pool.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM benchmark_recovery_candidates WHERE status = 'recovered'",
      );
      assert.equal(shardedState.rows[0]!.count, MATCH_COUNT);
      await verifyWrap(pool, "sharded");

      results.push({
        workers,
        global: {
          elapsedMs: Number(globalElapsedMs.toFixed(2)),
          lockWaitMs: Number(globalClaims.reduce((sum, result) => sum + result.lockWaitMs, 0).toFixed(2)),
          claimTransactions: globalClaims.length,
        },
        sharded: {
          elapsedMs: Number(shardedElapsedMs.toFixed(2)),
          lockWaitMs: Number(flatShardedClaims.reduce((sum, result) => sum + result.lockWaitMs, 0).toFixed(2)),
          claimTransactions: flatShardedClaims.length,
        },
      });
    }

    process.stdout.write(
      "RECOVERY_CURSOR_SHARDING " + JSON.stringify({
        database: "isolated disposable PostgreSQL schema",
        matches: MATCH_COUNT,
        fixedShardCount: SHARD_COUNT,
        scenarios: results,
        correctness: {
          exactCandidateAccounting: "48 unique candidates recovered once in every worker-count scenario",
          cursorWrap: "both global and sharded cursors discover a newly inserted expired candidate after reaching the prior ceiling",
        },
        note: "Claim-only synthetic benchmark. It measures cursor-claim contention, not full match recovery throughput. Shards are assigned disjointly to workers for each scenario; production worker ownership, rebalancing, crash recovery, and shard-count migration are not implemented or proven.",
      }) + "\n",
    );
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
