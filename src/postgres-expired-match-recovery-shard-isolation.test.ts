import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("leased shard recovery scans only its own candidates and advances independent cursors", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_shard_isolation_" + randomUUID().replaceAll("-", "");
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

    const serverId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'shard-isolation-build', 7814, 10, 0, 'in_match', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [serverId, "provider-" + serverId, "a".repeat(64), "b".repeat(64)],
    );

    // The shard is derived by PostgreSQL from match_id. Keep inserting until
    // at least two distinct shards contain expired candidates.
    const byShard = new Map<number, Array<{ matchId: string; scanId: string }>>();
    for (let attempt = 0; attempt < 64 && byShard.size < 2; attempt += 1) {
      const matchId = randomUUID();
      const inserted = await pool.query<{ shard_id: number; scan_id: string }>(
        "INSERT INTO matchmaking_matches " +
        "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
        "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
        "VALUES ($1::uuid, 'containment', 'europe', 'shard-isolation-build', 'in_progress', " +
        "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
        "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew') " +
        "RETURNING recovery_shard_id::int AS shard_id, recovery_scan_id::text AS scan_id",
        [matchId, serverId],
      );
      const shardId = inserted.rows[0]!.shard_id;
      const candidates = byShard.get(shardId) ?? [];
      candidates.push({ matchId, scanId: inserted.rows[0]!.scan_id });
      byShard.set(shardId, candidates);
    }
    assert.ok(byShard.size >= 2, "fixture must populate at least two distinct recovery shards");

    const leases = new Map<number, { shardId: number; ownerId: string; ownershipEpoch: string; leaseExpiresAt: Date }>();
    for (const shardId of byShard.keys()) {
      const ownerId = randomUUID();
      const ownership = await pool.query(
        "UPDATE expired_match_recovery_shard_ownership SET owner_id = $2::uuid, ownership_epoch = 1, " +
        "lease_expires_at = clock_timestamp() + interval '2 minutes' WHERE shard_id = $1",
        [shardId, ownerId],
      );
      assert.equal(ownership.rowCount, 1, "each populated shard must have an ownership row");
      leases.set(shardId, {
        shardId,
        ownerId,
        ownershipEpoch: "1",
        leaseExpiresAt: new Date(Date.now() + 120_000),
      });
    }

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    for (const [shardId, candidates] of byShard) {
      const result = await recovery.recoverExpiredShard(leases.get(shardId)!, 100);
      assert.deepEqual(result, {
        examined: candidates.length,
        recovered: 0,
        skipped: 0,
        inconsistent: candidates.length,
      }, "a shard invocation must examine only expired matches assigned to that shard");

      const cursor = await pool.query<{ last_scan_id: string; scan_ceiling_id: string }>(
        "SELECT last_scan_id::text, scan_ceiling_id::text FROM expired_match_recovery_shard_cursor " +
        "WHERE shard_id = $1",
        [shardId],
      );
      const expectedLast = candidates.reduce(
        (maximum, candidate) => BigInt(candidate.scanId) > maximum ? BigInt(candidate.scanId) : maximum,
        0n,
      );
      assert.equal(cursor.rows[0]?.last_scan_id, expectedLast.toString(),
        "each shard must advance its own cursor through its own candidate set");
      assert.ok(BigInt(cursor.rows[0]!.scan_ceiling_id) >= expectedLast,
        "the shard high-water mark must cover its scanned candidates");
    }

    for (const shardId of byShard.keys()) {
      const otherShardIds = [...byShard.keys()].filter(candidate => candidate !== shardId);
      for (const otherShardId of otherShardIds) {
        const otherCursor = await pool.query<{ last_scan_id: string }>(
          "SELECT last_scan_id::text FROM expired_match_recovery_shard_cursor WHERE shard_id = $1",
          [otherShardId],
        );
        assert.ok(BigInt(otherCursor.rows[0]!.last_scan_id) > 0n,
          "advancing one shard must not be required to move another shard cursor");
      }
    }
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
