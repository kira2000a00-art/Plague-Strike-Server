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
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = $2::uuid, " +
      "ownership_epoch = 1, lease_expires_at = clock_timestamp() + interval '2 minutes' " +
      "WHERE shard_id = 5",
      [5, ownerId],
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
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
