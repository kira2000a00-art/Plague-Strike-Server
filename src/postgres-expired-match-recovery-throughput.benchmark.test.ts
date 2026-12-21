import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;
const CURSOR_LOCK_KEY = "psz:expired-match-recovery-cursor";
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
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

interface Timing {
  count: number;
  totalMs: number;
  maxMs: number;
}

interface RecoveryInstrumentation {
  poolAcquireWait: Timing;
  cursorAdvisoryLockWait: Timing;
  matchAdvisoryLockWait: Timing;
  candidateClaim: Timing;
  perMatchRecovery: Timing;
}

function timing(): Timing {
  return { count: 0, totalMs: 0, maxMs: 0 };
}

function createInstrumentation(): RecoveryInstrumentation {
  return {
    poolAcquireWait: timing(),
    cursorAdvisoryLockWait: timing(),
    matchAdvisoryLockWait: timing(),
    candidateClaim: timing(),
    perMatchRecovery: timing(),
  };
}

function observe(target: Timing, durationMs: number): void {
  target.count += 1;
  target.totalMs += durationMs;
  target.maxMs = Math.max(target.maxMs, durationMs);
}

function summarize(target: Timing): { count: number; totalMs: number; averageMs: number; maxMs: number } {
  return {
    count: target.count,
    totalMs: Number(target.totalMs.toFixed(2)),
    averageMs: Number((target.count ? target.totalMs / target.count : 0).toFixed(2)),
    maxMs: Number(target.maxMs.toFixed(2)),
  };
}

/**
 * Test-only Pool proxy. It measures connection acquisition and transaction phases
 * without changing the production recovery store or adding queries to its hot path.
 */
function instrumentPool(pool: Pool): { pool: Pool; setActive: (metrics: RecoveryInstrumentation | undefined) => void } {
  let active: RecoveryInstrumentation | undefined;

  function instrumentClient(client: PoolClient): PoolClient {
    let transactionStartedAt: number | undefined;
    let transactionKind: "cursor_claim" | "match_recovery" | undefined;

    return new Proxy(client, {
      get(target, property, receiver) {
        if (property !== "query") return Reflect.get(target, property, receiver);

        const original = Reflect.get(target, property, target) as (...args: unknown[]) => Promise<unknown>;
        return async (...args: unknown[]) => {
          const metrics = active;
          const startedAt = performance.now();
          const first = args[0];
          const sql = typeof first === "string"
            ? first
            : typeof first === "object" && first !== null && "text" in first
              ? String((first as { text: unknown }).text)
              : "";
          const values = Array.isArray(args[1])
            ? args[1]
            : typeof first === "object" && first !== null && "values" in first && Array.isArray((first as { values: unknown }).values)
              ? (first as { values: unknown[] }).values
              : [];

          const result = await Reflect.apply(original, target, args);
          const elapsedMs = performance.now() - startedAt;
          const normalizedSql = sql.trim().toUpperCase();

          if (normalizedSql === "BEGIN") {
            transactionStartedAt = performance.now();
            transactionKind = undefined;
          } else if (sql.includes("pg_advisory_xact_lock")) {
            if (values[0] === CURSOR_LOCK_KEY) {
              transactionKind = "cursor_claim";
              if (metrics) observe(metrics.cursorAdvisoryLockWait, elapsedMs);
            } else if (typeof values[0] === "string" && values[0].startsWith("match:")) {
              transactionKind = "match_recovery";
              if (metrics) observe(metrics.matchAdvisoryLockWait, elapsedMs);
            }
          } else if (normalizedSql === "COMMIT" || normalizedSql === "ROLLBACK") {
            if (metrics && transactionStartedAt !== undefined && transactionKind === "cursor_claim") {
              observe(metrics.candidateClaim, performance.now() - transactionStartedAt);
            } else if (metrics && transactionStartedAt !== undefined && transactionKind === "match_recovery") {
              observe(metrics.perMatchRecovery, performance.now() - transactionStartedAt);
            }
            transactionStartedAt = undefined;
            transactionKind = undefined;
          }

          return result;
        };
      },
    });
  }

  const wrapped = new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect") {
        const original = Reflect.get(target, property, target) as (...args: unknown[]) => Promise<PoolClient>;
        return async (...args: unknown[]) => {
          const startedAt = performance.now();
          const client = await Reflect.apply(original, target, args) as PoolClient;
          if (active) observe(active.poolAcquireWait, performance.now() - startedAt);
          return instrumentClient(client);
        };
      }

      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Pool;

  return {
    pool: wrapped,
    setActive(metrics) {
      active = metrics;
    },
  };
}

