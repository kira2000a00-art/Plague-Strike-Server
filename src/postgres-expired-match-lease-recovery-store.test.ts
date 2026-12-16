import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";

const databaseUrl = process.env.DATABASE_URL;
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

test("PostgreSQL recovery fails an expired match and atomically expires allocations and tickets", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_expired_match_recovery_" + randomUUID().replaceAll("-", "");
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
      "028_matchmaking_tickets.sql",
      "029_matchmaking_match_formation.sql",
      "030_trusted_match_lifecycle_start_and_lease.sql",
      "031_trusted_match_completion_and_allocation_release.sql",
      "032_expired_match_recovery_scan_cursor.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    const serverId = randomUUID();
    const matchId = randomUUID();
    const heartbeatToken = "pszsrv_" + "A".repeat(43);
    const processCredential = "pszproc_" + "B".repeat(43);

    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7777, 10, 4, 'in_match', 4, " +
      "clock_timestamp(), $3, 1, $4)",
      [serverId, "provider-" + serverId, hash(heartbeatToken), hash(processCredential)],
    );

    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'mutation-wars', 'europe', 'test-build', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
      [matchId, serverId],
    );

    for (let index = 0; index < 10; index += 1) {
      const accountId = "recovery-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "recovery-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'mutation-wars', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "recovery-request-" + index, matchId],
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
        "VALUES ($1, $2, $3, $4, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, matchId, serverId],
      );
    }

    await pool.query(
      "INSERT INTO admission_reservations " +
      "(reservation_id, allocation_request_id, account_id, match_id, server_instance_id, " +
      "server_process_generation, expires_at, issuance_fingerprint, protected_grant_token) " +
      "VALUES ('recovery-reservation-expired', 'recovery-allocation-0', 'recovery-account-0', $1, $2, 1, " +
      "clock_timestamp() - interval '1 second', $3, 'encrypted-expired-grant'), " +
      "('recovery-reservation-future', 'recovery-allocation-1', 'recovery-account-1', $1, $2, 1, " +
      "clock_timestamp() + interval '10 seconds', $4, 'encrypted-future-grant')",
      [matchId, serverId, "a".repeat(64), "b".repeat(64)],
    );

    assert.equal(await recovery.inspectExpired(), 1);
    const recovered = await recovery.recoverExpired(10);
    assert.deepEqual(recovered, { examined: 1, recovered: 1, skipped: 0, inconsistent: 0 });

    const match = await pool.query<{
      status: string; server_instance_id: string | null; allocated_at: Date | null;
      started_at: Date | null; lease_expires_at: Date | null; last_error_code: string;
    }>(
      "SELECT status, server_instance_id, allocated_at, started_at, lease_expires_at, last_error_code " +
      "FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(match.rows[0], {
      status: "failed",
      server_instance_id: null,
      allocated_at: null,
      started_at: null,
      lease_expires_at: null,
      last_error_code: "match_lease_expired",
    });

    const allocations = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1 GROUP BY status",
      [matchId],
    );
    assert.deepEqual(allocations.rows, [{ status: "expired", count: 10 }]);

    const tickets = await pool.query<{ status: string; match_id: string | null; count: number }>(
      "SELECT status, match_id, COUNT(*)::int AS count FROM matchmaking_tickets " +
      "WHERE ticket_id IN (SELECT ticket_id FROM matchmaking_match_players WHERE match_id = $1::uuid) " +
      "GROUP BY status, match_id",
      [matchId],
    );
    assert.deepEqual(tickets.rows, [{ status: "expired", match_id: null, count: 10 }]);

    const reservations = await pool.query<{ status: string; protected_grant_token: string | null }>(
      "SELECT status, protected_grant_token FROM admission_reservations " +
      "WHERE match_id = $1 ORDER BY reservation_id",
      [matchId],
    );
    assert.deepEqual(reservations.rows, [
      { status: "expired", protected_grant_token: null },
      { status: "cancelled", protected_grant_token: null },
    ]);

    const server = await pool.query<{ status: string; current_players: number }>(
      "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    assert.deepEqual(server.rows[0], { status: "offline", current_players: 4 });

    const results = await pool.query("SELECT 1 FROM matchmaking_match_results WHERE match_id = $1::uuid", [matchId]);
    assert.equal(results.rowCount, 0);
    assert.equal(await recovery.inspectExpired(), 0);
    assert.deepEqual(await recovery.recoverExpired(10), {
      examined: 0, recovered: 0, skipped: 0, inconsistent: 0,
    });
    
    // A lease may only take the exact server process generation offline, and
    // it must not disrupt another active match already assigned to that server.
    const guardedServerId = randomUUID();
    const guardedMatchId = randomUUID();
    const otherMatchId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7778, 10, 3, 'in_match', 2, " +
      "clock_timestamp(), $3, 2, $4)",
      [guardedServerId, "provider-" + guardedServerId, hash("pszsrv_" + "C".repeat(43)), hash("pszproc_" + "D".repeat(43))],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'mutation-wars', 'europe', 'test-build', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
      [guardedMatchId, guardedServerId],
    );
    for (let index = 0; index < 10; index += 1) {
      const accountId = "guard-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "guard-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'mutation-wars', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "guard-request-" + index, guardedMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [guardedMatchId, ticketId, accountId, allocationId, index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, guardedMatchId, guardedServerId],
      );
    }

    const staleGeneration = await recovery.recoverExpired(10);
    assert.deepEqual(staleGeneration, { examined: 1, recovered: 0, skipped: 0, inconsistent: 1 });
    const unchangedServer = await pool.query<{ status: string; process_generation: string; current_players: number }>(
      "SELECT status, process_generation, current_players FROM server_instances WHERE server_instance_id = $1::uuid",
      [guardedServerId],
    );
    assert.deepEqual(unchangedServer.rows[0], { status: "in_match", process_generation: "2", current_players: 3 });

    await pool.query(
      "UPDATE match_allocations SET server_process_generation = 2 WHERE match_id = $1::text",
      [guardedMatchId],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'mutation-wars', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() + interval '15 minutes', $2::uuid, clock_timestamp())",
      [otherMatchId, guardedServerId],
    );
    const sharedServer = await recovery.recoverExpired(10);
    assert.deepEqual(sharedServer, { examined: 1, recovered: 0, skipped: 0, inconsistent: 1 });

    await pool.query("DELETE FROM matchmaking_matches WHERE match_id = $1::uuid", [otherMatchId]);
    const recoveredAfterGuardsClear = await recovery.recoverExpired(10);
    assert.deepEqual(recoveredAfterGuardsClear, { examined: 1, recovered: 1, skipped: 0, inconsistent: 0 });
    const recoveredServer = await pool.query<{ status: string; current_players: number }>(
      "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1::uuid",
      [guardedServerId],
    );
    assert.deepEqual(recoveredServer.rows[0], { status: "offline", current_players: 3 });

    const prestartServerId = randomUUID();
    const prestartMatchId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7779, 10, 0, 'allocated', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [prestartServerId, "provider-" + prestartServerId, hash("pszsrv_" + "E".repeat(43)), hash("pszproc_" + "F".repeat(43))],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'mutation-wars', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes')",
      [prestartMatchId, prestartServerId],
    );
    for (let index = 0; index < 10; index += 1) {
      const accountId = "prestart-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "prestart-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'mutation-wars', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "prestart-request-" + index, prestartMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [prestartMatchId, ticketId, accountId, allocationId, index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, prestartMatchId, prestartServerId],
      );
    }
    assert.deepEqual(await recovery.recoverExpired(10), {
      examined: 1, recovered: 1, skipped: 0, inconsistent: 0,
    });
    const prestartState = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [prestartMatchId],
    );
    assert.deepEqual(prestartState.rows[0], {
      status: "failed",
      last_error_code: "allocation_window_expired",
    });
    const prestartAllocations = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1::text GROUP BY status",
      [prestartMatchId],
    );
    assert.deepEqual(prestartAllocations.rows, [{ status: "expired", count: 10 }]);
    const prestartTickets = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM matchmaking_tickets WHERE match_id IS NULL " +
      "AND account_id LIKE 'prestart-account-%' GROUP BY status",
    );
    assert.deepEqual(prestartTickets.rows, [{ status: "expired", count: 10 }]);

    // This low-ID row is initially not expired. The scan will pass its ID
    // while processing later expired rows; it becomes expired only afterward.
    const lateExpiryServerId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 8206, 10, 0, 'offline', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [lateExpiryServerId, "provider-late-expiry-" + lateExpiryServerId,
        hash("pszsrv_" + "G".repeat(43)), hash("pszproc_" + "H".repeat(43))],
    );
    const lateExpiryMatchId = randomUUID();
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'mutation-wars', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() + interval '10 minutes', $2::uuid, clock_timestamp())",
      [lateExpiryMatchId, lateExpiryServerId],
    );

    // More than one batch of permanently inconsistent old records must not
    // pin every future recovery invocation to the same first 100 candidates.
    await pool.query(
      "WITH inserted_servers AS (" +
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "SELECT gen_random_uuid(), 'provider-starvation-' || n, 'europe', 'test-build', 8100 + n, 10, 0, 'offline', " +
      "0, clock_timestamp(), md5('hb-' || n) || md5('hb2-' || n), 1, " +
      "md5('proc-' || n) || md5('proc2-' || n) FROM generate_series(1, 105) AS series(n) " +
      "RETURNING server_instance_id) " +
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "SELECT gen_random_uuid(), 'mutation-wars', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() - interval '2 minutes', server_instance_id, clock_timestamp() - interval '3 minutes' " +
      "FROM inserted_servers",
    );

    const starvationServerId = randomUUID();
    const starvationMatchId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 8206, 10, 0, 'allocated', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [starvationServerId, "provider-" + starvationServerId,
        hash("pszsrv_" + "H".repeat(43)), hash("pszproc_" + "I".repeat(43))],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'mutation-wars', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes')",
      [starvationMatchId, starvationServerId],
    );
    for (let index = 0; index < 10; index += 1) {
      const accountId = "starvation-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "starvation-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'mutation-wars', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "starvation-request-" + index, starvationMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [starvationMatchId, ticketId, accountId, allocationId,
          index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, starvationMatchId, starvationServerId],
      );
    }

    assert.deepEqual(await recovery.recoverExpired(100), {
      examined: 100, recovered: 0, skipped: 0, inconsistent: 100,
    });
    assert.deepEqual(await recovery.recoverExpired(100), {
      examined: 6, recovered: 1, skipped: 0, inconsistent: 5,
    });
    const starvationState = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [starvationMatchId],
    );
    assert.deepEqual(starvationState.rows[0], {
      status: "failed",
      last_error_code: "allocation_window_expired",
    });

    // The low-ID row became expired behind the cursor. A newly inserted
    // expired row has an ID beyond the current sweep ceiling; it must not
    // prevent the scan from wrapping back to the older row.
    await pool.query(
      "UPDATE matchmaking_matches SET allocation_expires_at = clock_timestamp() - interval '1 second' " +
      "WHERE match_id = $1::uuid",
      [lateExpiryMatchId],
    );
    const postCeilingMatchId = randomUUID();
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'mutation-wars', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp())",
      [postCeilingMatchId, starvationServerId],
    );
    const wrappedSweep = await recovery.recoverExpired(1);
    assert.deepEqual(wrappedSweep, { examined: 1, recovered: 0, skipped: 0, inconsistent: 1 });
    const cursorAfterWrap = await pool.query<{ last_scan_id: string }>(
      "SELECT last_scan_id FROM expired_match_recovery_cursor WHERE singleton = TRUE",
    );
    const lateScanId = await pool.query<{ recovery_scan_id: string }>(
      "SELECT recovery_scan_id FROM matchmaking_matches WHERE match_id = $1::uuid",
      [lateExpiryMatchId],
    );
    assert.equal(cursorAfterWrap.rows[0]!.last_scan_id, lateScanId.rows[0]!.recovery_scan_id);

  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});

test("expired match recovery bounds its batch size", async () => {
  const pool = { query: async () => ({ rows: [{ count: "0" }] }) } as unknown as Pool;
  const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
  await assert.rejects(recovery.inspectExpired(0), /limit/);
  await assert.rejects(recovery.recoverExpired(1001), /limit/);
});
