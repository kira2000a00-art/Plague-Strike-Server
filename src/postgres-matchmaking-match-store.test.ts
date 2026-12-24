import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";
import { PostgresMatchmakingTicketStore } from "./postgres-matchmaking-ticket-store.js";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL forms only complete Containment 5v5 matches and fences allocation retries",
  { skip: !databaseUrl }, async (t) => {
    const schema = "psz_match_formation_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({ connectionString: databaseUrl, max: 8, options: "-c search_path=" + schema });
    try {
      for (const name of [
        "004_match_allocations.sql", "013_session_rate_limits.sql", "014_dedicated_server_registry.sql",
        "022_server_process_credentials.sql", "028_matchmaking_tickets.sql", "029_matchmaking_match_formation.sql",
      ]) {
        await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
      }

      // Reproduce rows written by the legacy 029 schema before applying the playlist upgrade.
      const legacyTicketId = randomUUID();
      const legacyMatchId = randomUUID();
      await pool.query(
        "INSERT INTO matchmaking_tickets (ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1, 'legacy-account', 'legacy-request', 'europe', 'mutation-wars', 'psz-0.1.0', clock_timestamp() + interval '3 minutes')",
        [legacyTicketId],
      );
      await pool.query(
        "INSERT INTO matchmaking_matches (match_id, playlist, region, build_id, allocation_expires_at) " +
        "VALUES ($1, 'mutation-wars', 'europe', 'psz-0.1.0', clock_timestamp() + interval '15 minutes')",
        [legacyMatchId],
      );

      for (const name of [
        "030_trusted_match_lifecycle_start_and_lease.sql", "057_containment_matchmaking_playlist.sql",
      ]) {
        await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
      }
      const migratedTickets = await pool.query<{ playlist: string }>(
        "SELECT playlist FROM matchmaking_tickets WHERE ticket_id = $1",
        [legacyTicketId],
      );
      assert.deepEqual(migratedTickets.rows, [{ playlist: "containment" }]);
      const migratedMatches = await pool.query<{ playlist: string }>(
        "SELECT playlist FROM matchmaking_matches WHERE match_id = $1",
        [legacyMatchId],
      );
      assert.deepEqual(migratedMatches.rows, [{ playlist: "containment" }]);

      // Keep the migrated legacy ticket out of the new-match formation fixture.
      await pool.query(
        "UPDATE matchmaking_tickets SET status = 'cancelled', updated_at = clock_timestamp() WHERE ticket_id = $1",
        [legacyTicketId],
      );

      // The legacy match has no roster; keep it out of allocation-claim fixtures.
      await pool.query(
        "UPDATE matchmaking_matches SET status = 'failed', updated_at = clock_timestamp() WHERE match_id = $1",
        [legacyMatchId],
      );

      const tickets = new PostgresMatchmakingTicketStore(pool, 180);
      const matches = new PostgresMatchmakingMatchStore(pool);
      let serial = 0;
      async function addTicket(group: { playlist?: string; region?: "europe" | "asia"; buildId?: string } = {}) {
        serial += 1;
        const result = await tickets.enqueue({
          accountId: "match-account-" + serial,
          requestId: "request-" + serial,
          region: group.region ?? "europe",
          playlist: group.playlist ?? "containment",
          buildId: group.buildId ?? "psz-0.1.0",
        });
        assert.equal(result.status, "created");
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
      }>("SELECT match_id, status, region, build_id FROM matchmaking_matches WHERE match_id <> $1", [legacyMatchId]);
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
      const concurrent = await Promise.all([
        matches.claimPendingMatches({ workerId: workerA, limit: 10, leaseSeconds: 30 }),
        matches.claimPendingMatches({ workerId: workerB, limit: 10, leaseSeconds: 30 }),
      ]);
      assert.equal(concurrent.flat().length, 1);
      const claimed = concurrent.flat()[0]!;
      assert.equal(claimed.players.length, 10);
      assert.ok(claimed.allocationExpiresAtSeconds > Math.floor(Date.now() / 1000));

      assert.equal(await matches.failAllocation({
        matchId: claimed.matchId, leaseToken: claimed.leaseToken,
        retryable: true, maxAttempts: 12, retryDelaySeconds: 5, errorCode: "no_server_capacity",
      }), "retry_scheduled");

      await pool.query(
        "UPDATE matchmaking_matches SET available_at = clock_timestamp() - interval '1 second' WHERE match_id = $1",
        [claimed.matchId],
      );
      const retry = await matches.claimPendingMatches({ workerId: workerB, limit: 1, leaseSeconds: 30 });
      assert.equal(retry.length, 1);
      assert.equal(retry[0]?.attempt, 2);
      assert.notEqual(retry[0]?.leaseToken, claimed.leaseToken);
      assert.equal(await matches.completeAllocation(claimed.matchId, claimed.leaseToken, randomUUID()), false);

      const serverId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1, 'test-provider-server', 'europe', 'psz-0.1.0', 7777, 10, 'ready', 1, clock_timestamp(), $2, 1)",
        [serverId, "a".repeat(64)],
      );
      assert.equal(await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId), true);
      const final = await pool.query<{ status: string; server_instance_id: string }>(
        "SELECT status, server_instance_id FROM matchmaking_matches WHERE match_id = $1",
        [claimed.matchId],
      );
      assert.deepEqual(final.rows[0], { status: "allocated", server_instance_id: serverId });
      assert.equal((await matches.claimPendingMatches({ workerId: workerA, limit: 10, leaseSeconds: 30 })).length, 0);

      await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const secondClaim = await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      });
      assert.equal(secondClaim.length, 1);
      assert.equal(await matches.failAllocation({
        matchId: secondClaim[0]!.matchId,
        leaseToken: secondClaim[0]!.leaseToken,
        retryable: false,
        maxAttempts: 12,
        retryDelaySeconds: 5,
        errorCode: "allocation_conflict",
      }), "failed");
      const failedMatch = await pool.query<{ status: string }>(
        "SELECT status FROM matchmaking_matches WHERE match_id = $1",
        [secondClaim[0]!.matchId],
      );
      assert.equal(failedMatch.rows[0]?.status, "failed");
      const releasedTickets = await pool.query<{ status: string; match_id: string | null }>(
        "SELECT status, match_id FROM matchmaking_tickets WHERE match_id IS NULL AND account_id LIKE 'match-account-%' AND status = 'expired'",
      );
      assert.equal(releasedTickets.rows.length, 10);
      assert.ok(releasedTickets.rows.every(row => row.status === "expired" && row.match_id === null));

      // A failure handler must not invalidate a match after allocation has committed.
      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const allocationCommittedClaim = await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      });
      assert.equal(allocationCommittedClaim.length, 1);
      const allocatedMatchId = allocationCommittedClaim[0]!.matchId;
      const allocationTransaction = await pool.connect();
      let allocationTransactionOpen = false;
      try {
        await allocationTransaction.query("BEGIN");
        allocationTransactionOpen = true;
        await allocationTransaction.query(
          "SELECT match_id FROM matchmaking_matches WHERE match_id = $1 FOR UPDATE",
          [allocatedMatchId],
        );
        await allocationTransaction.query(
          "INSERT INTO match_allocations (allocation_request_id, account_id, match_id, server_instance_id, expires_at) " +
          "VALUES ($1, $2, $3, $4, clock_timestamp() + interval '2 minutes')",
          ["race-allocation-" + randomUUID(), "race-account-" + randomUUID(), allocatedMatchId, randomUUID()],
        );

        const failurePromise = matches.failAllocation({
          matchId: allocatedMatchId,
          leaseToken: allocationCommittedClaim[0]!.leaseToken,
          retryable: false,
          maxAttempts: 12,
          retryDelaySeconds: 5,
          errorCode: "allocation_conflict",
        });
        // Wait until failAllocation is demonstrably blocked on the row lock held above.
        const waitDeadline = Date.now() + 5000;
        let failureIsWaiting = false;
        while (Date.now() < waitDeadline) {
          const waiting = await pool.query<{ waiting: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() " +
            "AND state = 'active' AND wait_event_type = 'Lock' " +
            "AND query LIKE 'SELECT attempts, (allocation_expires_at%') AS waiting",
          );
          if (waiting.rows[0]?.waiting === true) {
            failureIsWaiting = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(failureIsWaiting, true, "failure handler should wait on the allocation transaction row lock");
        await allocationTransaction.query("COMMIT");
        allocationTransactionOpen = false;
        assert.equal(await failurePromise, "lease_lost");
      } finally {
        if (allocationTransactionOpen) await allocationTransaction.query("ROLLBACK").catch(() => undefined);
        allocationTransaction.release();
      }
      const allocationPreservedMatch = await pool.query<{ status: string }>(
        "SELECT status FROM matchmaking_matches WHERE match_id = $1",
        [allocatedMatchId],
      );
      assert.equal(allocationPreservedMatch.rows[0]?.status, "allocation_pending");
      const allocationPreservedTickets = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM matchmaking_tickets WHERE match_id = $1 AND status = 'matched'",
        [allocatedMatchId],
      );
      assert.equal(allocationPreservedTickets.rows[0]?.count, "10");

      // When failure handling locks the match first, a waiting allocator must reject the stale lease.
      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const failureFirstClaim = await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      });
      assert.equal(failureFirstClaim.length, 1);
      const failureFirstMatchId = failureFirstClaim[0]!.matchId;
      const ticketBlocker = await pool.connect();
      let ticketBlockerOpen = false;
      try {
        await ticketBlocker.query("BEGIN");
        ticketBlockerOpen = true;
        await ticketBlocker.query(
          "SELECT ticket_id FROM matchmaking_tickets WHERE match_id = $1 LIMIT 1 FOR UPDATE",
          [failureFirstMatchId],
        );

        const failureFirstPromise = matches.failAllocation({
          matchId: failureFirstMatchId,
          leaseToken: failureFirstClaim[0]!.leaseToken,
          retryable: false,
          maxAttempts: 12,
          retryDelaySeconds: 5,
          errorCode: "allocation_conflict",
        });
        const waitDeadline = Date.now() + 5000;
        let failureIsWaitingOnTicket = false;
        while (Date.now() < waitDeadline) {
          const waiting = await pool.query<{ waiting: boolean }>(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() " +
            "AND state = 'active' AND wait_event_type = 'Lock' " +
            "AND query LIKE 'UPDATE matchmaking_tickets SET status = %') AS waiting",
          );
          if (waiting.rows[0]?.waiting === true) {
            failureIsWaitingOnTicket = true;
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(failureIsWaitingOnTicket, true, "failure handler should hold the match lock while waiting on ticket lock");

        const allocator = new PostgresMatchAllocationStore(pool, 30);
        const allocationPromise = allocator.allocateMatch({
          matchId: failureFirstMatchId,
          leaseToken: failureFirstClaim[0]!.leaseToken,
          region: failureFirstClaim[0]!.region,
          buildId: failureFirstClaim[0]!.buildId,
          accountIds: failureFirstClaim[0]!.players.map(player => player.accountId),
          allocationRequestIds: failureFirstClaim[0]!.players.map(player => player.allocationRequestId),
          expiresAtSeconds: failureFirstClaim[0]!.allocationExpiresAtSeconds,
        });
        await ticketBlocker.query("COMMIT");
        ticketBlockerOpen = false;

        assert.equal(await failureFirstPromise, "failed");
        assert.deepEqual(await allocationPromise, { status: "allocation_conflict" });
      } finally {
        if (ticketBlockerOpen) await ticketBlocker.query("ROLLBACK").catch(() => undefined);
        ticketBlocker.release();
      }
      const failureFirstState = await pool.query<{ status: string; lease_token: string | null }>(
        "SELECT status, lease_token FROM matchmaking_matches WHERE match_id = $1",
        [failureFirstMatchId],
      );
      assert.deepEqual(failureFirstState.rows[0], { status: "failed", lease_token: null });
      const failureFirstAllocations = await pool.query(
        "SELECT 1 FROM match_allocations WHERE match_id = $1",
        [failureFirstMatchId],
      );
      assert.equal(failureFirstAllocations.rowCount, 0);
      const failureFirstTickets = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM matchmaking_tickets WHERE match_id IS NULL AND status = 'expired' " +
        "AND account_id LIKE 'match-account-%'",
      );
      assert.equal(failureFirstTickets.rows[0]?.count, "20");

      // A valid worker lease must not authorize completion after the match allocation deadline.
      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const expiredClaim = await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      });
      assert.equal(expiredClaim.length, 1);
      await pool.query(
        "UPDATE matchmaking_matches SET allocation_expires_at = clock_timestamp() - interval '1 second' " +
        "WHERE match_id = $1",
        [expiredClaim[0]!.matchId],
      );
      assert.equal(
        await matches.completeAllocation(expiredClaim[0]!.matchId, expiredClaim[0]!.leaseToken, serverId),
        false,
      );
      const stillPending = await pool.query<{
        status: string; server_instance_id: string | null;
      }>(
        "SELECT status, server_instance_id FROM matchmaking_matches WHERE match_id = $1",
        [expiredClaim[0]!.matchId],
      );
      assert.deepEqual(stillPending.rows[0], {
        status: "allocation_pending",
        server_instance_id: null,
      });

      // An expired worker lease can be reclaimed without an explicit failure callback.
      for (let i = 0; i < 10; i += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const leaseOwnerA = await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      });
      assert.equal(leaseOwnerA.length, 1);
      await pool.query(
        "UPDATE matchmaking_matches SET locked_until = clock_timestamp() - interval '1 second' WHERE match_id = $1",
        [leaseOwnerA[0]!.matchId],
      );
      const leaseOwnerB = await matches.claimPendingMatches({
        workerId: workerB, limit: 1, leaseSeconds: 30,
      });
      assert.equal(leaseOwnerB.length, 1);
      assert.equal(leaseOwnerB[0]!.matchId, leaseOwnerA[0]!.matchId);
      assert.notEqual(leaseOwnerB[0]!.leaseToken, leaseOwnerA[0]!.leaseToken);
      assert.equal(
        await matches.completeAllocation(leaseOwnerA[0]!.matchId, leaseOwnerA[0]!.leaseToken, serverId),
        false,
      );
      assert.equal(await matches.failAllocation({
        matchId: leaseOwnerA[0]!.matchId,
        leaseToken: leaseOwnerA[0]!.leaseToken,
        retryable: true,
        maxAttempts: 12,
        retryDelaySeconds: 5,
        errorCode: "stale_worker_failure",
      }), "lease_lost");
      assert.equal(
        await matches.completeAllocation(leaseOwnerB[0]!.matchId, leaseOwnerB[0]!.leaseToken, serverId),
        true,
      );
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });
