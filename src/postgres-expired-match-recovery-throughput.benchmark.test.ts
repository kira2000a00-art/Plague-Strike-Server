import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;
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

test("benchmark full expired-match recovery throughput: one worker versus four workers", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_recovery_throughput_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 16,
    options: "-c search_path=" + schema,
  });

  try {
    for (const name of migrations) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    const fixtureCount = 40;
    const sequentialIds: string[] = [];
    const concurrentIds: string[] = [];

    async function seedExpiredMatch(index: number, label: string): Promise<string> {
      const serverId = randomUUID();
      const matchId = randomUUID();
      const heartbeatToken = "pszsrv_" + String(index).padStart(2, "0") + "A".repeat(41);
      const processCredential = "pszproc_" + String(index).padStart(2, "0") + "B".repeat(41);

      await pool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
        "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
        "VALUES ($1::uuid, $2, 'europe', 'benchmark-build', $3, 10, 10, 'in_match', 1, " +
        "clock_timestamp() - interval '1 hour', $4, 1, $5)",
        [serverId, "provider-" + label + "-" + index, 7800 + index, hash(heartbeatToken), hash(processCredential)],
      );

      await pool.query(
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

        await pool.query(
          "INSERT INTO matchmaking_tickets " +
          "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
          "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'benchmark-build', 'matched', $4, " +
          "clock_timestamp() + interval '20 minutes')",
          [ticketId, accountId, label + "-request-" + index + "-" + slot, matchId],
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

    for (let index = 0; index < fixtureCount; index += 1) {
      sequentialIds.push(await seedExpiredMatch(index, "sequential"));
    }

    // Warm the PostgreSQL connection pool and code path before collecting timings.
    await recovery.inspectExpired(1);
    const sequentialStarted = performance.now();
    const sequential = await recovery.recoverExpired(fixtureCount);
    const sequentialMs = performance.now() - sequentialStarted;

    assert.deepEqual(sequential, {
      examined: fixtureCount,
      recovered: fixtureCount,
      skipped: 0,
      inconsistent: 0,
    });

    // Insert the second cohort only after the first sweep completes. This
    // forces the next invocation to wrap and capture a fresh scan ceiling,
    // matching the production cursor's high-water-mark behavior.
    for (let index = fixtureCount; index < fixtureCount * 2; index += 1) {
      concurrentIds.push(await seedExpiredMatch(index, "concurrent"));
    }

    const workerCount = 4;
    const batchSize = fixtureCount / workerCount;
    const concurrentStarted = performance.now();
    const concurrent = await Promise.all(
      Array.from({ length: workerCount }, () => recovery.recoverExpired(batchSize)),
    );
    const concurrentMs = performance.now() - concurrentStarted;
    const concurrentTotals = concurrent.reduce(
      (total, result) => ({
        examined: total.examined + result.examined,
        recovered: total.recovered + result.recovered,
        skipped: total.skipped + result.skipped,
        inconsistent: total.inconsistent + result.inconsistent,
      }),
      { examined: 0, recovered: 0, skipped: 0, inconsistent: 0 },
    );

    assert.deepEqual(concurrentTotals, {
      examined: fixtureCount,
      recovered: fixtureCount,
      skipped: 0,
      inconsistent: 0,
    });

    const finalStates = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM matchmaking_matches " +
      "WHERE match_id = ANY($1::uuid[]) GROUP BY status ORDER BY status",
      [sequentialIds.concat(concurrentIds)],
    );
    assert.deepEqual(finalStates.rows, [{ status: "failed", count: fixtureCount * 2 }]);

    const sequentialRate = fixtureCount / (sequentialMs / 1000);
    const concurrentRate = fixtureCount / (concurrentMs / 1000);
    process.stdout.write(
      "RECOVERY_WORKER_THROUGHPUT " + JSON.stringify({
        database: "disposable PostgreSQL integration schema",
        matchesPerScenario: fixtureCount,
        playersPerMatch: 10,
        sequential: {
          workers: 1,
          elapsedMs: Number(sequentialMs.toFixed(2)),
          matchesPerSecond: Number(sequentialRate.toFixed(2)),
        },
        concurrent: {
          workers: workerCount,
          batchSizePerWorker: batchSize,
          elapsedMs: Number(concurrentMs.toFixed(2)),
          matchesPerSecond: Number(concurrentRate.toFixed(2)),
        },
        speedup: Number((concurrentRate / sequentialRate).toFixed(2)),
        note: "Synthetic integration benchmark; not production capacity or 100k CCU evidence.",
      }) + "\n",
    );
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
