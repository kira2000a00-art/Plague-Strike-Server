import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresExpiredMatchLeaseRecoveryStore } from "./postgres-expired-match-lease-recovery-store.js";
import { PostgresMatchLifecycleStore } from "./postgres-match-lifecycle-store.js";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";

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
    const heartbeatToken = "pszsrv_" + "A".repeat(43);
    const processCredential = "pszproc_" + "B".repeat(43);

    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7777, 10, 4, 'in_match', 4, " +
      "clock_timestamp() - interval '1 hour', $3, 1, $4)",
      [serverId, "provider-" + serverId, hash(heartbeatToken), hash(processCredential)],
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
      const accountId = "recovery-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "recovery-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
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

    const registry = new PostgresDedicatedServerRegistry(pool, new Uint8Array(32).fill(9));
    assert.equal(await registry.markStale({ staleAfterSeconds: 30, limit: 10 }), 1,
      "stale server sweep must offline the unresponsive process before match recovery");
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
    assert.deepEqual(server.rows[0], { status: "offline", current_players: 4 },
      "match lease recovery must not invent a zero-player report when the process heartbeat is stale");
    assert.equal(await registry.rotateAdmissionCredential(serverId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "Z".repeat(43),
    }), "busy", "process restart remains blocked until fresh authenticated telemetry confirms zero players");
    const zeroPlayerHeartbeat = await registry.heartbeat(heartbeatToken, processCredential, {
      processGeneration: 1,
      sequence: 5,
      status: "ready",
      currentPlayers: 0,
    });
    assert.deepEqual(zeroPlayerHeartbeat, {
      status: "accepted",
      serverInstanceId: serverId,
      serverStatus: "offline",
    }, "a fresh process report updates player telemetry without making the offline instance allocatable");
    const zeroPlayerServer = await pool.query<{ status: string; current_players: number }>(
      "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    assert.deepEqual(zeroPlayerServer.rows[0], { status: "offline", current_players: 0 });
    const rotated = await registry.rotateAdmissionCredential(serverId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "Z".repeat(43),
    });
    assert.equal(typeof rotated, "object");
    if (typeof rotated === "string") throw new Error("Expected process rotation after expired-match recovery.");
    assert.equal(rotated.processGeneration, 2,
      "after recovery has invalidated allocations and tickets, the stale process must be replaceable");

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
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'in_progress', " +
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
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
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
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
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
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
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
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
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
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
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
      "SELECT gen_random_uuid(), 'containment', 'europe', 'test-build', 'allocated', " +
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
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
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
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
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

    const secondBatchServerId = randomUUID();
    const secondBatchMatchId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 8207, 10, 0, 'offline', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [secondBatchServerId, "provider-" + secondBatchServerId,
        hash("pszsrv_" + randomUUID()), hash("pszproc_" + "M".repeat(43))],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes')",
      [secondBatchMatchId, secondBatchServerId],
    );
    for (let index = 0; index < 10; index += 1) {
      const accountId = "second-batch-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "second-batch-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "second-batch-request-" + index, secondBatchMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [secondBatchMatchId, ticketId, accountId, allocationId,
          index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, secondBatchMatchId, secondBatchServerId],
      );
    }

    assert.deepEqual(await recovery.recoverExpired(100), {
      examined: 100, recovered: 0, skipped: 0, inconsistent: 100,
    });
    assert.deepEqual(await recovery.recoverExpired(100), {
      examined: 7, recovered: 2, skipped: 0, inconsistent: 5,
    }, "one recovery batch must reconcile multiple simultaneously expired matches on distinct servers");
    const starvationState = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [starvationMatchId],
    );
    assert.deepEqual(starvationState.rows[0], {
      status: "failed",
      last_error_code: "allocation_window_expired",
    });
    const secondBatchState = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [secondBatchMatchId],
    );
    assert.deepEqual(secondBatchState.rows[0], {
      status: "failed",
      last_error_code: "allocation_window_expired",
    });
    const secondBatchAllocations = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM match_allocations " +
      "WHERE match_id = $1::text GROUP BY status",
      [secondBatchMatchId],
    );
    assert.deepEqual(secondBatchAllocations.rows, [{ status: "expired", count: 10 }]);
    const secondBatchTickets = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM matchmaking_tickets " +
      "WHERE ticket_id IN (SELECT ticket_id FROM matchmaking_match_players WHERE match_id = $1::uuid) " +
      "GROUP BY status",
      [secondBatchMatchId],
    );
    assert.deepEqual(secondBatchTickets.rows, [{ status: "expired", count: 10 }]);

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
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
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

    // Compete two maintenance invocations with a late server completion for
    // the same expired match. The per-match advisory lock must serialize all
    // three writers; expiry must win over a completion that arrives too late.
    const concurrentServerId = randomUUID();
    const concurrentMatchId = randomUUID();
    const concurrentHeartbeatToken = "pszsrv_" + "J".repeat(43);
    const concurrentProcessCredential = "pszproc_" + "K".repeat(43);
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7780, 10, 7, 'in_match', 8, " +
      "clock_timestamp(), $3, 1, $4)",
      [concurrentServerId, "provider-" + concurrentServerId,
        hash(concurrentHeartbeatToken), hash(concurrentProcessCredential)],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
      [concurrentMatchId, concurrentServerId],
    );
    for (let index = 0; index < 10; index += 1) {
      const accountId = "concurrent-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "concurrent-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "concurrent-request-" + index, concurrentMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [concurrentMatchId, ticketId, accountId, allocationId,
          index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, concurrentMatchId, concurrentServerId],
      );
    }

    // Keep this concurrency scenario deterministic with the persistent
    // recovery cursor: the target must be the only eligible expired match,
    // so both bounded invocations select it (the second after cursor wrap).
    await pool.query(
      "UPDATE matchmaking_matches SET status = 'failed', server_instance_id = NULL, " +
      "allocated_at = NULL, started_at = NULL, lease_expires_at = NULL, " +
      "last_error_code = 'test_fixture_isolated' " +
      "WHERE match_id <> $1::uuid AND status IN ('allocated', 'in_progress')",
      [concurrentMatchId],
    );

    const lifecycle = new PostgresMatchLifecycleStore(pool, 30);
    // Acquire the barrier before starting any contender, then wait until all
    // three transactions are blocked on this exact match advisory lock.
    const barrier = await admin.connect();
    let barrierOpen = false;
    let operations: readonly [
      Promise<Awaited<ReturnType<typeof recovery.recoverExpired>>>,
      Promise<Awaited<ReturnType<typeof recovery.recoverExpired>>>,
      Promise<Awaited<ReturnType<typeof lifecycle.recordLifecycleEvent>>>,
    ] | undefined;
    let recoveryA: Awaited<ReturnType<typeof recovery.recoverExpired>> | undefined;
    let recoveryB: Awaited<ReturnType<typeof recovery.recoverExpired>> | undefined;
    let lateCompletion: Awaited<ReturnType<typeof lifecycle.recordLifecycleEvent>> | undefined;
    let waitingTransactions = 0;
    try {
      await barrier.query("BEGIN");
      barrierOpen = true;
      await barrier.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["match:" + concurrentMatchId],
      );

      // Start only after the barrier owns the lock; otherwise one contender
      // could finish before the test begins observing lock contention.
      const competingOperations = [
        recovery.recoverExpired(10),
        recovery.recoverExpired(10),
        lifecycle.recordLifecycleEvent(concurrentHeartbeatToken, concurrentProcessCredential, {
          matchId: concurrentMatchId,
          event: "completed",
          outcome: "team_0_win",
          processGeneration: 1,
          sequence: 2,
        }),
      ] as const;
      operations = competingOperations;

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const waiting = await admin.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM pg_locks " +
          "WHERE locktype = 'advisory' AND NOT granted " +
          "AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
          "AND classid = ((hashtextextended($1, 0) >> 32) & 4294967295)::oid " +
          "AND objid = (hashtextextended($1, 0) & 4294967295)::oid AND objsubid = 1",
          ["match:" + concurrentMatchId],
        );
        waitingTransactions = waiting.rows[0]?.count ?? 0;
        if (waitingTransactions === 3) break;
        await admin.query("SELECT pg_sleep(0.01)");
      }

      await barrier.query("COMMIT");
      barrierOpen = false;
      [recoveryA, recoveryB, lateCompletion] = await Promise.all(competingOperations);
    } finally {
      if (barrierOpen) await barrier.query("ROLLBACK").catch(() => undefined);
      if (operations) await Promise.allSettled(operations);
      barrier.release();
    }
    assert.equal(
      waitingTransactions,
      3,
      "both recovery transactions and the late completion must be waiting on the held match advisory lock",
    );
    if (!recoveryA || !recoveryB || !lateCompletion) {
      throw new Error("The synchronized concurrency operations did not all return results.");
    }
    assert.equal(recoveryA.recovered + recoveryB.recovered, 1,
      "exactly one concurrent recovery invocation must perform the transition");
    assert.equal(recoveryA.examined + recoveryB.examined >= 1, true);
    assert.equal(recoveryA.examined + recoveryB.examined <= 2, true);
    assert.equal(recoveryA.skipped + recoveryB.skipped +
      recoveryA.recovered + recoveryB.recovered,
    recoveryA.examined + recoveryB.examined,
    "every selected candidate must be either recovered or skipped");
    assert.equal(recoveryA.inconsistent + recoveryB.inconsistent, 0);
    assert.ok(
      lateCompletion.status === "match_conflict" || lateCompletion.status === "server_not_ready",
      "a late completion must not manufacture a result after the lease expires",
    );

    const concurrentMatch = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [concurrentMatchId],
    );
    assert.deepEqual(concurrentMatch.rows[0], {
      status: "failed",
      last_error_code: "match_lease_expired",
    });
    const concurrentAllocations = await pool.query<{ status: string; count: number }>(
      "SELECT status, COUNT(*)::int AS count FROM match_allocations " +
      "WHERE match_id = $1::text GROUP BY status",
      [concurrentMatchId],
    );
    assert.deepEqual(concurrentAllocations.rows, [{ status: "expired", count: 10 }]);
    const concurrentTickets = await pool.query<{ status: string; match_id: string | null; count: number }>(
      "SELECT status, match_id, COUNT(*)::int AS count FROM matchmaking_tickets " +
      "WHERE ticket_id IN (SELECT ticket_id FROM matchmaking_match_players WHERE match_id = $1::uuid) " +
      "GROUP BY status, match_id",
      [concurrentMatchId],
    );
    assert.deepEqual(concurrentTickets.rows, [{ status: "expired", match_id: null, count: 10 }]);
    const concurrentServer = await pool.query<{ status: string; current_players: number }>(
      "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1::uuid",
      [concurrentServerId],
    );
    assert.deepEqual(concurrentServer.rows[0], { status: "offline", current_players: 7 });
    const concurrentResults = await pool.query(
      "SELECT 1 FROM matchmaking_match_results WHERE match_id = $1::uuid",
      [concurrentMatchId],
    );
    assert.equal(concurrentResults.rowCount, 0, "expired match recovery must not persist a fabricated outcome");

    // A new allocation attempt must not independently expire one row from an
    // expired-but-unreconciled active match roster. Recovery owns the atomic
    // ten-player transition; reallocation may proceed only after it commits.
    const retryServerId = randomUUID();
    const retryMatchId = randomUUID();
    const retryAccountId = "recovery-retry-account-0";
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7781, 10, 0, 'ready', 0, " +
      "clock_timestamp(), $3, 1, $4)",
      [retryServerId, "provider-" + retryServerId, hash("pszsrv_" + randomUUID()),
        hash("pszproc_" + randomUUID())],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
      [retryMatchId, retryServerId],
    );
    for (let index = 0; index < 10; index += 1) {
      const accountId = "recovery-retry-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "recovery-retry-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "recovery-retry-request-" + index, retryMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [retryMatchId, ticketId, accountId, allocationId, index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        [allocationId, accountId, retryMatchId, retryServerId],
      );
    }

    const allocationServerId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7782, 10, 0, 'ready', 0, " +
      "clock_timestamp(), $3, 1, $4)",
      [allocationServerId, "provider-" + allocationServerId, hash("pszsrv_" + randomUUID()),
        hash("pszproc_" + "P".repeat(43))],
    );

    const allocationStore = new PostgresMatchAllocationStore(pool, 30);
    const blockedReallocation = await allocationStore.createAllocation({
      accountId: retryAccountId,
      allocationRequestId: "recovery-retry-new-allocation",
      matchId: randomUUID(),
      serverInstanceId: allocationServerId,
      serverProcessGeneration: 1,
      expiresAtSeconds: Math.floor(Date.now() / 1000) + 120,
    });
    assert.deepEqual(blockedReallocation, { status: "allocation_conflict" },
      "reallocation must wait while the expired match still owns the account allocation");
    const preservedRoster = await pool.query<{ allocated: number; expired: number }>(
      "SELECT COUNT(*) FILTER (WHERE status = 'allocated')::int AS allocated, " +
      "COUNT(*) FILTER (WHERE status = 'expired')::int AS expired " +
      "FROM match_allocations WHERE match_id = $1::text",
      [retryMatchId],
    );
    assert.deepEqual(preservedRoster.rows[0], { allocated: 10, expired: 0 },
      "one player's retry must not partially mutate the ten-player match roster");

    // The formed-match batch allocator must also preserve the complete old roster.
    // It must not expire the stale account row independently while recovery owns
    // the still-active match, and must roll back without allocating any player.
    const batchMatchId = randomUUID();
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocation_pending', " +
      "clock_timestamp() + interval '15 minutes')",
      [batchMatchId],
    );
    const batchAccountIds = Array.from({ length: 10 }, (_, index) => "recovery-retry-account-" + index);
    const batchRequestIds = batchAccountIds.map((_, index) => "recovery-batch-allocation-" + index);
    for (let index = 0; index < 10; index += 1) {
      const ticketId = randomUUID();
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, batchAccountIds[index], "recovery-batch-ticket-" + index, batchMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [batchMatchId, ticketId, batchAccountIds[index], batchRequestIds[index],
          index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
    }
    const blockedBatch = await allocationStore.allocateMatch({
      matchId: batchMatchId,
      region: "europe",
      buildId: "test-build",
      accountIds: batchAccountIds,
      allocationRequestIds: batchRequestIds,
      expiresAtSeconds: Math.floor(Date.now() / 1000) + 120,
    });
    assert.deepEqual(blockedBatch, { status: "allocation_conflict" },
      "batch allocation must not take accounts from an expired-but-unrecovered active match");
    const batchState = await pool.query<{ status: string; server_instance_id: string | null }>(
      "SELECT status, server_instance_id FROM matchmaking_matches WHERE match_id = $1::uuid",
      [batchMatchId],
    );
    assert.deepEqual(batchState.rows[0], { status: "allocation_pending", server_instance_id: null },
      "a rejected batch must not transition its canonical match");
    const batchReservations = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1::text",
      [batchMatchId],
    );
    assert.equal(batchReservations.rows[0]?.count, 0,
      "a rejected batch must not leave partial player reservations");
    const batchServer = await pool.query<{ status: string }>(
      "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
      [allocationServerId],
    );
    assert.equal(batchServer.rows[0]?.status, "ready",
      "a rejected batch must not consume the candidate server");

    const retryRecovery = await recovery.recoverExpired(10);
    assert.ok(retryRecovery.recovered >= 1,
      "the expired match recovery worker must still be able to reconcile the complete roster");
    const retryMatchState = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [retryMatchId],
    );
    assert.deepEqual(retryMatchState.rows[0], { status: "failed", last_error_code: "match_lease_expired" });
    const allowedReallocation = await allocationStore.createAllocation({
      accountId: retryAccountId,
      allocationRequestId: "recovery-retry-new-allocation",
      matchId: randomUUID(),
      serverInstanceId: allocationServerId,
      serverProcessGeneration: 1,
      expiresAtSeconds: Math.floor(Date.now() / 1000) + 120,
    });
    assert.deepEqual(allowedReallocation, { status: "created" },
      "account reallocation must succeed after atomic match recovery");

  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});

