import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("shard recovery rediscovers the unprocessed tail after a mid-batch worker crash", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_shard_batch_crash_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 8,
    options: "-c search_path=" + schema,
  });

  try {
    for (const name of [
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
      "033_expired_match_recovery_shards.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const fixtures: Array<{ matchId: string; serverId: string; scanId: string }> = [];
    while (fixtures.length < 3) {
      const matchId = randomUUID();
      const shard = await pool.query<{ shard_id: number }>(
        "SELECT ((hashtextextended($1, 0) & 9223372036854775807) % 16)::int AS shard_id",
        [matchId],
      );
      if (shard.rows[0]!.shard_id !== 0) continue;

      const serverId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
        "heartbeat_token_hash, process_generation) " +
        "VALUES ($1::uuid, $2, 'europe', 'batch-crash-test', $3, 10, 10, 'in_match', $4, 1)",
        [serverId, "psz-batch-crash-" + serverId, 27015 + fixtures.length, ("a" + fixtures.length).padEnd(64, "b")],
      );
      const inserted = await pool.query<{ scan_id: string }>(
        "INSERT INTO matchmaking_matches " +
        "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
        "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
        "VALUES ($1::uuid, 'containment', 'europe', 'batch-crash-test', 'in_progress', " +
        "clock_timestamp() + interval '1 hour', $2::uuid, clock_timestamp() - interval '3 minutes', " +
        "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew') " +
        "RETURNING recovery_scan_id::text AS scan_id",
        [matchId, serverId],
      );

      for (let index = 0; index < 10; index += 1) {
        const ticketId = randomUUID();
        const accountId = "psz-batch-crash-account-" + matchId + "-" + index;
        const requestId = "psz-batch-crash-request-" + matchId + "-" + index;
        await pool.query(
          "INSERT INTO matchmaking_tickets " +
          "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
          "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'batch-crash-test', 'matched', $4, " +
          "clock_timestamp() + interval '1 hour')",
          [ticketId, accountId, requestId, matchId],
        );
        await pool.query(
          "INSERT INTO match_allocations " +
          "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
          "VALUES ($1, $2, $3, $4, 1, 'allocated', clock_timestamp() - interval '1 second')",
          [requestId, accountId, matchId, serverId],
        );
        await pool.query(
          "INSERT INTO matchmaking_match_players " +
          "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
          "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
          [matchId, ticketId, accountId, requestId, index < 5 ? 0 : 1, index % 5],
        );
      }
      fixtures.push({ matchId, serverId, scanId: inserted.rows[0]!.scan_id });
    }

    const ownerId = randomUUID();
    await pool.query(
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = $1::uuid, ownership_epoch = 1, " +
      "lease_expires_at = clock_timestamp() + interval '5 minutes' WHERE shard_id = 0",
      [ownerId],
    );
    const lease = {
      shardId: 0,
      ownerId,
      ownershipEpoch: "1",
      leaseExpiresAt: new Date(Date.now() + 300_000),
    };

    const originalConnect = pool.connect.bind(pool);
    let committedReconciliations = 0;
    const crashAfterFirstCommitPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await originalConnect();
        return new Proxy(client, {
          get(target, property) {
            if (property === "query") {
              return async (...args: any[]) => {
                const result = await Reflect.apply(target.query, target, args);
                const sql = args[0];
                if (typeof sql === "string" &&
                    sql.startsWith("UPDATE matchmaking_matches SET status = 'failed'")) {
                  committedReconciliations += 1;
                }
                if (sql === "COMMIT" && committedReconciliations === 1) {
                  throw new Error("simulated worker crash after first match commit");
                }
                return result;
              };
            }
            if (property === "release") return target.release.bind(target);
            return Reflect.get(target, property, target);
          },
        });
      },
    } as unknown as Pool;

    const crashingRecovery = new PostgresExpiredMatchLeaseRecoveryStore(crashAfterFirstCommitPool);
    await assert.rejects(
      crashingRecovery.recoverExpiredShard(lease, 3),
      /simulated worker crash after first match commit/,
    );
    assert.equal(committedReconciliations, 1,
      "the simulated crash must occur after exactly one match reconciliation has committed");

    const statusesAfterCrash = await pool.query<{ match_id: string; status: string }>(
      "SELECT match_id::text, status FROM matchmaking_matches WHERE match_id = ANY($1::uuid[]) ORDER BY recovery_scan_id",
      [fixtures.map(item => item.matchId)],
    );
    assert.deepEqual(statusesAfterCrash.rows.map(row => row.status), ["failed", "in_progress", "in_progress"],
      "the first match must be terminal while the unprocessed batch tail remains eligible");

    const cursorAfterCrash = await pool.query<{ last_scan_id: string }>(
      "SELECT last_scan_id::text FROM expired_match_recovery_shard_cursor WHERE shard_id = 0",
    );
    assert.equal(cursorAfterCrash.rows[0]?.last_scan_id,
      fixtures[2]!.scanId,
      "the first claim must have advanced the cursor across the complete bounded batch");

    // Terminate the PostgreSQL backend after its first reconciliation write.
    // PostgreSQL must roll back every write in that transaction; the next sweep
    // must rediscover the still-expired match from the durable shard cursor.
    const connectionLossOriginalConnect = pool.connect.bind(pool);
    const connectionLossPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await connectionLossOriginalConnect();
        // A deliberately terminated checked-out pg client emits an error event.
        // Consume that expected test fault; the query promise still rejects.
        client.on("error", () => undefined);
        const backend = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        const backendPid = backend.rows[0]!.pid;
        let terminated = false;
        return new Proxy(client, {
          get(target, property) {
            if (property === "query") {
              return async (...args: any[]) => {
                const result = await Reflect.apply(target.query, target, args);
                const sql = args[0];
                if (!terminated && typeof sql === "string" &&
                    sql.startsWith("UPDATE match_allocations SET status = 'expired'")) {
                  terminated = true;
                  const killed = await pool.query<{ terminated: boolean }>(
                    "SELECT pg_terminate_backend($1) AS terminated",
                    [backendPid],
                  );
                  assert.equal(killed.rows[0]?.terminated, true,
                    "the test must terminate the active recovery backend");
                }
                return result;
              };
            }
            if (property === "release") return target.release.bind(target);
            return Reflect.get(target, property, target);
          },
        });
      },
    } as unknown as Pool;

    await assert.rejects(
      new PostgresExpiredMatchLeaseRecoveryStore(connectionLossPool).recoverExpiredShard(lease, 3),
    );
    const statusesAfterConnectionLoss = await pool.query<{ match_id: string; status: string }>(
      "SELECT match_id::text, status FROM matchmaking_matches WHERE match_id = ANY($1::uuid[]) ORDER BY recovery_scan_id",
      [fixtures.map(item => item.matchId)],
    );
    assert.deepEqual(
      statusesAfterConnectionLoss.rows.map(row => row.status),
      ["failed", "in_progress", "in_progress"],
      "connection loss must roll back every partial write for the interrupted match",
    );
    const allocationsAfterConnectionLoss = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM match_allocations " +
      "WHERE match_id = $1::text AND status = 'allocated'",
      [fixtures[1]!.matchId],
    );
    assert.equal(allocationsAfterConnectionLoss.rows[0]?.count, 10,
      "all allocations for the interrupted match must remain allocated after rollback");

    let leaseRenewals = 0;
    const renewalTrackingPool = {
      query: async (...args: Parameters<Pool["query"]>) => {
        const sql = args[0];
        if (typeof sql === "string" &&
            sql.startsWith("UPDATE expired_match_recovery_shard_ownership SET lease_expires_at")) {
          leaseRenewals += 1;
        }
        return pool.query(...args);
      },
      connect: pool.connect.bind(pool),
    } as unknown as Pool;
    const retry = await new PostgresExpiredMatchLeaseRecoveryStore(renewalTrackingPool)
      .recoverExpiredShard(lease, 3);
    assert.equal(leaseRenewals, 2,
      "the current lease must be renewed before each remaining candidate is reconciled");
    assert.deepEqual(retry, {
      examined: 2,
      recovered: 2,
      skipped: 0,
      inconsistent: 0,
    }, "the next sweep must wrap and recover only the two unprocessed candidates");

    const finalStatuses = await pool.query<{ status: string }>(
      "SELECT status FROM matchmaking_matches WHERE match_id = ANY($1::uuid[]) ORDER BY recovery_scan_id",
      [fixtures.map(item => item.matchId)],
    );
    assert.deepEqual(finalStatuses.rows.map(row => row.status), ["failed", "failed", "failed"],
      "all three matches must end in the same terminal state");

    const finalRetry = await new PostgresExpiredMatchLeaseRecoveryStore(pool).recoverExpiredShard(lease, 3);
    assert.deepEqual(finalRetry, {
      examined: 0,
      recovered: 0,
      skipped: 0,
      inconsistent: 0,
    }, "a further sweep must not select any of the already reconciled matches");
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
