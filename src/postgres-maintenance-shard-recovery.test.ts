import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runExpiredMatchLeaseShardRecovery } from "./postgres-maintenance.js";

const databaseUrl = process.env.DATABASE_URL;

test("maintenance recovery claims and releases all available shards through fenced entrypoints", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_shard_maintenance_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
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
      "033_expired_match_recovery_shards.sql",
      "065_server_process_credential_rotations.sql",
      "066_expired_match_inspection_indexes.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    assert.deepEqual(await runExpiredMatchLeaseShardRecovery(pool, {
      limit: 10,
      leaseSeconds: 60,
      maxShards: 16,
    }), {
      examined: 0,
      recovered: 0,
      skipped: 0,
      inconsistent: 0,
      shardsClaimed: 16,
    }, "an empty queue with available leases must report the leases actually acquired");

    const ownership = await pool.query<{
      total: number;
      unowned: number;
      cursors: number;
    }>(
      "SELECT COUNT(*)::int AS total, " +
      "COUNT(*) FILTER (WHERE owner_id IS NULL)::int AS unowned, " +
      "(SELECT COUNT(*)::int FROM expired_match_recovery_shard_cursor) AS cursors " +
      "FROM expired_match_recovery_shard_ownership",
    );
    assert.deepEqual(ownership.rows[0], { total: 16, unowned: 16, cursors: 16 },
      "all leases acquired by the empty first cycle must be released");

    await pool.query(
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = $1::uuid, " +
      "ownership_epoch = ownership_epoch + 1, lease_expires_at = clock_timestamp() + interval '2 minutes'",
      [randomUUID()],
    );
    assert.deepEqual(await runExpiredMatchLeaseShardRecovery(pool, {
      limit: 10,
      leaseSeconds: 60,
      maxShards: 16,
    }), {
      examined: 0,
      recovered: 0,
      skipped: 0,
      inconsistent: 0,
      shardsClaimed: 0,
    }, "a worker that cannot acquire any shard must not look like an empty owned scan");

    await assert.rejects(
      runExpiredMatchLeaseShardRecovery(pool, { maxShards: 0 }),
      /maxShards must be from 1 to 16/,
    );
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