test("batch allocation racing expired match recovery is serialized without partial roster ownership", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_recovery_batch_race_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    options: "-c search_path=" + schema,
  });
  try {
    for (const name of [
      "001_admission_store.sql", "002_reservation_allocation_request.sql",
      "004_match_allocations.sql", "013_session_rate_limits.sql",
      "014_dedicated_server_registry.sql", "015_idempotent_reservation_issuance.sql",
      "022_server_process_credentials.sql", "023_bind_admission_to_server_process_generation.sql",
      "025_server_registration_outbox.sql", "026_provider_provisioning_operations.sql",
      "027_server_process_bootstrap.sql", "028_matchmaking_tickets.sql",
      "029_matchmaking_match_formation.sql", "061_rename_matchmaking_playlist_to_containment.sql",
      "030_trusted_match_lifecycle_start_and_lease.sql",
      "031_trusted_match_completion_and_allocation_release.sql",
      "032_expired_match_recovery_scan_cursor.sql",
      "065_server_process_credential_rotations.sql",
      "066_expired_match_inspection_indexes.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const oldMatchId = randomUUID();
    const oldServerId = randomUUID();
    const newMatchId = randomUUID();
    const newServerId = randomUUID();
    const accountIds = Array.from({ length: 10 }, (_, index) => "recovery-batch-race-account-" + index);
    const oldHeartbeat = "pszsrv_" + "R".repeat(43);
    const oldCredential = "pszproc_" + "S".repeat(43);
    const newHeartbeat = "pszsrv_" + "T".repeat(43);
    const newCredential = "pszproc_" + "U".repeat(43);

    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7791, 10, 0, 'in_match', 1, " +
      "clock_timestamp() - interval '1 hour', $3, 1, $4), " +
      "($5::uuid, $6, 'europe', 'test-build', 7792, 10, 0, 'ready', 0, clock_timestamp(), $7, 1, $8)",
      [oldServerId, "provider-" + oldServerId, hash(oldHeartbeat), hash(oldCredential),
        newServerId, "provider-" + newServerId, hash(newHeartbeat), hash(newCredential)],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at, " +
      "started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew'), " +
      "($3::uuid, 'containment', 'europe', 'test-build', 'allocation_pending', " +
      "clock_timestamp() + interval '15 minutes', NULL, NULL, NULL, NULL, 0, NULL)",
      [oldMatchId, oldServerId, newMatchId],
    );

    const requestIds = accountIds.map((_, index) => "recovery-batch-race-new-" + index);
    for (let index = 0; index < 10; index += 1) {
      const oldTicket = randomUUID();
      const newTicket = randomUUID();
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes'), " +
        "($5::uuid, $2, $6, 'europe', 'containment', 'test-build', 'matched', $7, " +
        "clock_timestamp() + interval '20 minutes')",
        [oldTicket, accountIds[index], "recovery-batch-race-old-ticket-" + index, oldMatchId,
          newTicket, "recovery-batch-race-new-ticket-" + index, newMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6), ($7::uuid, $8::uuid, $3, $9, $5, $6)",
        [oldMatchId, oldTicket, accountIds[index], "recovery-batch-race-old-" + index,
          index < 5 ? 0 : 1, index < 5 ? index : index - 5,
          newMatchId, newTicket, requestIds[index]],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
        ["recovery-batch-race-old-" + index, accountIds[index], oldMatchId, oldServerId],
      );
    }

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    const allocator = new PostgresMatchAllocationStore(pool, 30);
    const [recoveryResult, allocationResult] = await Promise.all([
      recovery.recoverExpired(10),
      allocator.allocateMatch({
        matchId: newMatchId, region: "europe", buildId: "test-build",
        accountIds, allocationRequestIds: requestIds,
        expiresAtSeconds: Math.floor(Date.now() / 1000) + 120,
      }),
    ]);

    assert.ok(recoveryResult.recovered >= 1, "the expired owner match must be recovered");
    const oldState = await pool.query<{ status: string }>(
      "SELECT status FROM matchmaking_matches WHERE match_id = $1::uuid", [oldMatchId],
    );
    assert.equal(oldState.rows[0]?.status, "failed");
    const oldAllocations = await pool.query<{ allocated: number; expired: number }>(
      "SELECT COUNT(*) FILTER (WHERE status = 'allocated')::int AS allocated, " +
      "COUNT(*) FILTER (WHERE status = 'expired')::int AS expired " +
      "FROM match_allocations WHERE match_id = $1::text", [oldMatchId],
    );
    assert.deepEqual(oldAllocations.rows[0], { allocated: 0, expired: 10 });

    const newState = await pool.query<{ status: string; server_instance_id: string | null }>(
      "SELECT status, server_instance_id FROM matchmaking_matches WHERE match_id = $1::uuid", [newMatchId],
    );
    const newAllocations = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1::text AND status = 'allocated'",
      [newMatchId],
    );
    if (allocationResult.status === "allocated") {
      assert.equal(newState.rows[0]?.status, "allocated");
      assert.equal(newState.rows[0]?.server_instance_id, newServerId);
      assert.equal(newAllocations.rows[0]?.count, 10);
    } else {
      assert.equal(allocationResult.status, "allocation_conflict");
      assert.equal(newState.rows[0]?.status, "allocation_pending");
      assert.equal(newState.rows[0]?.server_instance_id, null);
      assert.equal(newAllocations.rows[0]?.count, 0);
    }
    const accountOwnership = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM match_allocations " +
      "WHERE account_id = ANY($1::text[]) AND status = 'allocated'", [accountIds],
    );
    assert.equal(accountOwnership.rows[0]?.count, allocationResult.status === "allocated" ? 10 : 0,
      "each account must have either one complete new allocation or no active allocation");
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});

