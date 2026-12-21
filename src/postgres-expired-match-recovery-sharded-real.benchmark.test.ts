import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;
const SHARD_COUNT = 16;
const MATCHES_PER_SCENARIO = 48;
const WORKER_COUNTS = [1, 2, 4, 8, 16] as const;
const migrations = [
  "001_admission_store.sql",
  "002_reservation_allocation_request.sql",
  "004_match_allocations.sql",
  "013_session_rate_limits.sql",
  "014_dedicated_server_registry.sql",
  "015_idempotent_reservation_issuance.sql",
  "022_server_process_credentials.sql",
  "023_bind_admission_to_server_process_generation.sql",
  "025_server_registration_outbox.sql",
  "026_provider_provisioning_operations.sql",
  "027_server_process_bootstrap.sql",
  "028_matchmaking_tickets.sql",
  "029_matchmaking_match_formation.sql",
  "061_rename_matchmaking_playlist_to_containment.sql",
  "030_trusted_match_lifecycle_start_and_lease.sql",
  "031_trusted_match_completion_and_allocation_release.sql",
  "032_expired_match_recovery_scan_cursor.sql",
  "065_server_process_credential_rotations.sql",
  "066_expired_match_inspection_indexes.sql",
] as const;

type RecoveryOutcome = "recovered" | "skipped" | "inconsistent";
interface Candidate {
  match_id: string;
  server_instance_id: string | null;
  recovery_scan_id: string;
}
interface RecoveryInternals {
  recoverOne(matchId: string, serverId: string | null): Promise<RecoveryOutcome>;
}

const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

async function seedMatch(pool: Pool, label: string): Promise<string> {
  const serverId = randomUUID();
  const matchId = randomUUID();
  await pool.query(
    "INSERT INTO server_instances " +
    "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
    "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
    "VALUES ($1::uuid, $2, 'europe', 'shard-benchmark-build', $3, 10, 10, 'in_match', 1, " +
    "clock_timestamp() - interval '1 hour', $4, 1, $5)",
    [serverId, "provider-" + label, 7900 + Math.floor(Math.random() * 1000),
      hash("heartbeat-" + label), hash("credential-" + label)],
  );
  await pool.query(
    "INSERT INTO matchmaking_matches " +
    "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
    "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
    "VALUES ($1::uuid, 'containment', 'europe', 'shard-benchmark-build', 'in_progress', " +
    "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
    "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
    [matchId, serverId],
  );
  for (let slot = 0; slot < 10; slot += 1) {
    const accountId = label + "-account-" + slot;
    const ticketId = randomUUID();
    const allocationId = label + "-allocation-" + slot;
    await pool.query(
      "INSERT INTO matchmaking_tickets " +
      "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
      "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'shard-benchmark-build', 'matched', $4, " +
      "clock_timestamp() + interval '20 minutes')",
      [ticketId, accountId, label + "-request-" + slot, matchId],
    );
    await pool.query(
      "INSERT INTO matchmaking_match_players " +
      "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
      "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
      [matchId, ticketId, accountId, allocationId, slot < 5 ? 0 : 1, slot < 5 ? slot : slot - 5],
    );
    await pool.query(
      "INSERT INTO match_allocations " +
      "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
      "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
      [allocationId, accountId, matchId, serverId],
    );
  }
  return matchId;
}

