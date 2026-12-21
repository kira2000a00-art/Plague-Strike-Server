import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("leased shard recovery accepts only the current lease and safely handles an empty shard", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_shard_entrypoint_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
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

    const ownerId = randomUUID();
    await pool.query(
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = $1::uuid, " +
      "ownership_epoch = 1, lease_expires_at = clock_timestamp() + interval '2 minutes' " +
      "WHERE shard_id = 5",
      [ownerId],
    );
    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    const lease = {
      shardId: 5,
      ownerId,
      ownershipEpoch: "1",
      leaseExpiresAt: new Date(Date.now() + 120_000),
    };

    assert.deepEqual(await recovery.recoverExpiredShard(lease, 10), {
      examined: 0,
      recovered: 0,
      skipped: 0,
      inconsistent: 0,
    }, "an empty owned shard must return an empty result");

    await assert.rejects(
      recovery.recoverExpiredShard({ ...lease, ownershipEpoch: "0" }, 10),
      /stale/,
      "a stale fencing epoch must be rejected before cursor advancement",
    );
    await assert.rejects(
      recovery.recoverExpiredShard({ ...lease, ownerId: "not-a-uuid" }, 10),
      /valid recovery shard lease/,
      "malformed owner IDs must be rejected before reaching PostgreSQL",
    );

    const cursor = await pool.query<{ last_scan_id: string; scan_ceiling_id: string }>(
      "SELECT last_scan_id::text, scan_ceiling_id::text " +
      "FROM expired_match_recovery_shard_cursor WHERE shard_id = 5",
    );
    assert.deepEqual(cursor.rows[0], { last_scan_id: "0", scan_ceiling_id: "0" },
      "empty scans and rejected stale leases must leave the cursor at its initial position");

    // Simulate process death after the scan cursor commits but before match
    // reconciliation obtains its own connection. The next sweep must revisit
    // the candidate rather than permanently losing it behind the cursor.
    const matchId = randomUUID();
    const missingServerId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_token_hash, process_generation) " +
      "VALUES ($1::uuid, $2, 'europe', 'crash-recovery-test', 27015, 10, 0, 'in_match', $3, 1)",
      [missingServerId, "psz-crash-recovery-" + missingServerId, "a".repeat(64)],
    );
    const inserted = await pool.query<{ shard_id: number; scan_id: string }>(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'crash-recovery-test', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew') " +
      "RETURNING recovery_shard_id::int AS shard_id, recovery_scan_id::text AS scan_id",
      [matchId, missingServerId],
    );
    const crashShardId = inserted.rows[0]!.shard_id;
    const crashOwnerId = randomUUID();
    await pool.query(
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = $2::uuid, ownership_epoch = 1, " +
      "lease_expires_at = clock_timestamp() + interval '2 minutes' WHERE shard_id = $1",
      [crashShardId, crashOwnerId],
    );
    const crashLease = {
      shardId: crashShardId,
      ownerId: crashOwnerId,
      ownershipEpoch: "1",
      leaseExpiresAt: new Date(Date.now() + 120_000),
    };

    const originalConnect = pool.connect.bind(pool);
    let connectionAttempts = 0;
    const crashPool = {
      // Renewal uses the pool-level query path; delegate it to the real
      // disposable database while retaining the injected connection crash.
      query: pool.query.bind(pool),
      connect: async () => {
        connectionAttempts += 1;
        if (connectionAttempts === 2) throw new Error("simulated worker crash after cursor commit");
        return originalConnect();
      },
    } as unknown as Pool;
    await assert.rejects(
      new PostgresExpiredMatchLeaseRecoveryStore(crashPool).recoverExpiredShard(crashLease, 1),
      /simulated worker crash/,
    );

    const advancedCursor = await pool.query<{ last_scan_id: string; scan_ceiling_id: string }>(
      "SELECT last_scan_id::text, scan_ceiling_id::text FROM expired_match_recovery_shard_cursor WHERE shard_id = $1",
      [crashShardId],
    );
    assert.equal(advancedCursor.rows[0]?.last_scan_id, inserted.rows[0]!.scan_id,
      "the bounded candidate claim must commit its cursor before reconciliation starts");

    const retried = await recovery.recoverExpiredShard(crashLease, 1);
    assert.deepEqual(retried, {
      examined: 1,
      recovered: 0,
      skipped: 0,
      inconsistent: 1,
    }, "the next sweep must rediscover a candidate abandoned by a crashed worker");
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