test("concurrent recovery workers reconcile one expired match exactly once", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_concurrent_recovery_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 6,
    options: "-c search_path=" + schema,
  });
  try {
    for (const name of [
      "001_admission_store.sql", "002_reservation_allocation_request.sql",
      "004_match_allocations.sql", "013_session_rate_limits.sql",
      "014_dedicated_server_registry.sql", "015_idempotent_reservation_issuance.sql",
      "022_server_process_credentials.sql", "023_bind_admission_to_server_process_generation.sql",
      "025_server_registration_outbox.sql", "026_provider_provisioning_operations.sql",
      "027_server_process_bootstrap.sql", "028_matchmaking_tickets.sql",
      "029_matchmaking_match_formation.sql", "061_rename_matchmaking_playlist_to_containment.sql",
      "030_trusted_match_lifecycle_start_and_lease.sql",
      "031_trusted_match_completion_and_allocation_release.sql",
      "032_expired_match_recovery_scan_cursor.sql",
      "065_server_process_credential_rotations.sql",
      "066_expired_match_inspection_indexes.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const serverId = randomUUID();
    const matchId = randomUUID();
    const heartbeatToken = "pszsrv_" + "V".repeat(43);
    const processCredential = "pszproc_" + "W".repeat(43);
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7793, 10, 0, 'in_match', 1, " +
      "clock_timestamp() - interval '1 hour', $3, 1, $4)",
      [serverId, "provider-" + serverId, hash(heartbeatToken), hash(processCredential)],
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
      const accountId = "concurrent-recovery-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "concurrent-recovery-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "concurrent-recovery-ticket-" + index, matchId],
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
    const [first, second] = await Promise.all([
      recovery.recoverExpired(1),
      recovery.recoverExpired(1),
    ]);
    assert.equal(first.recovered + second.recovered, 1,
      "only one worker may commit recovery for the same match");
    assert.ok(first.examined + second.examined >= 1);
    assert.equal(first.recovered + second.recovered + first.skipped + second.skipped, first.examined + second.examined,
      "every claimed candidate must have one accounted outcome");

    const finalMatch = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(finalMatch.rows[0], { status: "failed", last_error_code: "match_lease_expired" });
    const finalAllocations = await pool.query<{ allocated: number; expired: number }>(
      "SELECT COUNT(*) FILTER (WHERE status = 'allocated')::int AS allocated, " +
      "COUNT(*) FILTER (WHERE status = 'expired')::int AS expired " +
      "FROM match_allocations WHERE match_id = $1::text",
      [matchId],
    );
    assert.deepEqual(finalAllocations.rows[0], { allocated: 0, expired: 10 });
    const finalTickets = await pool.query<{ matched: number; expired: number }>(
      "SELECT COUNT(*) FILTER (WHERE status = 'matched')::int AS matched, " +
      "COUNT(*) FILTER (WHERE status = 'expired')::int AS expired " +
      "FROM matchmaking_tickets WHERE match_id IS NULL OR match_id = $1::text",
      [matchId],
    );
    assert.deepEqual(finalTickets.rows[0], { matched: 0, expired: 10 });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});

