import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchLifecycleStore } from "./postgres-match-lifecycle-store.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { createDedicatedServerMatchLifecycleHttpHandler } from "./dedicated-server-match-lifecycle-http-handler.js";

const databaseUrl = process.env.DATABASE_URL;
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

test("PostgreSQL match lifecycle starts and renews all ten player leases atomically", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_match_lifecycle_test_" + randomUUID().replaceAll("-", "");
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
      "024_idempotent_server_registration.sql",
      "025_server_registration_outbox.sql",
      "026_provider_provisioning_operations.sql",
      "027_server_process_bootstrap.sql",
      "023_bind_admission_to_server_process_generation.sql",
      "028_matchmaking_tickets.sql",
      "029_matchmaking_match_formation.sql",
      "061_rename_matchmaking_playlist_to_containment.sql",
      "030_trusted_match_lifecycle_start_and_lease.sql",
      "031_trusted_match_completion_and_allocation_release.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const store = new PostgresMatchLifecycleStore(pool, 30);
    const serverId = randomUUID();
    const matchId = randomUUID();
    const heartbeatToken = "pszsrv_" + "A".repeat(43);
    const processCredential = "pszproc_" + "B".repeat(43);

    await pool.query(
      "INSERT INTO server_instances " +
      "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
      "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation, admission_credential_hash) " +
      "VALUES ($1::uuid, $2, 'europe', 'test-build', 7777, 10, 0, 'allocated', 0, " +
      "clock_timestamp(), $3, 1, $4)",
      [serverId, "provider-" + serverId, hash(heartbeatToken), hash(processCredential)],
    );

    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() + interval '15 minutes', $2::uuid, clock_timestamp())",
      [matchId, serverId],
    );

    const accounts = Array.from({ length: 10 }, (_, index) => "account-" + index);
    for (let index = 0; index < accounts.length; index += 1) {
      const ticketId = randomUUID();
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accounts[index], "request-" + index, matchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [matchId, ticketId, accounts[index], "allocation-" + index,
          index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4, 1, 'allocated', clock_timestamp() + interval '60 seconds')",
        ["allocation-" + index, accounts[index], matchId, serverId],
      );
    }

    await pool.query(
      "INSERT INTO admission_reservations " +
      "(reservation_id, allocation_request_id, account_id, match_id, server_instance_id, " +
      "server_process_generation, expires_at, issuance_fingerprint, protected_grant_token) " +
      "VALUES ('reservation-pending-match-end', 'allocation-0', 'account-0', $1, $2, 1, " +
      "clock_timestamp() + interval '60 seconds', $3, 'encrypted-grant-placeholder')",
      [matchId, serverId, "c".repeat(64)],
    );

    const started = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "started", processGeneration: 1, sequence: 0,
    });
    assert.equal(started.status, "accepted");
    if (started.status !== "accepted") throw new Error("Expected match start to be accepted.");
    assert.equal(started.event, "started");
    assert.equal(started.idempotent, false);

    const matchState = await pool.query<{ status: string; lifecycle_sequence: string }>(
      "SELECT status, lifecycle_sequence FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(matchState.rows[0]?.status, "in_progress");
    assert.equal(matchState.rows[0]?.lifecycle_sequence, "0");

    const serverState = await pool.query<{ status: string }>(
      "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    assert.equal(serverState.rows[0]?.status, "in_match");

    const afterStart = await pool.query<{ allocation_count: number; earliest_expiry: Date }>(
      "SELECT COUNT(*)::int AS allocation_count, MIN(expires_at) AS earliest_expiry " +
      "FROM match_allocations WHERE match_id = $1 AND status = 'allocated'",
      [matchId],
    );
    assert.equal(afterStart.rows[0]?.allocation_count, 10);
    assert.ok(afterStart.rows[0]!.earliest_expiry.getTime() > Date.now() + 90_000);

    // Model a lost HTTP response after the store has committed: retry the exact
    // command and prove that the committed lease and sequence are unchanged.
    const startedLeaseBeforeRetry = await pool.query<{ account_id: string; expires_at: Date }>(
      "SELECT account_id, expires_at FROM match_allocations " +
      "WHERE match_id = $1 AND status = 'allocated' ORDER BY account_id",
      [matchId],
    );
    const retry = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "started", processGeneration: 1, sequence: 0,
    });
    assert.equal(retry.status, "accepted");
    if (retry.status === "accepted") {
      assert.equal(retry.event, "started");
      assert.equal(retry.idempotent, true);
    }
    const startedLeaseAfterRetry = await pool.query<{ account_id: string; expires_at: Date }>(
      "SELECT account_id, expires_at FROM match_allocations " +
      "WHERE match_id = $1 AND status = 'allocated' ORDER BY account_id",
      [matchId],
    );
    assert.deepEqual(startedLeaseAfterRetry.rows, startedLeaseBeforeRetry.rows,
      "an exact start retry must not extend or otherwise mutate committed player leases");
    const startedSequenceAfterRetry = await pool.query<{ lifecycle_sequence: string }>(
      "SELECT lifecycle_sequence FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(startedSequenceAfterRetry.rows[0]?.lifecycle_sequence, "0");

    const renewed = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "renew", processGeneration: 1, sequence: 1,
    });
    assert.equal(renewed.status, "accepted");
    if (renewed.status === "accepted") {
      assert.equal(renewed.event, "renewed");
      assert.equal(renewed.idempotent, false);
    }

    // Repeat the exact renewal after commit and verify it is observational only.
    const renewedLeaseBeforeRetry = await pool.query<{ account_id: string; expires_at: Date }>(
      "SELECT account_id, expires_at FROM match_allocations " +
      "WHERE match_id = $1 AND status = 'allocated' ORDER BY account_id",
      [matchId],
    );
    const renewRetry = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "renew", processGeneration: 1, sequence: 1,
    });
    assert.equal(renewRetry.status, "accepted");
    if (renewRetry.status === "accepted") {
      assert.equal(renewRetry.idempotent, true);
      assert.equal(renewRetry.event, "renewed");
      assert.equal(renewRetry.leaseExpiresAt, renewedLeaseBeforeRetry.rows[0]?.expires_at.toISOString());
    }
    const renewedLeaseAfterRetry = await pool.query<{ account_id: string; expires_at: Date }>(
      "SELECT account_id, expires_at FROM match_allocations " +
      "WHERE match_id = $1 AND status = 'allocated' ORDER BY account_id",
      [matchId],
    );
    assert.deepEqual(renewedLeaseAfterRetry.rows, renewedLeaseBeforeRetry.rows,
      "an exact renew retry must not extend the committed lease a second time");
    const renewedSequenceAfterRetry = await pool.query<{ lifecycle_sequence: string }>(
      "SELECT lifecycle_sequence FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(renewedSequenceAfterRetry.rows[0]?.lifecycle_sequence, "1");

    // Two concurrent renewals must serialize on the match lock. The lower
    // sequence may commit first (both accepted), or the higher sequence may
    // commit first (the lower request is then rejected as a replay). In either
    // ordering, the persisted sequence must be the maximum accepted sequence.
    const concurrentRenewals = await Promise.all([
      store.recordLifecycleEvent(heartbeatToken, processCredential, {
        matchId, event: "renew", processGeneration: 1, sequence: 2,
      }),
      store.recordLifecycleEvent(heartbeatToken, processCredential, {
        matchId, event: "renew", processGeneration: 1, sequence: 3,
      }),
    ]);
    assert.ok(concurrentRenewals.every((result) =>
      result.status === "accepted" || result.status === "replayed"));
    assert.equal(concurrentRenewals.filter((result) => result.status === "accepted").length +
      concurrentRenewals.filter((result) => result.status === "replayed").length, 2);
    const concurrentRenewalState = await pool.query<{
      status: string; lifecycle_sequence: string; active_allocations: number;
    }>(
      "SELECT match.status, match.lifecycle_sequence, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match.match_id::text " +
      "AND status = 'allocated' AND expires_at > clock_timestamp()) AS active_allocations " +
      "FROM matchmaking_matches AS match WHERE match.match_id = $1::uuid",
      [matchId],
    );
    assert.equal(concurrentRenewalState.rows[0]?.status, "in_progress");
    assert.equal(concurrentRenewalState.rows[0]?.lifecycle_sequence, "3");
    assert.equal(concurrentRenewalState.rows[0]?.active_allocations, 10);

    const replay = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "renew", processGeneration: 1, sequence: 0,
    });
    assert.deepEqual(replay, { status: "replayed" });

    const stale = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "renew", processGeneration: 2, sequence: 2,
    });
    assert.deepEqual(stale, { status: "stale_process" });

    const stateAfterStaleProcess = await pool.query<{
      status: string; lifecycle_sequence: string; active_allocations: number;
    }>(
      "SELECT match.status, match.lifecycle_sequence, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match.match_id::text " +
      "AND status = 'allocated' AND expires_at > clock_timestamp()) AS active_allocations " +
      "FROM matchmaking_matches AS match WHERE match.match_id = $1::uuid",
      [matchId],
    );
    assert.equal(stateAfterStaleProcess.rows[0]?.status, "in_progress");
    assert.equal(stateAfterStaleProcess.rows[0]?.lifecycle_sequence, "3");
    assert.equal(stateAfterStaleProcess.rows[0]?.active_allocations, 10,
      "a stale process generation must not mutate the match or its player leases");

    // Expired player-allocation leases must not be revived by a late renewal.
    // The match-level lease mirrors this allocation lease; both are expired here.
    // Restore the rows afterward so completion checks can run against a valid match.
    await pool.query(
      "UPDATE match_allocations SET expires_at = clock_timestamp() - interval '1 second' " +
      "WHERE match_id = $1 AND status = 'allocated'",
      [matchId],
    );
    await pool.query(
      "UPDATE matchmaking_matches SET lease_expires_at = clock_timestamp() - interval '1 second' " +
      "WHERE match_id = $1::uuid",
      [matchId],
    );
    const lateRenewal = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "renew", processGeneration: 1, sequence: 4,
    });
    assert.deepEqual(lateRenewal, { status: "match_conflict" },
      "expired player-allocation leases must not be resurrected by a late lifecycle renewal");

    await pool.query(
      "UPDATE match_allocations SET expires_at = clock_timestamp() + interval '120 seconds' " +
      "WHERE match_id = $1 AND status = 'allocated'",
      [matchId],
    );
    await pool.query(
      "UPDATE matchmaking_matches SET lease_expires_at = clock_timestamp() + interval '120 seconds' " +
      "WHERE match_id = $1::uuid",
      [matchId],
    );

    // Simulate the HTTP acknowledgement being lost after PostgreSQL COMMIT.
    // The first request commits completion but the adapter throws before the
    // handler can return 200; the exact retry must be accepted idempotently.
    let loseNextAcknowledgement = true;
    const lifecycleHandler = createDedicatedServerMatchLifecycleHttpHandler({
      store: {
        async recordLifecycleEvent(token, credential, command) {
          const result = await store.recordLifecycleEvent(token, credential, command);
          if (loseNextAcknowledgement) {
            loseNextAcknowledgement = false;
            throw new Error("simulated lost acknowledgement after PostgreSQL commit");
          }
          return result;
        },
      },
    });
    const completionRequest = () => new Request("http://localhost/internal/matches/lifecycle", {
      method: "POST",
      headers: {
        authorization: "Bearer " + heartbeatToken,
        "content-type": "application/json",
        "x-psz-process-credential": processCredential,
      },
      body: JSON.stringify({
        matchId, event: "completed", outcome: "team_0_win", processGeneration: 1, sequence: 4,
      }),
    });
    const lostAcknowledgement = await lifecycleHandler(completionRequest());
    assert.equal(lostAcknowledgement.status, 503);
    assert.deepEqual(await lostAcknowledgement.json(), { error: "MATCH_LIFECYCLE_UNAVAILABLE" });
    const recoveredAcknowledgement = await lifecycleHandler(completionRequest());
    assert.equal(recoveredAcknowledgement.status, 200);
    assert.deepEqual(await recoveredAcknowledgement.json(), {
      status: "completed", matchId, outcome: "team_0_win", idempotent: true,
    });

    const completedState = await pool.query<{ status: string; completed_at: Date; lease_expires_at: Date | null }>(
      "SELECT status, completed_at, lease_expires_at FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(completedState.rows[0]?.status, "completed");
    assert.ok(completedState.rows[0]?.completed_at instanceof Date);
    assert.equal(completedState.rows[0]?.lease_expires_at, null);

    const releasedAllocations = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1 AND status = 'released'",
      [matchId],
    );
    assert.equal(releasedAllocations.rows[0]?.count, 10);

    const persistedResult = await pool.query<{ outcome: string; lifecycle_sequence: string }>(
      "SELECT outcome, lifecycle_sequence FROM matchmaking_match_results WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(persistedResult.rows[0], { outcome: "team_0_win", lifecycle_sequence: "4" });

    const cancelledReservation = await pool.query<{ status: string; protected_grant_token: string | null }>(
      "SELECT status, protected_grant_token FROM admission_reservations " +
      "WHERE reservation_id = 'reservation-pending-match-end'",
    );
    assert.deepEqual(cancelledReservation.rows[0], {
      status: "cancelled", protected_grant_token: null,
    }, "completion must invalidate every unredeemed grant before the server can be reused");

    const allocatedServer = await pool.query<{ status: string }>(
      "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    assert.equal(allocatedServer.rows[0]?.status, "allocated",
      "completion must wait for a post-completion heartbeat before making the server reusable");

    const registry = new PostgresDedicatedServerRegistry(pool);
    const idleHeartbeat = await registry.heartbeat(heartbeatToken, processCredential, {
      processGeneration: 1, sequence: 1, status: "ready", currentPlayers: 0,
    });
    assert.deepEqual(idleHeartbeat, {
      status: "accepted", serverInstanceId: serverId, serverStatus: "ready",
    });
    const reusableServer = await pool.query<{ status: string }>(
      "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    assert.equal(reusableServer.rows[0]?.status, "ready");

    // A new, higher-sequence renewal after completion must not reopen the match,
    // even after the server has sent its post-completion ready heartbeat.
    const postCompletionRenewal = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "renew", processGeneration: 1, sequence: 5,
    });
    assert.deepEqual(postCompletionRenewal, { status: "match_conflict" });
    const stillCompleted = await pool.query<{ status: string; lifecycle_sequence: string; lease_expires_at: Date | null }>(
      "SELECT status, lifecycle_sequence, lease_expires_at FROM matchmaking_matches WHERE match_id = $1::uuid",
      [matchId],
    );
    assert.equal(stillCompleted.rows[0]?.status, "completed");
    assert.equal(stillCompleted.rows[0]?.lifecycle_sequence, "4");
    assert.equal(stillCompleted.rows[0]?.lease_expires_at, null);

    // Completion retry must not repeat allocation release or alter the stored result.
    const completionRetry = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "completed", outcome: "team_0_win", processGeneration: 1, sequence: 4,
    });
    assert.deepEqual(completionRetry, {
      status: "accepted", event: "completed", outcome: "team_0_win", idempotent: true,
    });
    const completionStateAfterRetry = await pool.query<{
      status: string; lifecycle_sequence: string; outcome: string;
      released_count: number; total_count: number;
    }>(
      "SELECT match.status, match.lifecycle_sequence, result.outcome, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match.match_id::text AND status = 'released') AS released_count, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match.match_id::text) AS total_count " +
      "FROM matchmaking_matches AS match JOIN matchmaking_match_results AS result USING (match_id) " +
      "WHERE match.match_id = $1::uuid",
      [matchId],
    );
    assert.deepEqual(completionStateAfterRetry.rows[0], {
      status: "completed", lifecycle_sequence: "4", outcome: "team_0_win",
      released_count: 10, total_count: 10,
    });

    const conflictingCompletion = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId, event: "completed", outcome: "team_1_win", processGeneration: 1, sequence: 4,
    });
    assert.deepEqual(conflictingCompletion, { status: "match_conflict" });

    // A draining instance may finish its already allocated match, but completion
    // must not make it reusable; it remains eligible for controlled termination.
    const drainingMatchId = randomUUID();
    await pool.query(
      "UPDATE server_instances SET status = 'allocated' WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
      "clock_timestamp() + interval '15 minutes', $2::uuid, clock_timestamp())",
      [drainingMatchId, serverId],
    );
    for (let index = 0; index < 10; index += 1) {
      const ticketId = randomUUID();
      const accountId = "draining-account-" + index;
      const requestId = "draining-allocation-" + index;
      await pool.query(
        "INSERT INTO matchmaking_tickets " +
        "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'test-build', 'matched', $4, " +
        "clock_timestamp() + interval '20 minutes')",
        [ticketId, accountId, "draining-request-" + index, drainingMatchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players " +
        "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
        [drainingMatchId, ticketId, accountId, requestId,
          index < 5 ? 0 : 1, index < 5 ? index : index - 5],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
        "VALUES ($1, $2, $3, $4, 1, 'allocated', clock_timestamp() + interval '60 seconds')",
        [requestId, accountId, drainingMatchId, serverId],
      );
    }
    const drainingStart = await store.recordLifecycleEvent(heartbeatToken, processCredential, {
      matchId: drainingMatchId, event: "started", processGeneration: 1, sequence: 0,
    });
    assert.equal(drainingStart.status, "accepted");
    assert.equal(await registry.markDraining(serverId), "draining");

    // Race a renewal against completion. The match lock must serialize them:
    // renewal may commit first, or completion may win and make the older
    // renewal a replay. Completion must succeed in either ordering.
    const [drainingRenewal, drainingCompletion] = await Promise.all([
      store.recordLifecycleEvent(heartbeatToken, processCredential, {
        matchId: drainingMatchId, event: "renew", processGeneration: 1, sequence: 1,
      }),
      store.recordLifecycleEvent(heartbeatToken, processCredential, {
        matchId: drainingMatchId, event: "completed", outcome: "team_1_win",
        processGeneration: 1, sequence: 2,
      }),
    ]);
    assert.ok(drainingRenewal.status === "accepted" || drainingRenewal.status === "replayed");
    assert.deepEqual(drainingCompletion, {
      status: "accepted", event: "completed", outcome: "team_1_win", idempotent: false,
    });
    const drainingMatchState = await pool.query<{
      status: string; lifecycle_sequence: string; released_allocations: number;
    }>(
      "SELECT match.status, match.lifecycle_sequence, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match.match_id::text " +
      "AND status = 'released') AS released_allocations " +
      "FROM matchmaking_matches AS match WHERE match.match_id = $1::uuid",
      [drainingMatchId],
    );
    assert.deepEqual(drainingMatchState.rows[0], {
      status: "completed", lifecycle_sequence: "2", released_allocations: 10,
    });
    const drainingServer = await pool.query<{ status: string }>(
      "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    assert.equal(drainingServer.rows[0]?.status, "draining",
      "match completion must not return a draining server to the ready pool");
    const drainingAllocations = await pool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM match_allocations " +
      "WHERE match_id = $1 AND status = 'released'",
      [drainingMatchId],
    );
    assert.equal(drainingAllocations.rows[0]?.count, 10);

    // Rotate the server credential after all matches have completed. The
    // previous credential must no longer resolve the server, and the new
    // credential paired with the old process generation must be rejected.
    await pool.query(
      "UPDATE server_instances SET status = 'offline', current_players = 0 " +
      "WHERE server_instance_id = $1::uuid",
      [serverId],
    );
    const rotatedProcessCredential = "pszproc_" + "C".repeat(43);
    const rotated = await registry.rotateAdmissionCredential(serverId, {
      expectedProcessGeneration: 1,
      admissionCredential: rotatedProcessCredential,
    });
    assert.deepEqual(rotated, {
      serverInstanceId: serverId,
      admissionCredential: rotatedProcessCredential,
      processGeneration: 2,
    });

    const oldCredentialLifecycle = await store.recordLifecycleEvent(
      heartbeatToken, processCredential, {
        matchId, event: "renew", processGeneration: 1, sequence: 6,
      },
    );
    assert.deepEqual(oldCredentialLifecycle, { status: "server_not_found" });

    const staleGenerationLifecycle = await store.recordLifecycleEvent(
      heartbeatToken, rotatedProcessCredential, {
        matchId, event: "renew", processGeneration: 1, sequence: 6,
      },
    );
    assert.deepEqual(staleGenerationLifecycle, { status: "stale_process" });

    const afterCredentialRotation = await pool.query<{
      process_generation: string; status: string; lifecycle_sequence: string;
      released_allocations: number;
    }>(
      "SELECT server.process_generation, match.status, match.lifecycle_sequence, " +
      "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match.match_id::text " +
      "AND status = 'released') AS released_allocations " +
      "FROM server_instances AS server CROSS JOIN matchmaking_matches AS match " +
      "WHERE server.server_instance_id = $1::uuid AND match.match_id = $2::uuid",
      [serverId, matchId],
    );
    assert.deepEqual(afterCredentialRotation.rows[0], {
      process_generation: "2", status: "completed", lifecycle_sequence: "4",
      released_allocations: 10,
    });
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