async function claimShard(pool: Pool, shardId: number, limit: number): Promise<Candidate[]> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      ["psz:expired-match-recovery:shard:" + shardId],
    );
    const cursor = await client.query<{ last_scan_id: string; scan_ceiling_id: string }>(
      "SELECT last_scan_id, scan_ceiling_id FROM benchmark_shard_cursors WHERE shard_id = $1 FOR UPDATE",
      [shardId],
    );
    if (cursor.rowCount !== 1) throw new Error("Missing benchmark shard cursor " + shardId);
    let last = BigInt(cursor.rows[0]!.last_scan_id);
    let ceiling = BigInt(cursor.rows[0]!.scan_ceiling_id);
    const select = async () => client.query<Candidate>(
      "SELECT match_id, server_instance_id, recovery_scan_id::text FROM matchmaking_matches " +
      "WHERE benchmark_recovery_shard_id = $1 AND recovery_scan_id > $2 AND recovery_scan_id <= $3 " +
      "AND ((status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR " +
      "(status = 'allocated' AND allocation_expires_at <= clock_timestamp())) " +
      "ORDER BY recovery_scan_id LIMIT $4",
      [shardId, last.toString(), ceiling.toString(), limit],
    );
    let candidates = await select();
    if (candidates.rowCount === 0) {
      last = 0n;
      const max = await client.query<{ max_id: string }>(
        "SELECT COALESCE(MAX(recovery_scan_id), 0)::text AS max_id FROM matchmaking_matches " +
        "WHERE benchmark_recovery_shard_id = $1",
        [shardId],
      );
      ceiling = BigInt(max.rows[0]!.max_id);
      candidates = await select();
    }
    const next = candidates.rows.length
      ? BigInt(candidates.rows[candidates.rows.length - 1]!.recovery_scan_id)
      : 0n;
    await client.query(
      "UPDATE benchmark_shard_cursors SET last_scan_id = $1, scan_ceiling_id = $2 WHERE shard_id = $3",
      [next.toString(), ceiling.toString(), shardId],
    );
    await client.query("COMMIT");
    return candidates.rows;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function resetCursors(pool: Pool): Promise<void> {
  await pool.query(
    "UPDATE expired_match_recovery_cursor SET last_scan_id = 0, scan_ceiling_id = 0 WHERE singleton = TRUE",
  );
  await pool.query(
    "UPDATE benchmark_shard_cursors AS cursor SET last_scan_id = 0, " +
    "scan_ceiling_id = COALESCE((SELECT MAX(match.recovery_scan_id) FROM matchmaking_matches AS match " +
    "WHERE match.benchmark_recovery_shard_id = cursor.shard_id), 0)",
  );
}

async function assertRecovered(pool: Pool, matchIds: string[]): Promise<void> {
  const matches = await pool.query<{ status: string; count: number }>(
    "SELECT status, COUNT(*)::int AS count FROM matchmaking_matches " +
    "WHERE match_id = ANY($1::uuid[]) GROUP BY status ORDER BY status",
    [matchIds],
  );
  assert.deepEqual(matches.rows, [{ status: "failed", count: matchIds.length }]);
  const allocations = await pool.query<{ status: string; count: number }>(
    "SELECT status, COUNT(*)::int AS count FROM match_allocations " +
    "WHERE match_id = ANY($1::uuid[]::text[]) GROUP BY status ORDER BY status",
    [matchIds],
  );
  assert.deepEqual(allocations.rows, [{ status: "expired", count: matchIds.length * 10 }]);
  const tickets = await pool.query<{ status: string; count: number }>(
    "SELECT status, COUNT(*)::int AS count FROM matchmaking_tickets " +
    "WHERE ticket_id IN (SELECT ticket_id FROM matchmaking_match_players WHERE match_id = ANY($1::uuid[])) " +
    "GROUP BY status ORDER BY status",
    [matchIds],
  );
  assert.deepEqual(tickets.rows, [{ status: "expired", count: matchIds.length * 10 }]);
  const results = await pool.query(
    "SELECT 1 FROM matchmaking_match_results WHERE match_id = ANY($1::uuid[])",
    [matchIds],
  );
  assert.equal(results.rowCount, 0);
}