test("expired lease recovery racing a late completion never records an untrusted result", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_completion_recovery_race_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 6,
    options: "-c search_path=" + schema,
  });
  try {
    for (const name of [
      "001_admission_store.sql", "002_reservation_allocation_request.sql",
      "004_match_allocations.sql", "013_session_rate_limits.sql",
      "014_dedicated_server_registry.sql", "015_idempotent_reservation_issuance.sql",
      "022_server_process_credentials.sql", "023_bind_admission_to_server_process_generation.sql",
      "025_server_registration_outbox.sql", "026_provider_provisioning_operations.sql",
      "027_server_process_bootstrap.sql", "028_matchmaking_tickets.sql",
      "029_matchmaking_match_formation.sql", "061_rename_matchmaking_playlist_to_containment.sql",
      "030_trusted_match_lifecycle_start_and_lease.sql",
      "031_trusted_match_completion_and_allocation_release.sql",
      "032_expired_match_recovery_scan_cursor.sql",
      "065_server_process_credential_rotations.sql",
      "066_expired_match_inspection_indexes.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const serverId = randomUUID();
    const matchId = randomUUID();
    const heartbeatToken = "pszsrv_" + "X".repeat(43);
    const processCredential = "pszproc_" + "Y".repeat(43);
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7794, 10, 0, 'in_match', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [serverId, "provider-" + serverId, hash(heartbeatToken), hash(processCredential)],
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
      const accountId = "completion-recovery-race-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "completion-recovery-race-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "completion-recovery-race-ticket-" + index, matchId],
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
    const lifecycle = new PostgresMatchLifecycleStore(pool, 60);
    const [recoveryResult, completionResult] = await Promise.all([
      recovery.recoverExpired(1),
      lifecycle.recordLifecycleEvent(heartbeatToken, processCredential, {
        matchId, event: "completed", outcome: "team_0_win", processGeneration: 1, sequence: 2,
      }),
    ]);

    assert.equal(recoveryResult.recovered, 1, "the expired match must be recovered");
    assert.ok(["match_conflict", "server_not_ready"].includes(completionResult.status),
      "late completion must be rejected regardless of which transaction obtains the match lock first");
    const match = await pool.query<{ status: string; last_error_code: string | null }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(match.rows[0], { status: "failed", last_error_code: "match_lease_expired" });
    const results = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM matchmaking_match_results WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(results.rows[0]?.count, 0, "an expired lease must never produce a trusted match result");
    const allocations = await pool.query<{ allocated: number; expired: number }>(
      "SELECT COUNT(*) FILTER (WHERE status = 'allocated')::int AS allocated, " +
      "COUNT(*) FILTER (WHERE status = 'expired')::int AS expired " +
      "FROM match_allocations WHERE match_id = $1::text",
      [matchId],
    );
    assert.deepEqual(allocations.rows[0], { allocated: 0, expired: 10 });
    const tickets = await pool.query<{ matched: number; expired: number }>(
      "SELECT COUNT(*) FILTER (WHERE status = 'matched')::int AS matched, " +
      "COUNT(*) FILTER (WHERE status = 'expired')::int AS expired " +
      "FROM matchmaking_tickets WHERE match_id IS NULL OR match_id = $1::text",
      [matchId],
    );
    assert.deepEqual(tickets.rows[0], { matched: 0, expired: 10 });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});