test("benchmark expired-match recovery scaling and contention phases", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_recovery_instrumented_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const rawPool = new Pool({
    connectionString: databaseUrl,
    max: 18,
    options: "-c search_path=" + schema,
  });
  const instrumented = instrumentPool(rawPool);

  try {
    for (const name of migrations) {
      await rawPool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(instrumented.pool);
    const matchesPerScenario = 48;
    const workerCounts = [1, 2, 4, 8, 16] as const;
    const results: Array<{
      workers: number;
      batchSizePerWorker: number;
      elapsedMs: number;
      matchesPerSecond: number;
      speedup: number;
      timings: {
        poolAcquireWait: ReturnType<typeof summarize>;
        cursorAdvisoryLockWait: ReturnType<typeof summarize>;
        matchAdvisoryLockWait: ReturnType<typeof summarize>;
        candidateClaim: ReturnType<typeof summarize>;
        perMatchRecovery: ReturnType<typeof summarize>;
      };
    }> = [];

    async function seedExpiredMatch(index: number, scenario: number): Promise<string> {
      const label = "instrumented-" + scenario;
      const serverId = randomUUID();
      const matchId = randomUUID();
      const heartbeatToken = "pszsrv_" + String(index).padStart(2, "0") + "A".repeat(41);
      const processCredential = "pszproc_" + String(index).padStart(2, "0") + "B".repeat(41);

      await rawPool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
        "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
        "VALUES ($1::uuid, $2, 'europe', 'benchmark-build', $3, 10, 10, 'in_match', 1, " +
        "clock_timestamp() - interval '1 hour', $4, 1, $5)",
        [serverId, "provider-" + label + "-" + index, 7800 + (index % 1000), hash(heartbeatToken), hash(processCredential)],
      );

      await rawPool.query(
        "INSERT INTO matchmaking_matches " +
        "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
        "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
        "VALUES ($1::uuid, 'containment', 'europe', 'benchmark-build', 'in_progress', " +
        "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
        "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
        [matchId, serverId],
      );

      for (let slot = 0; slot < 10; slot += 1) {
        const accountId = label + "-account-" + index + "-" + slot;
        const ticketId = randomUUID();
        const allocationId = label + "-allocation-" + index + "-" + slot;

        await rawPool.query(
          "INSERT INTO matchmaking_tickets " +
          "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
          "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'benchmark-build', 'matched', $4, " +
          "clock_timestamp() + interval '20 minutes')",
          [ticketId, accountId, label + "-request-" + index + "-" + slot, matchId],
        );
        await rawPool.query(
          "INSERT INTO matchmaking_match_players " +
          "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
          "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
          [matchId, ticketId, accountId, allocationId, slot < 5 ? 0 : 1, slot < 5 ? slot : slot - 5],
        );
        await rawPool.query(
          "INSERT INTO match_allocations " +
          "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
          "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
          [allocationId, accountId, matchId, serverId],
        );
      }
      return matchId;
    }

    // Warm-up is deliberately excluded from instrumentation and measured scenarios.
    await recovery.inspectExpired(1);
    let baselineRate: number | undefined;

    for (let scenario = 0; scenario < workerCounts.length; scenario += 1) {
      const workers = workerCounts[scenario];
      const batchSizePerWorker = matchesPerScenario / workers;
      assert.equal(Number.isInteger(batchSizePerWorker), true);

      const matchIds: string[] = [];
      const firstIndex = scenario * matchesPerScenario;
      for (let index = firstIndex; index < firstIndex + matchesPerScenario; index += 1) {
        matchIds.push(await seedExpiredMatch(index, scenario));
      }

      const metrics = createInstrumentation();
      instrumented.setActive(metrics);
      const started = performance.now();
      let workerResults;
      try {
        workerResults = await Promise.all(
          Array.from({ length: workers }, () => recovery.recoverExpired(batchSizePerWorker)),
        );
      } finally {
        instrumented.setActive(undefined);
      }
      const elapsedMs = performance.now() - started;

      const totals = workerResults.reduce(
        (total, result) => ({
          examined: total.examined + result.examined,
          recovered: total.recovered + result.recovered,
          skipped: total.skipped + result.skipped,
          inconsistent: total.inconsistent + result.inconsistent,
        }),
        { examined: 0, recovered: 0, skipped: 0, inconsistent: 0 },
      );

      assert.deepEqual(totals, {
        examined: matchesPerScenario,
        recovered: matchesPerScenario,
        skipped: 0,
        inconsistent: 0,
      }, workers + " worker scenario must account for every candidate exactly once");

      const finalStates = await rawPool.query<{ status: string; count: number }>(
        "SELECT status, COUNT(*)::int AS count FROM matchmaking_matches " +
        "WHERE match_id = ANY($1::uuid[]) GROUP BY status ORDER BY status",
        [matchIds],
      );
      assert.deepEqual(finalStates.rows, [{ status: "failed", count: matchesPerScenario }]);

      const matchesPerSecond = matchesPerScenario / (elapsedMs / 1000);
      if (workers === 1) baselineRate = matchesPerSecond;
      results.push({
        workers,
        batchSizePerWorker,
        elapsedMs: Number(elapsedMs.toFixed(2)),
        matchesPerSecond: Number(matchesPerSecond.toFixed(2)),
        speedup: 0,
        timings: {
          poolAcquireWait: summarize(metrics.poolAcquireWait),
          cursorAdvisoryLockWait: summarize(metrics.cursorAdvisoryLockWait),
          matchAdvisoryLockWait: summarize(metrics.matchAdvisoryLockWait),
          candidateClaim: summarize(metrics.candidateClaim),
          perMatchRecovery: summarize(metrics.perMatchRecovery),
        },
      });
    }

    assert.ok(baselineRate && baselineRate > 0);
    for (const result of results) {
      result.speedup = Number((result.matchesPerSecond / baselineRate).toFixed(2));
    }

    process.stdout.write(
      "RECOVERY_WORKER_CONTENTION " + JSON.stringify({
        database: "disposable PostgreSQL integration schema",
        matchesPerScenario,
        playersPerMatch: 10,
        scenarios: results,
        metricDefinitions: {
          poolAcquireWait: "Time from Pool.connect() call until a client is acquired.",
          cursorAdvisoryLockWait: "Duration of the global recovery cursor advisory-lock query.",
          matchAdvisoryLockWait: "Duration of each per-match advisory-lock query.",
          candidateClaim: "Transaction duration from BEGIN through COMMIT/ROLLBACK for the cursor claim.",
          perMatchRecovery: "Transaction duration from BEGIN through COMMIT/ROLLBACK for one match recovery.",
        },
        note: "Test-only client-side timings. Pool wait is measured at acquisition; PostgreSQL lock waits are query elapsed time, not server-side wait-event telemetry. Synthetic CI measurements do not establish production capacity or 100k CCU.",
      }) + "\n",
    );
  } finally {
    instrumented.setActive(undefined);
    await rawPool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
