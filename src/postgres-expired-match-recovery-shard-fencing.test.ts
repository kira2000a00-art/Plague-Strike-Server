import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");


test("recovery transaction holds a shard fencing lock until recoverOne commits and rejects stale owners", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_shard_fence_recovery_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 12,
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

    const ownerId = randomUUID();
    const replacementOwnerId = randomUUID();
    let matchId = randomUUID();
    let shardId = -1;
    // Match the actual generated shard assignment instead of assuming a UUID
    // hashes to a particular shard.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      matchId = randomUUID();
      const shard = await pool.query<{ shard_id: number }>(
        "SELECT ((hashtextextended($1, 0) & 9223372036854775807) % 16)::int AS shard_id",
        [matchId],
      );
      shardId = shard.rows[0]!.shard_id;
      if (shardId >= 0 && shardId < 16) break;
    }
    assert.ok(shardId >= 0 && shardId < 16, "a valid recovery shard must be selected");
    await pool.query(
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = $2::uuid, ownership_epoch = 7, " +
      "lease_expires_at = clock_timestamp() + interval '2 minutes' WHERE shard_id = $1",
      [shardId, ownerId],
    );
    const lease = {
      shardId,
      ownerId,
      ownershipEpoch: "7",
      leaseExpiresAt: new Date(Date.now() + 120_000),
    };

    const serverId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'fence-test-build', 7813, 10, 10, 'in_match', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [serverId, "provider-" + serverId, hash("heartbeat-" + serverId), hash("credential-" + serverId)],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'fence-test-build', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
      [matchId, serverId],
    );

    for (let index = 0; index < 10; index += 1) {
      const accountId = "shard-fence-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "shard-fence-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'fence-test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "shard-fence-request-" + index, matchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [matchId, ticketId, accountId, allocationId, index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, matchId, serverId],
      );
    }

    let signalLockAcquired!: () => void;
    let releaseRecovery!: () => void;
    const lockAcquired = new Promise<void>(resolve => { signalLockAcquired = resolve; });
    const recoveryGate = new Promise<void>(resolve => { releaseRecovery = resolve; });
    let ownershipShareLocks = 0;
    const observedPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        const observedClient = {
          query: async (query: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
            const result = await client.query(query as never, values as never);
            const sql = typeof query === "string" ? query : query.text;
            if (sql.includes("FROM expired_match_recovery_shard_ownership") && sql.includes("FOR SHARE")) {
              ownershipShareLocks += 1;
              // First lock is the candidate-claim transaction. Pause only after
              // the second lock: the real per-match recovery transaction.
              if (ownershipShareLocks === 2) {
                signalLockAcquired();
                await recoveryGate;
              }
            }
            return result;
          },
          release: client.release.bind(client),
        };
        return observedClient;
      },
    } as unknown as Pool;
    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(observedPool);
    const recoveryPromise = recovery.recoverExpiredShard(lease, 1, 120);
    await lockAcquired;

    // Attempt a takeover while the production recovery transaction itself
    // holds FOR SHARE on expired_match_recovery_shard_ownership.
    const takeoverClient = await pool.connect();
    try {
      await takeoverClient.query("BEGIN");
      await takeoverClient.query("SET LOCAL lock_timeout = '200ms'");
      await assert.rejects(
        takeoverClient.query(
          "UPDATE expired_match_recovery_shard_ownership SET owner_id = $2::uuid, " +
          "ownership_epoch = ownership_epoch + 1, lease_expires_at = clock_timestamp() + interval '2 minutes' " +
          "WHERE shard_id = $1",
          [shardId, replacementOwnerId],
        ),
        (error: unknown) => typeof error === "object" && error !== null &&
          "code" in error && error.code === "55P03",
        "takeover must be blocked by the actual recovery transaction's FOR SHARE lock",
      );
    } finally {
      await takeoverClient.query("ROLLBACK").catch(() => undefined);
      takeoverClient.release();
    }

    releaseRecovery();
    const recovered = await recoveryPromise;
    assert.deepEqual(recovered, { examined: 1, recovered: 1, skipped: 0, inconsistent: 0 });
    assert.equal(ownershipShareLocks, 2, "both claim and per-match recovery must lock the production ownership row");

    const takeover = await pool.query<{ ownership_epoch: string }>(
      "UPDATE expired_match_recovery_shard_ownership SET owner_id = $2::uuid, " +
      "ownership_epoch = ownership_epoch + 1, lease_expires_at = clock_timestamp() + interval '2 minutes' " +
      "WHERE shard_id = $1 RETURNING ownership_epoch::text",
      [shardId, replacementOwnerId],
    );
    assert.equal(takeover.rows[0]?.ownership_epoch, "8",
      "takeover must advance the real ownership epoch after recovery commits");

    await assert.rejects(
      recovery.recoverExpiredShard(lease, 1, 120),
      /Recovery shard lease is stale/,
      "the previous owner must be rejected by the real shard claim path",
    );
    const finalMatch = await pool.query<{ status: string }>(
      "SELECT status FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(finalMatch.rows[0]?.status, "failed");
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
