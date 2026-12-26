import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";
import { PostgresMatchmakingTicketStore } from "./postgres-matchmaking-ticket-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL forms only complete Mutation Wars 5v5 matches and fences allocation retries",
  { skip: !databaseUrl }, async () => {
    const schema = "psz_match_formation_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({ connectionString: databaseUrl, max: 8, options: "-c search_path=" + schema });
    try {
      for (const name of [
        "001_admission_store.sql", "002_reservation_allocation_request.sql", "004_match_allocations.sql",
        "013_session_rate_limits.sql",
        "014_dedicated_server_registry.sql", "015_idempotent_reservation_issuance.sql",
        "022_server_process_credentials.sql",
        "023_bind_admission_to_server_process_generation.sql", "028_matchmaking_tickets.sql",
        "029_matchmaking_match_formation.sql", "030_trusted_match_lifecycle_start_and_lease.sql",
        "042_idempotent_match_claim_requests.sql", "043_bounded_match_claim_request_retention.sql",
        "044_idempotent_match_allocation_failure_outcomes.sql", "045_parallel_matchmaking_formation.sql",
      ]) {
        await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
      }
      const tickets = new PostgresMatchmakingTicketStore(pool, 180);
      const matches = new PostgresMatchmakingMatchStore(pool);
      let serial = 0;
      async function addTicket(group: { playlist?: string; region?: "europe" | "asia"; buildId?: string } = {}) {
        serial += 1;
        const result = await tickets.enqueue({
          accountId: "match-account-" + serial,
          requestId: "request-" + serial,
          region: group.region ?? "europe",
          playlist: group.playlist ?? "mutation-wars",
          buildId: group.buildId ?? "psz-0.1.0",
        });
        assert.equal(result.status, "created");
      }

      async function seedAllocations(
        claimedMatch: {
          matchId: string;
          allocationExpiresAtSeconds: number;
          players: Array<{ accountId: string; allocationRequestId: string }>;
        },
        serverInstanceId: string,
      ) {
        for (const player of claimedMatch.players) {
          await pool.query(
            "INSERT INTO match_allocations " +
            "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
            "VALUES ($1, $2, $3, $4, 1, to_timestamp($5))",
            [player.allocationRequestId, player.accountId, claimedMatch.matchId, serverInstanceId,
              claimedMatch.allocationExpiresAtSeconds],
          );
        }
      }

      for (let i = 0; i < 9; i += 1) await addTicket();
      for (let i = 0; i < 10; i += 1) await addTicket({ playlist: "biohazard" });
      for (let i = 0; i < 9; i += 1) await addTicket({ buildId: "psz-0.2.0", region: "asia" });
      await addTicket({ buildId: "psz-0.2.0" });
      assert.equal(await matches.formReadyMatches(), 0);

      for (let i = 0; i < 10; i += 1) await addTicket();
      const formed = await matches.formReadyMatches();
      assert.equal(formed, 1);

      const stored = await pool.query<{
        match_id: string; status: string; region: string; build_id: string;
      }>("SELECT match_id, status, region, build_id FROM matchmaking_matches");
      assert.equal(stored.rows.length, 1);
      assert.equal(stored.rows[0]?.status, "allocation_pending");
      assert.equal(stored.rows[0]?.region, "europe");
      assert.equal(stored.rows[0]?.build_id, "psz-0.1.0");

      const roster = await pool.query<{
        account_id: string; team: number; team_slot: number; allocation_request_id: string;
      }>(
        "SELECT account_id, team, team_slot, allocation_request_id FROM matchmaking_match_players " +
        "WHERE match_id = $1 ORDER BY team, team_slot",
        [stored.rows[0]!.match_id],
      );
      assert.equal(roster.rows.length, 10);
      assert.equal(new Set(roster.rows.map(row => row.account_id)).size, 10);
      assert.equal(new Set(roster.rows.map(row => row.allocation_request_id)).size, 10);
      assert.equal(roster.rows.filter(row => row.team === 0).length, 5);
      assert.equal(roster.rows.filter(row => row.team === 1).length, 5);
      assert.deepEqual(roster.rows.filter(row => row.team === 0).map(row => row.team_slot), [0, 1, 2, 3, 4]);
      assert.deepEqual(roster.rows.filter(row => row.team === 1).map(row => row.team_slot), [0, 1, 2, 3, 4]);

      const ticketStates = await pool.query<{ status: string; match_id: string }>(
        "SELECT status, match_id FROM matchmaking_tickets WHERE match_id = $1",
        [stored.rows[0]!.match_id],
      );
      assert.equal(ticketStates.rows.length, 10);
      assert.ok(ticketStates.rows.every(row => row.status === "matched" && row.match_id === stored.rows[0]!.match_id));



      const workerA = randomUUID();
      const workerB = randomUUID();
      const releaseWorkerLock = await matches.acquireWorkerLock(workerA);
      await assert.rejects(matches.acquireWorkerLock(workerA), /already running/);
      await releaseWorkerLock();
      const releaseWorkerLockAgain = await matches.acquireWorkerLock(workerA);
      await releaseWorkerLockAgain();
      const concurrent = await Promise.all([
        matches.claimPendingMatches({ workerId: workerA, claimRequestId: randomUUID(), limit: 10, leaseSeconds: 30 }),
        matches.claimPendingMatches({ workerId: workerB, claimRequestId: randomUUID(), limit: 10, leaseSeconds: 30 }),
      ]);
      assert.equal(concurrent.flat().length, 1);
      const claimed = concurrent.flat()[0]!;
      assert.equal(claimed.players.length, 10);
      assert.ok(claimed.allocationExpiresAtSeconds > Math.floor(Date.now() / 1000));

      const retryableFailure = {
        matchId: claimed.matchId, leaseToken: claimed.leaseToken,
        retryable: true, maxAttempts: 12, retryDelaySeconds: 5, errorCode: "no_server_capacity",
      };
      let loseFailureCommitAcknowledgement = true;
      const failureFaultPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number | boolean)[]) => {
              const result = await client.query(queryText, values);
              if (queryText.trim().toUpperCase() === "COMMIT" && loseFailureCommitAcknowledgement) {
                loseFailureCommitAcknowledgement = false;
                throw new Error("simulated lost failure COMMIT acknowledgement");
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const failureFaultStore = new PostgresMatchmakingMatchStore(failureFaultPool);
      await assert.rejects(
        failureFaultStore.failAllocation(retryableFailure),
        /simulated lost failure COMMIT acknowledgement/,
      );
      assert.equal(await matches.failAllocation(retryableFailure), "retry_scheduled");
      assert.equal(await matches.failAllocation(retryableFailure), "retry_scheduled");
      const failureRecords = await pool.query<{ count: string; outcome: string; error_code: string }>(
        "SELECT count(*)::text AS count, min(outcome) AS outcome, min(error_code) AS error_code " +
        "FROM matchmaking_match_allocation_failures WHERE match_id = $1",
        [claimed.matchId],
      );
      assert.deepEqual(failureRecords.rows[0], {
        count: "1", outcome: "retry_scheduled", error_code: "no_server_capacity",
      });

      await pool.query(
        "UPDATE matchmaking_matches SET available_at = clock_timestamp() - interval '1 second' WHERE match_id = $1",
        [claimed.matchId],
      );
      const retry = await matches.claimPendingMatches({ workerId: workerB, claimRequestId: randomUUID(), limit: 1, leaseSeconds: 30 });
      assert.equal(retry.length, 1);
      assert.equal(retry[0]?.attempt, 2);
      assert.notEqual(retry[0]?.leaseToken, claimed.leaseToken);
      // The old lease token still resolves to its original durable outcome
      // after a later worker has reclaimed the match.
      assert.equal(await matches.failAllocation(retryableFailure), "retry_scheduled");
      assert.equal(await matches.completeAllocation(claimed.matchId, claimed.leaseToken, randomUUID()), false);

      const serverId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1, 'test-provider-server', 'europe', 'psz-0.1.0', 7777, 10, 'allocated', 1, clock_timestamp(), $2, 1)",
        [serverId, "a".repeat(64)],
      );
      await seedAllocations(claimed, serverId);
      let loseCompletionAcknowledgement = true;
      const completionFaultPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number | boolean)[]) => {
              const result = await client.query(queryText, values);
              if (queryText.trim().toUpperCase() === "COMMIT" && loseCompletionAcknowledgement) {
                loseCompletionAcknowledgement = false;
                throw new Error("simulated lost match completion acknowledgement");
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const completionFaultStore = new PostgresMatchmakingMatchStore(completionFaultPool);
      await assert.rejects(
        completionFaultStore.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId),
        /simulated lost match completion acknowledgement/,
      );
      assert.equal(await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId), true);
      assert.equal(await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId), true);
      assert.equal(await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, randomUUID()), false);
      const final = await pool.query<{ status: string; server_instance_id: string }>(
        "SELECT status, server_instance_id FROM matchmaking_matches WHERE match_id = $1",
        [claimed.matchId],
      );
      assert.deepEqual(final.rows[0], { status: "allocated", server_instance_id: serverId });
      await pool.query(
        "UPDATE server_instances SET last_heartbeat_at = clock_timestamp() - interval '60 seconds' " +
        "WHERE server_instance_id = $1::uuid",
        [serverId],
      );
      assert.equal(await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId), false);
      await pool.query(
        "UPDATE server_instances SET last_heartbeat_at = clock_timestamp(), process_generation = 2 " +
        "WHERE server_instance_id = $1::uuid",
        [serverId],
      );
      assert.equal(await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId), false);
      const emptyClaimRequestId = randomUUID();
      assert.equal((await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: emptyClaimRequestId, limit: 10, leaseSeconds: 30,
      })).length, 0);
      const emptyRequestRecord = await pool.query(
        "SELECT 1 FROM matchmaking_match_claim_requests WHERE claim_request_id = $1",
        [emptyClaimRequestId],
      );
      // Empty polls have no lease side effects and are intentionally not
      // retained as permanent idempotency rows.
      assert.equal(emptyRequestRecord.rows.length, 0);

      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      // An empty poll is not persisted; the same request UUID can be reused
      // only because the first call had no durable claim side effects.
      const emptyRetryClaim = await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: emptyClaimRequestId, limit: 1, leaseSeconds: 30,
      });
      assert.equal(emptyRetryClaim.length, 1);
      const serverId2 = randomUUID();
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1, 'test-provider-server-2', 'europe', 'psz-0.1.0', 7778, 10, 'allocated', 1, clock_timestamp(), $2, 1)",
        [serverId2, "b".repeat(64)],
      );
      await seedAllocations(emptyRetryClaim[0]!, serverId2);
      await pool.query(
        "UPDATE server_instances SET process_generation = 2 WHERE server_instance_id = $1::uuid",
        [serverId2],
      );
      assert.equal(await matches.completeAllocation(
        emptyRetryClaim[0]!.matchId, emptyRetryClaim[0]!.leaseToken, serverId2,
      ), false);
      const stillPending = await pool.query<{ status: string }>(
        "SELECT status FROM matchmaking_matches WHERE match_id = $1::uuid",
        [emptyRetryClaim[0]!.matchId],
      );
      assert.equal(stillPending.rows[0]?.status, "allocation_pending");
      await pool.query(
        "UPDATE server_instances SET process_generation = 1 WHERE server_instance_id = $1::uuid",
        [serverId2],
      );
      assert.equal(await matches.completeAllocation(
        emptyRetryClaim[0]!.matchId, emptyRetryClaim[0]!.leaseToken, serverId2,
      ), true);

      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const secondClaimRequestId = randomUUID();
      const claimFaultPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number | boolean)[]) => {
              const result = await client.query(queryText, values);
              if (queryText.trim().toUpperCase() === "COMMIT") {
                throw new Error("simulated lost claim COMMIT acknowledgement");
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const claimFaultStore = new PostgresMatchmakingMatchStore(claimFaultPool);
      await assert.rejects(
        claimFaultStore.claimPendingMatches({
          workerId: workerA, claimRequestId: secondClaimRequestId, limit: 1, leaseSeconds: 30,
        }),
        /simulated lost claim COMMIT acknowledgement/,
      );
      const secondClaim = await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: secondClaimRequestId, limit: 1, leaseSeconds: 30,
      });
      assert.equal(secondClaim.length, 1);
      assert.equal(secondClaim[0]?.attempt, 1);
      assert.equal((await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: secondClaimRequestId, limit: 1, leaseSeconds: 30,
      }))[0]?.leaseToken, secondClaim[0]?.leaseToken);
      const restartedRequestId = randomUUID();
      const restartedClaim = await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: restartedRequestId, limit: 1, leaseSeconds: 30,
      });
      assert.equal(restartedClaim.length, 1);
      assert.equal(restartedClaim[0]?.matchId, secondClaim[0]?.matchId);
      assert.notEqual(restartedClaim[0]?.leaseToken, secondClaim[0]?.leaseToken);
      assert.equal(restartedClaim[0]?.attempt, 1);
      assert.deepEqual(await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: secondClaimRequestId, limit: 1, leaseSeconds: 30,
      }), []);
      await assert.rejects(
        matches.claimPendingMatches({
          workerId: workerB, claimRequestId: restartedRequestId, limit: 1, leaseSeconds: 30,
        }),
        /already owned by another worker/,
      );
      await pool.query(
        "UPDATE matchmaking_matches SET locked_until = clock_timestamp() - interval '1 second', available_at = clock_timestamp() - interval '1 second' WHERE match_id = $1",
        [restartedClaim[0]!.matchId],
      );
      assert.deepEqual(await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: secondClaimRequestId, limit: 1, leaseSeconds: 30,
      }), []);
      const reclaimed = await matches.claimPendingMatches({
        workerId: workerB, claimRequestId: randomUUID(), limit: 1, leaseSeconds: 30,
      });
      assert.equal(reclaimed.length, 1);
      assert.equal(reclaimed[0]?.attempt, 2);
      assert.equal(secondClaim.length, 1);
      const permanentFailure = {
        matchId: reclaimed[0]!.matchId,
        leaseToken: reclaimed[0]!.leaseToken,
        retryable: false,
        maxAttempts: 12,
        retryDelaySeconds: 5,
        errorCode: "allocation_conflict",
      };
      const cleanupServerId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, " +
        "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1::uuid, $2, 'europe', 'psz-0.1.0', 7780, 10, 'allocated', 1, " +
        "clock_timestamp(), $3, 1)",
        [cleanupServerId, "provider-cleanup-" + cleanupServerId, randomUUID().replaceAll("-", "").repeat(2)],
      );
      await seedAllocations(reclaimed[0]!, cleanupServerId);
      let losePermanentFailureAcknowledgement = true;
      const permanentFailureFaultPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number | boolean)[]) => {
              const result = await client.query(queryText, values);
              if (queryText.trim().toUpperCase() === "COMMIT" && losePermanentFailureAcknowledgement) {
                losePermanentFailureAcknowledgement = false;
                throw new Error("simulated lost permanent failure COMMIT acknowledgement");
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const permanentFailureFaultStore = new PostgresMatchmakingMatchStore(permanentFailureFaultPool);
      await assert.rejects(
        permanentFailureFaultStore.failAllocation(permanentFailure),
        /simulated lost permanent failure COMMIT acknowledgement/,
      );
      assert.equal(await matches.failAllocation(permanentFailure), "failed");
      assert.equal(await matches.failAllocation(permanentFailure), "failed");
      const permanentFailureRecords = await pool.query<{ count: string; outcome: string; error_code: string }>(
        "SELECT count(*)::text AS count, min(outcome) AS outcome, min(error_code) AS error_code " +
        "FROM matchmaking_match_allocation_failures WHERE match_id = $1",
        [reclaimed[0]!.matchId],
      );
      assert.deepEqual(permanentFailureRecords.rows[0], {
        count: "1", outcome: "failed", error_code: "allocation_conflict",
      });
      const failedMatch = await pool.query<{ status: string }>(
        "SELECT status FROM matchmaking_matches WHERE match_id = $1",
        [secondClaim[0]!.matchId],
      );
      assert.equal(failedMatch.rows[0]?.status, "failed");
      const failedAllocations = await pool.query<{ status: string; count: number }>(
        "SELECT status, COUNT(*)::int AS count FROM match_allocations " +
        "WHERE match_id = $1 GROUP BY status",
        [reclaimed[0]!.matchId],
      );
      assert.deepEqual(failedAllocations.rows, [{ status: "expired", count: 10 }]);
      const cleanupServer = await pool.query<{ status: string; current_players: number }>(
        "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1::uuid",
        [cleanupServerId],
      );
      assert.deepEqual(cleanupServer.rows[0], { status: "ready", current_players: 0 });
      const releasedTickets = await pool.query<{ status: string; match_id: string | null }>(
        "SELECT status, match_id FROM matchmaking_tickets WHERE match_id IS NULL AND account_id LIKE 'match-account-%' AND status = 'expired'",
      );
      assert.equal(releasedTickets.rows.length, 10);
      assert.ok(releasedTickets.rows.every(row => row.status === "expired" && row.match_id === null));

      // A worker restart must not re-lease a match whose allocation window
      // has expired; the normal expiry path must fail it and expire its tickets.
      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const expiredMatch = await pool.query<{ match_id: string }>(
        "SELECT match_id FROM matchmaking_matches WHERE status = 'allocation_pending' ORDER BY created_at DESC LIMIT 1",
      );
      const expiredMatchId = expiredMatch.rows[0]!.match_id;
      const expiredServerId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, " +
        "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1::uuid, $2, 'europe', 'psz-0.1.0', 7781, 10, 'allocated', 1, " +
        "clock_timestamp(), $3, 1)",
        [expiredServerId, "provider-expired-" + expiredServerId, "d".repeat(64)],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
        "SELECT allocation_request_id, account_id, match_id::text, $2::text, 1, clock_timestamp() + interval '5 minutes' " +
        "FROM matchmaking_match_players WHERE match_id = $1::uuid",
        [expiredMatchId, expiredServerId],
      );
      await pool.query(
        "UPDATE server_instances SET status = 'allocated' WHERE server_instance_id = $1::uuid",
        [expiredServerId],
      );
      await pool.query(
        "UPDATE matchmaking_matches SET worker_id = $2::uuid, lease_token = $3::uuid, " +
        "locked_until = clock_timestamp() - interval '1 second', " +
        "allocation_expires_at = clock_timestamp() - interval '1 second' WHERE match_id = $1::uuid",
        [expiredMatchId, workerA, randomUUID()],
      );
      assert.deepEqual(await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: randomUUID(), limit: 10, leaseSeconds: 30,
      }), []);
      const expiredState = await pool.query<{ status: string; worker_id: string | null; lease_token: string | null }>(
        "SELECT status, worker_id, lease_token FROM matchmaking_matches WHERE match_id = $1::uuid",
        [expiredMatchId],
      );
      assert.deepEqual(expiredState.rows[0], { status: "failed", worker_id: null, lease_token: null });
      const expiredAllocations = await pool.query<{ status: string; count: number }>(
        "SELECT status, COUNT(*)::int AS count FROM match_allocations " +
        "WHERE match_id = $1 GROUP BY status",
        [expiredMatchId],
      );
      assert.deepEqual(expiredAllocations.rows, [{ status: "expired", count: 10 }]);
      const expiredServer = await pool.query<{ status: string; current_players: number }>(
        "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1::uuid",
        [expiredServerId],
      );
      assert.deepEqual(expiredServer.rows[0], { status: "ready", current_players: 0 });
      const expiredTicketCount = await pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM matchmaking_tickets WHERE match_id IS NULL AND status = 'expired' " +
        "AND account_id LIKE 'match-account-%'",
      );
      assert.equal(Number(expiredTicketCount.rows[0]?.count), 20);

      // Keep the two newest non-empty request IDs per worker. Retaining the
      // immediately previous key lets a delayed retry return an empty result
      // after its leases have already been re-fenced by a newer request.
      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      // Wall-clock values are deliberately misleading: retention must follow
      // insertion order, not timestamps or UUID sort order.
      await pool.query(
        "UPDATE matchmaking_match_claim_requests SET created_at = TIMESTAMPTZ '2099-01-01 00:00:00+00' WHERE worker_id = $1::uuid",
        [workerA],
      );
      const boundedRequestId = randomUUID();
      const boundedClaim = await matches.claimPendingMatches({
        workerId: workerA, claimRequestId: boundedRequestId, limit: 1, leaseSeconds: 30,
      });
      assert.equal(boundedClaim.length, 1);
      const retainedRequests = await pool.query<{ claim_request_id: string }>(
        "SELECT claim_request_id FROM matchmaking_match_claim_requests WHERE worker_id = $1::uuid",
        [workerA],
      );
      assert.equal(retainedRequests.rows.length, 2);
      assert.ok(retainedRequests.rows.some(row => row.claim_request_id === boundedRequestId));
      assert.ok(retainedRequests.rows.some(row => row.claim_request_id === restartedRequestId));

      // Concurrent formation workers must take disjoint ticket sets rather than
      // serializing all regions/builds behind one global advisory lock.
      for (let i = 0; i < 30; i += 1) {
        await addTicket({ buildId: "psz-parallel-formation" });
      }
      let signalFirstSelection!: () => void;
      let releaseFirstSelection!: () => void;
      const firstSelection = new Promise<void>(resolve => { signalFirstSelection = resolve; });
      const selectionGate = new Promise<void>(resolve => { releaseFirstSelection = resolve; });
      const gatedPool = {
        connect: async () => {
          const client = await pool.connect();
          let paused = false;
          return {
            query: async (queryText: string, values?: (string | number | boolean)[]) => {
              const result = await client.query(queryText, values);
              if (!paused && queryText.includes("SELECT ticket_id, account_id FROM matchmaking_tickets")) {
                paused = true;
                signalFirstSelection();
                await selectionGate;
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const firstFormation = new PostgresMatchmakingMatchStore(gatedPool).formReadyMatches(10);
      await firstSelection;
      const secondFormed = await matches.formReadyMatches(10);
      releaseFirstSelection();
      const firstFormed = await firstFormation;
      assert.equal(firstFormed, 1);
      assert.equal(secondFormed, 1);

      // Expired allocation cleanup is bounded by the requested claim batch.
      // A backlog must drain over successive worker cycles, not one unbounded transaction.
      for (let i = 0; i < 20; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(2), 2);
      const expiredBacklog = await pool.query<{ match_id: string }>(
        "SELECT match_id FROM matchmaking_matches WHERE status = 'allocation_pending' " +
        "ORDER BY created_at DESC LIMIT 2",
      );
      assert.equal(expiredBacklog.rows.length, 2);
      await pool.query(
        "UPDATE matchmaking_matches SET allocation_expires_at = clock_timestamp() - interval '1 second' " +
        "WHERE match_id = ANY($1::uuid[])",
        [expiredBacklog.rows.map(row => row.match_id)],
      );
      // Model the crash window where allocation committed and admission grants
      // were issued, but the match never completed its allocation transition.
      const expiringMatchId = expiredBacklog.rows[0]!.match_id;
      await pool.query(
        "UPDATE matchmaking_matches SET allocation_expires_at = clock_timestamp() - interval '2 seconds' " +
        "WHERE match_id = $1::uuid",
        [expiringMatchId],
      );
      const expiringServerId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
        "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1::uuid, $2, 'europe', 'psz-0.1.0', 7788, 10, 0, 'allocated', 1, clock_timestamp(), $3, 1)",
        [expiringServerId, "provider-expiring-" + expiringServerId, "c".repeat(64)],
      );
      const expiringPlayers = await pool.query<{
        account_id: string; allocation_request_id: string;
      }>(
        "SELECT account_id, allocation_request_id FROM matchmaking_match_players WHERE match_id = $1::uuid",
        [expiringMatchId],
      );
      for (const player of expiringPlayers.rows) {
        await pool.query(
          "INSERT INTO match_allocations " +
          "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
          "VALUES ($1, $2, $3, $4, 1, clock_timestamp() - interval '2 seconds')",
          [player.allocation_request_id, player.account_id, expiringMatchId, expiringServerId],
        );
        await pool.query(
          "INSERT INTO admission_reservations " +
          "(reservation_id, allocation_request_id, account_id, match_id, server_instance_id, " +
          "server_process_generation, expires_at, issuance_fingerprint, protected_grant_token) " +
          "VALUES ($1, $2, $3, $4, $5, 1, clock_timestamp() + interval '60 seconds', $6, $7)",
          ["expired-reservation-" + player.allocation_request_id, player.allocation_request_id,
            player.account_id, expiringMatchId, expiringServerId, "d".repeat(64), "encrypted-live-grant"],
        );
      }
      await matches.claimPendingMatches({
        // Use a fresh worker so its earlier active lease cannot take the recovery fast path.
        workerId: randomUUID(), claimRequestId: randomUUID(), limit: 1, leaseSeconds: 30,
      });
      const afterFirstExpiryBatch = await pool.query<{ failed: number; pending: number }>(
        "SELECT COUNT(*) FILTER (WHERE status = 'failed')::int AS failed, " +
        "COUNT(*) FILTER (WHERE status = 'allocation_pending')::int AS pending " +
        "FROM matchmaking_matches WHERE match_id = ANY($1::uuid[])",
        [expiredBacklog.rows.map(row => row.match_id)],
      );
      assert.deepEqual(afterFirstExpiryBatch.rows[0], { failed: 1, pending: 1 });
      const revokedReservations = await pool.query<{
        status: string; protected_grant_token: string | null; count: number;
      }>(
        "SELECT status, protected_grant_token, COUNT(*)::int AS count FROM admission_reservations " +
        "WHERE match_id = $1 GROUP BY status, protected_grant_token",
        [expiringMatchId],
      );
      assert.deepEqual(revokedReservations.rows, [{
        status: "cancelled", protected_grant_token: null, count: 10,
      }]);
      const releasedServer = await pool.query<{ status: string }>(
        "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
        [expiringServerId],
      );
      assert.equal(releasedServer.rows[0]?.status, "ready");
      await matches.claimPendingMatches({
        workerId: workerB, claimRequestId: randomUUID(), limit: 1, leaseSeconds: 30,
      });
      const afterSecondExpiryBatch = await pool.query<{ failed: number; pending: number }>(
        "SELECT COUNT(*) FILTER (WHERE status = 'failed')::int AS failed, " +
        "COUNT(*) FILTER (WHERE status = 'allocation_pending')::int AS pending " +
        "FROM matchmaking_matches WHERE match_id = ANY($1::uuid[])",
        [expiredBacklog.rows.map(row => row.match_id)],
      );
      assert.deepEqual(afterSecondExpiryBatch.rows[0], { failed: 2, pending: 0 });
      // Enqueue must not create a second waiting ticket if match formation commits
      // after the enqueue's active-match lookup but before its waiting-ticket lookup.
      const raceAccount = "match-account-race-target";
      for (let index = 0; index < 9; index += 1) {
        const result = await tickets.enqueue({
          accountId: "match-account-race-" + index,
          requestId: "race-request-" + index,
          region: "north_america",
          playlist: "mutation-wars",
          buildId: "psz-race-0.1.0",
        });
        assert.equal(result.status, "created");
      }
      assert.equal((await tickets.enqueue({
        accountId: raceAccount,
        requestId: "race-request-target",
        region: "north_america",
        playlist: "mutation-wars",
        buildId: "psz-race-0.1.0",
      })).status, "created");

      let signalAssignedLookup!: () => void;
      let releaseAssignedLookup!: () => void;
      const assignedLookupReached = new Promise<void>(resolve => { signalAssignedLookup = resolve; });
      const assignedLookupGate = new Promise<void>(resolve => { releaseAssignedLookup = resolve; });
      const gatedTicketPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number | boolean)[]) => {
              const result = await client.query(queryText, values);
              if (queryText.includes("SELECT m.match_id, m.status")) {
                signalAssignedLookup();
                await assignedLookupGate;
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const enqueueDuringFormation = new PostgresMatchmakingTicketStore(gatedTicketPool);
      const enqueuePromise = enqueueDuringFormation.enqueue({
        accountId: raceAccount,
        requestId: "race-request-second",
        region: "north_america",
        playlist: "mutation-wars",
        buildId: "psz-race-0.1.0",
      });
      await assignedLookupReached;

      let signalFormationLockAttempt!: () => void;
      const formationLockAttempted = new Promise<void>(resolve => { signalFormationLockAttempt = resolve; });
      const gatedFormationPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number | boolean)[]) => {
              if (queryText.includes("pg_try_advisory_xact_lock") &&
                  values?.[0] === "matchmaking-account:" + raceAccount) {
                signalFormationLockAttempt();
              }
              return client.query(queryText, values);
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const formationPromise = new PostgresMatchmakingMatchStore(gatedFormationPool).formReadyMatches();
      let lockTimeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          formationLockAttempted,
          new Promise<never>((_, reject) => {
            lockTimeout = setTimeout(() => reject(new Error("Formation did not acquire the account queue lock.")), 2000);
          }),
        ]);
      } finally {
        if (lockTimeout) clearTimeout(lockTimeout);
        releaseAssignedLookup();
      }
      const [enqueueRaceResult, raceFormed] = await Promise.all([enqueuePromise, formationPromise]);
      assert.equal(enqueueRaceResult.status, "already_queued");
      assert.equal(raceFormed, 1);
      const raceAccountState = await pool.query<{ waiting: number; matched: number }>(
        "SELECT COUNT(*) FILTER (WHERE status = 'waiting')::int AS waiting, " +
        "COUNT(*) FILTER (WHERE status = 'matched')::int AS matched " +
        "FROM matchmaking_tickets WHERE account_id = $1",
        [raceAccount],
      );
      assert.deepEqual(raceAccountState.rows[0], { waiting: 0, matched: 1 });

    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });

