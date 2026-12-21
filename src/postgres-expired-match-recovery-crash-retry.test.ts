import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

test("expired match claimed before a worker crash is recovered after cursor wrap", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_recovery_crash_retry_" + randomUUID().replaceAll("-", "");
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
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    const serverId = randomUUID();
    const matchId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7790, 10, 10, 'in_match', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [serverId, "provider-" + serverId, hash("heartbeat-" + serverId), hash("credential-" + serverId)],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
      [matchId, serverId],
    );

    for (let index = 0; index < 10; index += 1) {
      const accountId = "crash-retry-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "crash-retry-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "crash-retry-request-" + index, matchId],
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

    type RecoveryOutcome = "recovered" | "skipped" | "inconsistent";
    const internals = recovery as unknown as {
      recoverOne: (candidateMatchId: string, candidateServerId: string | null) => Promise<RecoveryOutcome>;
    };
    const recoverOne = internals.recoverOne.bind(recovery);
    let injectedCrash = true;
    internals.recoverOne = async () => {
      if (injectedCrash) {
        injectedCrash = false;
        throw new Error("injected_worker_crash_after_candidate_claim");
      }
      throw new Error("unexpected fault-injection call");
    };

    await assert.rejects(
      recovery.recoverExpired(1),
      /injected_worker_crash_after_candidate_claim/,
      "the first worker must fail after the cursor claim has committed",
    );

    const afterCrash = await pool.query<{
      status: string;
      last_scan_id: string;
      recovery_scan_id: string;
      allocated_count: number;
    }>(
      "SELECT match.status, cursor.last_scan_id::text, match.recovery_scan_id::text, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match.match_id::text " +
      "AND status = 'allocated') AS allocated_count " +
      "FROM matchmaking_matches AS match CROSS JOIN expired_match_recovery_cursor AS cursor " +
      "WHERE match.match_id = $1::uuid",
      [matchId],
    );
    assert.equal(afterCrash.rows[0]?.status, "in_progress");
    assert.equal(afterCrash.rows[0]?.last_scan_id, afterCrash.rows[0]?.recovery_scan_id,
      "the claim cursor must be committed even though per-match recovery crashed");
    assert.equal(afterCrash.rows[0]?.allocated_count, 10,
      "a crash before reconciliation must leave the complete ten-player roster unchanged");

    internals.recoverOne = recoverOne;
    const retried = await recovery.recoverExpired(1);
    assert.deepEqual(retried, { examined: 1, recovered: 1, skipped: 0, inconsistent: 0 },
      "the next sweep must wrap and retry the candidate skipped by the previous cursor position");

    const finalMatch = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(finalMatch.rows[0], { status: "failed", last_error_code: "match_lease_expired" });

    const finalAllocations = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM match_allocations " +
      "WHERE match_id = $1::text GROUP BY status",
      [matchId],
    );
    assert.deepEqual(finalAllocations.rows, [{ status: "expired", count: 10 }]);

    const finalTickets = await pool.query<{ status: string; match_id: string | null; count: number }>(
      "SELECT status, match_id, COUNT(*)::int AS count FROM matchmaking_tickets " +
      "WHERE ticket_id IN (SELECT ticket_id FROM matchmaking_match_players WHERE match_id = $1::uuid) " +
      "GROUP BY status, match_id",
      [matchId],
    );
    assert.deepEqual(finalTickets.rows, [{ status: "expired", match_id: null, count: 10 }]);

    const results = await pool.query(
      "SELECT 1 FROM matchmaking_match_results WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(results.rowCount, 0, "recovery must not fabricate a match result");
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