test("benchmark sharded cursor claims with real expired-match reconciliation", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_sharded_real_recovery_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 24,
    options: "-c search_path=" + schema,
  });
  try {
    for (const name of migrations) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }
    // Prototype-only schema changes: model the persisted shard key and index
    // required for efficient shard-local scans. No production migration is added.
    await pool.query(
      "ALTER TABLE matchmaking_matches ADD COLUMN benchmark_recovery_shard_id INTEGER",
    );
    await pool.query(
      "CREATE INDEX benchmark_match_recovery_shard_scan_idx " +
      "ON matchmaking_matches (benchmark_recovery_shard_id, recovery_scan_id) " +
      "WHERE status IN ('allocated', 'in_progress')",
    );
    await pool.query(
      "CREATE TABLE benchmark_shard_cursors (" +
      "shard_id INTEGER PRIMARY KEY CHECK (shard_id >= 0 AND shard_id < 16), " +
      "last_scan_id BIGINT NOT NULL DEFAULT 0 CHECK (last_scan_id >= 0), " +
      "scan_ceiling_id BIGINT NOT NULL DEFAULT 0 CHECK (scan_ceiling_id >= 0))",
    );
    for (let shard = 0; shard < SHARD_COUNT; shard += 1) {
      await pool.query("INSERT INTO benchmark_shard_cursors (shard_id) VALUES ($1)", [shard]);
    }
    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    const internals = recovery as unknown as RecoveryInternals;
    const results: Array<{
      workers: number;
      globalElapsedMs: number;
      shardedElapsedMs: number;
      globalMatchesPerSecond: number;
      shardedMatchesPerSecond: number;
      globalRecovered: number;
      shardedRecovered: number;
    }> = [];

    for (let scenario = 0; scenario < WORKER_COUNTS.length; scenario += 1) {
      const workers = WORKER_COUNTS[scenario];
      const globalIds: string[] = [];
      for (let index = 0; index < MATCHES_PER_SCENARIO; index += 1) {
        globalIds.push(await seedMatch(pool, "global-" + scenario + "-" + index));
      }
      await pool.query(
        "UPDATE matchmaking_matches SET benchmark_recovery_shard_id = MOD(recovery_scan_id, $1)::int " +
        "WHERE match_id = ANY($2::uuid[])",
        [SHARD_COUNT, globalIds],
      );
      await resetCursors(pool);
      const globalStarted = performance.now();
      const globalResults = await Promise.all(
        Array.from({ length: workers }, () => recovery.recoverExpired(MATCHES_PER_SCENARIO / workers)),
      );
      const globalElapsedMs = performance.now() - globalStarted;
      const globalTotals = globalResults.reduce(
        (total, item) => ({
          examined: total.examined + item.examined,
          recovered: total.recovered + item.recovered,
          skipped: total.skipped + item.skipped,
          inconsistent: total.inconsistent + item.inconsistent,
        }),
        { examined: 0, recovered: 0, skipped: 0, inconsistent: 0 },
      );
      assert.deepEqual(globalTotals, {
        examined: MATCHES_PER_SCENARIO,
        recovered: MATCHES_PER_SCENARIO,
        skipped: 0,
        inconsistent: 0,
      }, "global baseline must reconcile every match exactly once");
      await assertRecovered(pool, globalIds);

      const shardedIds: string[] = [];
      for (let index = 0; index < MATCHES_PER_SCENARIO; index += 1) {
        shardedIds.push(await seedMatch(pool, "sharded-" + scenario + "-" + index));
      }
      await pool.query(
        "UPDATE matchmaking_matches SET benchmark_recovery_shard_id = MOD(recovery_scan_id, $1)::int " +
        "WHERE match_id = ANY($2::uuid[])",
        [SHARD_COUNT, shardedIds],
      );
      await resetCursors(pool);
      const shardedStarted = performance.now();
      const shardedWorkerResults = await Promise.all(
        Array.from({ length: workers }, async (_, workerId) => {
          const outcomes: RecoveryOutcome[] = [];
          for (let shard = 0; shard < SHARD_COUNT; shard += 1) {
            if (shard % workers !== workerId) continue;
            const candidates = await claimShard(pool, shard, MATCHES_PER_SCENARIO);
            for (const candidate of candidates) {
              outcomes.push(await internals.recoverOne(candidate.match_id, candidate.server_instance_id));
            }
          }
          return outcomes;
        }),
      );
      const shardedElapsedMs = performance.now() - shardedStarted;
      const shardedOutcomes = shardedWorkerResults.flat();
      const shardedTotals = {
        examined: shardedOutcomes.length,
        recovered: shardedOutcomes.filter(outcome => outcome === "recovered").length,
        skipped: shardedOutcomes.filter(outcome => outcome === "skipped").length,
        inconsistent: shardedOutcomes.filter(outcome => outcome === "inconsistent").length,
      };
      assert.deepEqual(shardedTotals, {
        examined: MATCHES_PER_SCENARIO,
        recovered: MATCHES_PER_SCENARIO,
        skipped: 0,
        inconsistent: 0,
      }, "sharded prototype must reconcile every match exactly once through real recoverOne");
      await assertRecovered(pool, shardedIds);
      results.push({
        workers,
        globalElapsedMs: Number(globalElapsedMs.toFixed(2)),
        shardedElapsedMs: Number(shardedElapsedMs.toFixed(2)),
        globalMatchesPerSecond: Number((MATCHES_PER_SCENARIO / (globalElapsedMs / 1000)).toFixed(2)),
        shardedMatchesPerSecond: Number((MATCHES_PER_SCENARIO / (shardedElapsedMs / 1000)).toFixed(2)),
        globalRecovered: globalTotals.recovered,
        shardedRecovered: shardedTotals.recovered,
      });
    }

    // Crash-window retry against the prototype shard cursor and the real recovery method.
    const crashMatchId = await seedMatch(pool, "shard-crash-retry");
    await pool.query(
      "UPDATE matchmaking_matches SET benchmark_recovery_shard_id = 0 WHERE match_id = $1::uuid",
      [crashMatchId],
    );
    await resetCursors(pool);
    const firstClaim = await claimShard(pool, 0, 1);
    assert.equal(firstClaim.length, 1);
    assert.equal(firstClaim[0]!.match_id, crashMatchId);
    const unchanged = await pool.query<{ status: string; allocated: number }>(
      "SELECT match.status, (SELECT COUNT(*)::int FROM match_allocations " +
      "WHERE match_id = match.match_id::text AND status = 'allocated') AS allocated " +
      "FROM matchmaking_matches AS match WHERE match.match_id = $1::uuid",
      [crashMatchId],
    );
    assert.deepEqual(unchanged.rows[0], { status: "in_progress", allocated: 10 },
      "simulated worker loss after claim must not partially mutate the match");
    const retryClaim = await claimShard(pool, 0, 1);
    assert.equal(retryClaim.length, 1, "the next shard scan must wrap and reclaim the unprocessed match");
    assert.equal(retryClaim[0]!.match_id, crashMatchId);
    assert.equal(await internals.recoverOne(retryClaim[0]!.match_id, retryClaim[0]!.server_instance_id), "recovered");
    await assertRecovered(pool, [crashMatchId]);

    // Two claimers may observe the same still-eligible candidate after wrap.
    // The real per-match advisory lock must permit exactly one terminal transition.
    const concurrentMatchId = await seedMatch(pool, "shard-concurrent-claim");
    await pool.query(
      "UPDATE matchmaking_matches SET benchmark_recovery_shard_id = 1 WHERE match_id = $1::uuid",
      [concurrentMatchId],
    );
    await resetCursors(pool);
    const [claimA, claimB] = await Promise.all([
      claimShard(pool, 1, 1),
      claimShard(pool, 1, 1),
    ]);
    assert.equal(claimA.length, 1);
    assert.equal(claimB.length, 1);
    assert.equal(claimA[0]!.match_id, concurrentMatchId);
    assert.equal(claimB[0]!.match_id, concurrentMatchId);
    const outcomes = await Promise.all([
      internals.recoverOne(claimA[0]!.match_id, claimA[0]!.server_instance_id),
      internals.recoverOne(claimB[0]!.match_id, claimB[0]!.server_instance_id),
    ]);
    assert.deepEqual(outcomes.slice().sort(), ["recovered", "skipped"]);
    await assertRecovered(pool, [concurrentMatchId]);

    process.stdout.write(
      "SHARDED_REAL_MATCH_RECOVERY " + JSON.stringify({
        database: "isolated disposable PostgreSQL schema",
        matchesPerScenario: MATCHES_PER_SCENARIO,
        playersPerMatch: 10,
        shardCount: SHARD_COUNT,
        scenarios: results,
        correctness: {
          globalAndSharded: "48 real expired matches reconciled once per worker-count scenario using the production recoverOne transaction",
          crashAfterClaim: "an unprocessed candidate is rediscovered after the shard cursor wraps",
          concurrentDuplicateClaim: "two claimers may receive the same eligible candidate, but per-match advisory locking yields one recovered and one skipped outcome",
          rosterIntegrity: "all ten allocations and tickets expire atomically; no fabricated match result is written",
        },
        note: "Sharded cursor is a test-only prototype using an added persisted shard key and composite partial index in a disposable schema. Workers receive disjoint shards per run. It does not establish production shard-key backfill, dynamic worker rebalancing, shard-count migration, or production throughput.",
      }) + "\n",
    );
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