test("expired match inspection uses separate bounded expiry scans", async () => {
  let inspectedSql = "";
  const pool = {
    query: async (sql: string) => {
      inspectedSql = sql;
      return { rows: [{ count: "2" }] };
    },
  } as unknown as Pool;
  const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);

  assert.equal(await recovery.inspectExpired(5), 2);
  assert.match(inspectedSql, /status = 'in_progress' AND lease_expires_at <= clock_timestamp\(\)/);
  assert.match(inspectedSql, /ORDER BY lease_expires_at, match_id LIMIT \$1/);
  assert.match(inspectedSql, /status = 'allocated' AND allocation_expires_at <= clock_timestamp\(\)/);
  assert.match(inspectedSql, /ORDER BY allocation_expires_at, match_id LIMIT \$1/);
  assert.match(inspectedSql, /ORDER BY expires_at, match_id LIMIT \$1/);
});

test("expired match recovery bounds its batch size", async () => {
  const pool = { query: async () => ({ rows: [{ count: "0" }] }) } as unknown as Pool;
  const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
  await assert.rejects(recovery.inspectExpired(0), /limit/);
  await assert.rejects(recovery.recoverExpired(1001), /limit/);
});


test("expired match recovery revisits a claimed batch after a per-match transaction fails", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_expired_recovery_retry_" + randomUUID().replaceAll("-", "");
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

    const serverId = randomUUID();
    const matchId = randomUUID();
    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 8300, 10, 0, 'offline', 1, " +
      "clock_timestamp(), $3, 1, $4)",
      [serverId, "provider-retry-" + serverId, hash("pszsrv_" + "R".repeat(43)), hash("pszproc_" + "S".repeat(43))],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes')",
      [matchId, serverId],
    );

    for (let index = 0; index < 10; index += 1) {
      const accountId = "recovery-retry-account-" + index;
      const ticketId = randomUUID();
      const allocationId = "recovery-retry-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "recovery-retry-request-" + index, matchId],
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

    await pool.query(
      "CREATE FUNCTION reject_recovery_allocation_update() RETURNS trigger LANGUAGE plpgsql AS $$ " +
      "BEGIN RAISE EXCEPTION 'injected transient recovery write failure'; END $$",
    );
    await pool.query(
      "CREATE TRIGGER reject_recovery_allocation_update BEFORE UPDATE ON match_allocations " +
      "FOR EACH ROW WHEN (NEW.status = 'expired') EXECUTE FUNCTION reject_recovery_allocation_update()",
    );

    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    await assert.rejects(
      recovery.recoverExpired(1),
      /injected transient recovery write failure/,
      "the first claimed page should surface the injected database failure",
    );

    const unchanged = await pool.query<{
      match_status: string; allocated: number; matched_tickets: number; expired_tickets: number;
    }>(
      "SELECT match.status AS match_status, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = $1::text AND status = 'allocated') AS allocated, " +
      "(SELECT COUNT(*)::int FROM matchmaking_tickets WHERE match_id = $1::text AND status = 'matched') AS matched_tickets, " +
      "(SELECT COUNT(*)::int FROM matchmaking_tickets WHERE match_id IS NULL AND account_id LIKE 'recovery-retry-account-%' " +
      "AND status = 'expired') AS expired_tickets " +
      "FROM matchmaking_matches AS match WHERE match.match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(unchanged.rows[0], {
      match_status: "allocated",
      allocated: 10,
      matched_tickets: 10,
      expired_tickets: 0,
    }, "the failed per-match transaction must not leave partial state changes");

    await pool.query("DROP TRIGGER reject_recovery_allocation_update ON match_allocations");
    await pool.query("DROP FUNCTION reject_recovery_allocation_update()");

    const retried = await recovery.recoverExpired(1);
    assert.deepEqual(retried, {
      examined: 1, recovered: 1, skipped: 0, inconsistent: 0,
    }, "a later cursor sweep must revisit the previously claimed candidate");
    const finalState = await pool.query<{ status: string; last_error_code: string | null }>(
      "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(finalState.rows[0], {
      status: "failed",
      last_error_code: "allocation_window_expired",
    });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});