test("match formation rolls back when BEGIN outcome is uncertain", async () => {
  const beginError = new Error("simulated lost BEGIN response");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") { rollbackCalls += 1; return { rows: [], rowCount: 0 }; }
      throw new Error("Unexpected SQL in match formation BEGIN test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresMatchmakingMatchStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.formReadyMatches(), error => error === beginError);
  assert.equal(rollbackCalls, 1);
  assert.equal(releasedWith, undefined);
});


test("worker advisory lock destroys the connection when acquire or release acknowledgement is uncertain", async () => {
  const acquireError = new Error("simulated uncertain advisory lock acquisition");
  let acquireReleasedWith: Error | undefined;
  const acquireStore = new PostgresMatchmakingMatchStore({
    connect: async () => ({
      query: async () => { throw acquireError; },
      release: (error?: Error) => { acquireReleasedWith = error; },
    }),
  } as unknown as Pool);
  await assert.rejects(
    acquireStore.acquireWorkerLock(randomUUID()),
    error => error === acquireError,
  );
  assert.equal(acquireReleasedWith, acquireError);

  const releaseError = new Error("simulated uncertain advisory lock release");
  let releaseCalls = 0;
  let releaseReleasedWith: Error | undefined;
  const releaseStore = new PostgresMatchmakingMatchStore({
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }], rowCount: 1 };
        if (sql.includes("pg_advisory_unlock")) throw releaseError;
        throw new Error("Unexpected SQL in worker lock release test: " + sql);
      },
      release: (error?: Error) => { releaseCalls += 1; releaseReleasedWith = error; },
    }),
  } as unknown as Pool);
  const releaseLock = await releaseStore.acquireWorkerLock(randomUUID());
  await assert.rejects(releaseLock(), error => error === releaseError);
  assert.equal(releaseCalls, 1);
  assert.equal(releaseReleasedWith, releaseError);
  await releaseLock();
  assert.equal(releaseCalls, 1);
});
