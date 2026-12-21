import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

interface Lease {
  shard_id: number;
  owner_id: string;
  ownership_epoch: string;
  lease_expires_at: Date;
}

async function recoverUnderShardFence(
  pool: Pool,
  recovery: PostgresExpiredMatchLeaseRecoveryStore,
  lease: Lease,
  matchId: string,
  serverId: string,
): Promise<"stale-owner" | "recovered" | "skipped" | "inconsistent"> {
  const guard: PoolClient = await pool.connect();
  try {
    await guard.query("BEGIN");
    const current = await guard.query<Lease>(
      "SELECT shard_id, owner_id, ownership_epoch::text, lease_expires_at " +
      "FROM recovery_shard_ownership WHERE shard_id = $1 FOR SHARE",
      [lease.shard_id],
    );
    const row = current.rows[0];
    if (!row || row.owner_id !== lease.owner_id ||
        row.ownership_epoch !== lease.ownership_epoch ||
        new Date(row.lease_expires_at).getTime() <= Date.now()) {
      await guard.query("ROLLBACK");
      return "stale-owner";
    }

    // Keep the shared row lock until the real production recovery transaction
    // finishes. A takeover UPDATE must wait for this transaction to end.
    const internals = recovery as unknown as {
      recoverOne: (candidateMatchId: string, candidateServerId: string | null) =>
        Promise<"recovered" | "skipped" | "inconsistent">;
    };
    const outcome = await internals.recoverOne(matchId, serverId);
    await guard.query("COMMIT");
    return outcome;
  } catch (error) {
    await guard.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    guard.release();
  }
}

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
      "065_server_process_credential_rotations.sql",
      "066_expired_match_inspection_indexes.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    await pool.query(
      "CREATE TABLE recovery_shard_ownership (" +
      "shard_id INTEGER PRIMARY KEY, owner_id UUID NOT NULL, " +
      "ownership_epoch BIGINT NOT NULL, lease_expires_at TIMESTAMPTZ NOT NULL)",
    );

    const ownerId = randomUUID();
    const replacementOwnerId = randomUUID();
    const shardId = 3;
    await pool.query(
      "INSERT INTO recovery_shard_ownership (shard_id, owner_id, ownership_epoch, lease_expires_at) " +
      "VALUES ($1, $2::uuid, 7, clock_timestamp() + interval '2 minutes')",
      [shardId, ownerId],
    );
    const lease: Lease = {
      shard_id: shardId,
      owner_id: ownerId,
      ownership_epoch: "7",
      lease_expires_at: new Date(Date.now() + 120_000),
    };

    const serverId = randomUUID();
    const matchId = randomUUID();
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

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    const guard = await pool.connect();
    try {
      await guard.query("BEGIN");
      const locked = await guard.query(
        "SELECT shard_id FROM recovery_shard_ownership " +
        "WHERE shard_id = $1 AND owner_id = $2::uuid AND ownership_epoch = $3::bigint " +
        "AND lease_expires_at > clock_timestamp() FOR SHARE",
        [lease.shard_id, lease.owner_id, lease.ownership_epoch],
      );
      assert.equal(locked.rowCount, 1, "current owner must acquire the fencing lock");

      // NOWAIT makes the exclusion deterministic: takeover must not pass the
      // row lock held across the production recoverOne transaction.
      const takeoverClient = await pool.connect();
      try {
        await takeoverClient.query("BEGIN");
        await takeoverClient.query("SET LOCAL lock_timeout = '200ms'");
        await assert.rejects(
          takeoverClient.query(
            "UPDATE recovery_shard_ownership SET owner_id = $2::uuid, " +
            "ownership_epoch = ownership_epoch + 1, lease_expires_at = clock_timestamp() + interval '2 minutes' " +
            "WHERE shard_id = $1",
            [shardId, replacementOwnerId],
          ),
          (error: unknown) => typeof error === "object" && error !== null &&
            "code" in error && error.code === "55P03",
          "takeover must wait while the recovery fencing lock is held",
        );
      } finally {
        await takeoverClient.query("ROLLBACK").catch(() => undefined);
        takeoverClient.release();
      }

      const internals = recovery as unknown as {
        recoverOne: (candidateMatchId: string, candidateServerId: string | null) =>
          Promise<"recovered" | "skipped" | "inconsistent">;
      };
      assert.equal(await internals.recoverOne(matchId, serverId), "recovered");
      await guard.query("COMMIT");
    } finally {
      await guard.query("ROLLBACK").catch(() => undefined);
      guard.release();
    }

    const takeover = await pool.query<Lease>(
      "UPDATE recovery_shard_ownership SET owner_id = $2::uuid, " +
      "ownership_epoch = ownership_epoch + 1, lease_expires_at = clock_timestamp() + interval '2 minutes' " +
      "WHERE shard_id = $1 RETURNING shard_id, owner_id, ownership_epoch::text, lease_expires_at",
      [shardId, replacementOwnerId],
    );
    assert.equal(takeover.rows[0]?.ownership_epoch, "8",
      "takeover must advance the fencing epoch after recovery commits");

    assert.equal(
      await recoverUnderShardFence(pool, recovery, lease, matchId, serverId),
      "stale-owner",
      "the previous owner must be rejected before it can invoke recoverOne",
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