test("recovery store discards clients when rollback fails", async () => {
  const operationError = new Error("injected recovery operation failure");
  const rollbackError = new Error("injected rollback failure");

  async function exercise(
    invoke: (recovery: PostgresExpiredMatchLeaseRecoveryStore) => Promise<unknown>,
    query: (sql: string) => Promise<{ rowCount: number | null; rows: unknown[] }>,
  ): Promise<void> {
    let releasedWith: Error | undefined;
    const client = {
      query: async (sql: string | { text: string }) => query(typeof sql === "string" ? sql : sql.text),
      release: (error?: Error) => { releasedWith = error; },
    };
    const pool = {
      connect: async () => client,
      query: async () => ({ rowCount: 0, rows: [] }),
    } as unknown as Pool;
    const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
    await assert.rejects(
      invoke(recovery),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.cause, operationError);
        assert.deepEqual(error.errors, [operationError, rollbackError]);
        return true;
      },
    );
    assert.equal(releasedWith, rollbackError,
      "a connection whose rollback failed must be discarded from the pool");
  }

  await exercise(
    recovery => (recovery as unknown as {
      claimExpiredCandidates(limit: number): Promise<unknown>;
    }).claimExpiredCandidates(1),
    async sql => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      if (sql.includes("pg_advisory_xact_lock")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in global cursor rollback test: " + sql);
    },
  );

  await exercise(
    recovery => (recovery as unknown as {
      claimExpiredShardCandidates(lease: unknown, limit: number): Promise<unknown>;
    }).claimExpiredShardCandidates({
      shardId: 0,
      ownerId: "00000000-0000-4000-8000-000000000001",
      ownershipEpoch: "1",
      leaseExpiresAt: new Date(Date.now() + 60_000),
    }, 1),
    async sql => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      if (sql.includes("expired_match_recovery_shard_ownership")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in shard cursor rollback test: " + sql);
    },
  );

  await exercise(
    recovery => (recovery as unknown as {
      recoverOne(matchId: string, serverId: string): Promise<unknown>;
    }).recoverOne(
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
    ),
    async sql => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      if (sql.includes("pg_advisory_xact_lock")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in per-match rollback test: " + sql);
    },
  );
});

test("recovery expected-result rollback failure is attempted once and discards the client", async () => {
  const rollbackError = new Error("injected expected-result rollback failure");
  let rollbackAttempts = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string | { text: string }) => {
      const statement = typeof sql === "string" ? sql : sql.text;
      if (statement === "BEGIN") return { rowCount: null, rows: [] };
      if (statement.includes("pg_advisory_xact_lock")) return { rowCount: null, rows: [] };
      if (statement.includes("FROM server_instances")) return { rowCount: 0, rows: [] };
      if (statement === "ROLLBACK") {
        rollbackAttempts += 1;
        throw rollbackError;
      }
      throw new Error("Unexpected SQL in expected-result rollback test: " + statement);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const recovery = new PostgresExpiredMatchLeaseRecoveryStore(pool);
  await assert.rejects(
    (recovery as unknown as {
      recoverOne(matchId: string, serverId: string): Promise<unknown>;
    }).recoverOne(
      "00000000-0000-4000-8000-000000000004",
      "00000000-0000-4000-8000-000000000005",
    ),
    /injected expected-result rollback failure/,
  );
  assert.equal(rollbackAttempts, 1, "a failed expected-result rollback must not be retried");
  assert.equal(releasedWith, rollbackError);
});
