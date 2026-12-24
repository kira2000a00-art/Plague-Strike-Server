import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import {
  PostgresExpiredMatchRecoveryShardLeases,
  type ExpiredMatchRecoveryShardLease,
} from "./postgres-expired-match-recovery-shard-leases.js";

const databaseUrl = process.env.DATABASE_URL;

test("production recovery shard leases fence stale owners and serialize takeover with protected work", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_recovery_shard_leases_" + randomUUID().replaceAll("-", "");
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
      "033_expired_match_recovery_shards.sql",
      "065_server_process_credential_rotations.sql",
      "066_expired_match_inspection_indexes.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const leases = new PostgresExpiredMatchRecoveryShardLeases(pool);
    const firstOwner = randomUUID();
    const lease = await leases.claimNext(firstOwner, 60);
    assert.ok(lease);
    assert.equal(lease.shardId, 0);
    assert.equal(lease.ownershipEpoch, "1");

    // Independent workers racing for ownership must receive different shards.
    const concurrentClaims = await Promise.all(
      Array.from({ length: 8 }, () => leases.claimNext(randomUUID(), 60)),
    );
    assert.ok(concurrentClaims.every(Boolean), "all eight workers should obtain a free shard");
    const concurrentlyClaimedIds = concurrentClaims.map(candidate => candidate!.shardId);
    assert.equal(new Set(concurrentlyClaimedIds).size, 8,
      "concurrent claims must never assign the same shard to two workers");
    assert.ok(concurrentlyClaimedIds.every(shardId => shardId !== lease.shardId),
      "a live shard owner must not be displaced by concurrent claims");

    assert.equal(await leases.renew(lease, 90), true);
    assert.equal(await leases.renew({ ...lease, ownershipEpoch: "0" }, 90), false);

    // The ownership row remains shared-locked until the protected callback ends.
    let callbackEntered!: () => void;
    let finishCallback!: () => void;
    const entered = new Promise<void>(resolve => { callbackEntered = resolve; });
    const hold = new Promise<void>(resolve => { finishCallback = resolve; });
    const protectedWork = leases.withOwnedShard(lease, async client => {
      // Expire the lease while its protected transaction still owns the row lock.
      // A takeover must remain blocked until this transaction commits.
      await client.query(
        "UPDATE expired_match_recovery_shard_ownership " +
        "SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE shard_id = $1",
        [lease.shardId],
      );
      callbackEntered();
      await hold;
      await client.query("SELECT 1");
      return "completed";
    });
    await entered;

    const takeoverClient = await pool.connect();
    try {
      await takeoverClient.query("BEGIN");
      await takeoverClient.query("SET LOCAL lock_timeout = '200ms'");
      await assert.rejects(
        takeoverClient.query(
          "UPDATE expired_match_recovery_shard_ownership SET owner_id = $2::uuid, " +
          "ownership_epoch = ownership_epoch + 1, lease_expires_at = clock_timestamp() + interval '60 seconds' " +
          "WHERE shard_id = $1",
          [lease.shardId, randomUUID()],
        ),
        (error: unknown) => typeof error === "object" && error !== null &&
          "code" in error && error.code === "55P03",
      );
    } finally {
      await takeoverClient.query("ROLLBACK").catch(() => undefined);
      takeoverClient.release();
    }

    finishCallback();
    assert.equal(await protectedWork, "completed");

    // Expire the lease using the disposable database, then let the real
    // acquisition path perform the takeover and advance its fencing epoch.
    await admin.query(
      "UPDATE \"" + schema + "\".expired_match_recovery_shard_ownership " +
      "SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE shard_id = $1",
      [lease.shardId],
    );
    const replacementOwner = randomUUID();
    const replacement = await leases.claimNext(replacementOwner, 60);
    assert.ok(replacement);
    assert.equal(replacement.shardId, lease.shardId);
    assert.equal(replacement.ownerId, replacementOwner);
    assert.equal(replacement.ownershipEpoch, "2");

    assert.equal(await leases.renew(lease, 60), false);
    assert.equal(await leases.release(lease), false);
    assert.equal(await leases.withOwnedShard(lease, async () => "must-not-run"), null);

    const next = await leases.claimNext(randomUUID(), 60);
    assert.ok(next);
    assert.notEqual(next.shardId, lease.shardId,
      "claimNext must not steal a shard with a live replacement owner");

    const shardCounts = await pool.query<{ ownership: number; cursors: number }>(
      "SELECT (SELECT COUNT(*)::int FROM expired_match_recovery_shard_ownership) AS ownership, " +
      "(SELECT COUNT(*)::int FROM expired_match_recovery_shard_cursor) AS cursors",
    );
    assert.deepEqual(shardCounts.rows[0], { ownership: 16, cursors: 16 });

    const shardMapping = await pool.query<{ shard_count: number; min_shard: number; max_shard: number }>(
      "SELECT COUNT(DISTINCT recovery_shard_id)::int AS shard_count, " +
      "MIN(recovery_shard_id)::int AS min_shard, MAX(recovery_shard_id)::int AS max_shard " +
      "FROM matchmaking_matches",
    );
    assert.equal(shardMapping.rows[0]?.shard_count, 0,
      "empty database migration must still initialize all ownership and cursor rows");
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
