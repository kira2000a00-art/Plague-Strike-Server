import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";
import { PostgresMatchmakingTicketStore } from "./postgres-matchmaking-ticket-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL forms only complete Containment 5v5 matches and fences allocation retries",
  { skip: !databaseUrl }, async () => {
    const schema = "psz_match_formation_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({ connectionString: databaseUrl, max: 8, options: "-c search_path=" + schema });
    try {
      for (const name of [
        "001_admission_store.sql", "004_match_allocations.sql",
        "013_session_rate_limits.sql", "014_dedicated_server_registry.sql",
        "022_server_process_credentials.sql", "023_bind_admission_to_server_process_generation.sql",
        "028_matchmaking_tickets.sql", "029_matchmaking_match_formation.sql",
      ]) {
        await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
      }

      const legacyTicketId = randomUUID();
      const legacyMatchId = randomUUID();
      await pool.query(
        "INSERT INTO matchmaking_tickets (ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1::uuid, 'psz-account-legacy', 'legacy-request', 'europe', 'mutation-wars', 'psz-0.1.0', " +
        "clock_timestamp() + INTERVAL '3 minutes')",
        [legacyTicketId],
      );
      await pool.query(
        "INSERT INTO matchmaking_matches (match_id, playlist, region, build_id, allocation_expires_at) " +
        "VALUES ($1::uuid, 'mutation-wars', 'europe', 'psz-0.1.0', clock_timestamp() + INTERVAL '15 minutes')",
        [legacyMatchId],
      );
      await pool.query(await readFile(
        new URL("../migrations/061_rename_matchmaking_playlist_to_containment.sql", import.meta.url), "utf8",
      ));
      const renamed = await pool.query<{ ticket_playlist: string; match_playlist: string }>(
        "SELECT ticket.playlist AS ticket_playlist, match_record.playlist AS match_playlist " +
        "FROM matchmaking_tickets AS ticket CROSS JOIN matchmaking_matches AS match_record " +
        "WHERE ticket.ticket_id = $1::uuid AND match_record.match_id = $2::uuid",
        [legacyTicketId, legacyMatchId],
      );
      assert.deepEqual(renamed.rows[0], {
        ticket_playlist: "containment",
        match_playlist: "containment",
      });
      await pool.query("DELETE FROM matchmaking_matches WHERE match_id = $1::uuid", [legacyMatchId]);
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = $1::uuid", [legacyTicketId]);

      await pool.query(await readFile(
        new URL("../migrations/030_trusted_match_lifecycle_start_and_lease.sql", import.meta.url), "utf8",
      ));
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
      for (let i = 0; i < 10; i += 1) {
        await pool.query(
          "INSERT INTO matchmaking_tickets " +
          "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
          "VALUES ($1::uuid, $2, $3, 'europe', 'biohazard', 'psz-0.1.0', " +
          "clock_timestamp() + INTERVAL '3 minutes')",
          [randomUUID(), "unsupported-account-" + i, "unsupported-request-" + i],
        );
      }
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
      // A live lease alone must not complete a match before all canonical reservations exist.
      assert.equal(await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId), false);
      await pool.query(
        "UPDATE server_instances SET status = 'allocated' WHERE server_instance_id = $1::uuid",
        [serverId],
      );
      await pool.query(
        "INSERT INTO match_allocations " +
        "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
        "SELECT player.allocation_request_id, player.account_id, player.match_id, $2::uuid::text, " +
        "server.process_generation, match_record.allocation_expires_at " +
        "FROM matchmaking_match_players AS player " +
        "JOIN matchmaking_matches AS match_record ON match_record.match_id = player.match_id " +
        "JOIN server_instances AS server ON server.server_instance_id = $2::uuid " +
        "WHERE player.match_id = $1::uuid",
        [claimed.matchId, serverId],
      );
      await pool.query(
        "UPDATE server_instances SET last_heartbeat_at = clock_timestamp() - interval '2 minutes' " +
        "WHERE server_instance_id = $1::uuid",
        [serverId],
      );
      assert.equal(await matches.completeAllocation(
        claimed.matchId, retry[0]!.leaseToken, serverId,
      ), false);
      await pool.query(
        "UPDATE server_instances SET last_heartbeat_at = clock_timestamp() " +
        "WHERE server_instance_id = $1::uuid",
        [serverId],
      );
      await pool.query(
        "UPDATE server_instances SET process_generation = 2 WHERE server_instance_id = $1::uuid",
        [serverId],
      );
      assert.equal(await matches.completeAllocation(
        claimed.matchId, retry[0]!.leaseToken, serverId,
      ), false);
      await pool.query(
        "UPDATE server_instances SET process_generation = 1 WHERE server_instance_id = $1::uuid",
        [serverId],
      );
      const mismatchedServerId = randomUUID();
      await pool.query(
        "UPDATE match_allocations SET server_instance_id = $2 " +
        "WHERE match_id = $1 AND account_id = (" +
        "SELECT account_id FROM match_allocations WHERE match_id = $1 LIMIT 1)",
        [claimed.matchId, mismatchedServerId],
      );
      assert.equal(await matches.completeAllocation(
        claimed.matchId, retry[0]!.leaseToken, serverId,
      ), false);
      await pool.query(
        "UPDATE match_allocations SET server_instance_id = $2 WHERE match_id = $1",
        [claimed.matchId, serverId],
      );
      await pool.query(
        "UPDATE match_allocations SET expires_at = clock_timestamp() - interval '1 second' " +
        "WHERE match_id = $1 AND account_id = (" +
        "SELECT account_id FROM match_allocations WHERE match_id = $1 LIMIT 1)",
        [claimed.matchId],
      );
      assert.equal(await matches.completeAllocation(
        claimed.matchId, retry[0]!.leaseToken, serverId,
      ), false);
      await pool.query(
        "UPDATE match_allocations SET expires_at = (" +
        "SELECT allocation_expires_at FROM matchmaking_matches WHERE match_id = $1::uuid) " +
        "WHERE match_id = $1",
        [claimed.matchId],
      );
      assert.equal(
        await matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, randomUUID()),
        false,
      );
      const concurrentCompletions = await Promise.all([
        matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId),
        matches.completeAllocation(claimed.matchId, retry[0]!.leaseToken, serverId),
      ]);
      assert.equal(concurrentCompletions.filter(Boolean).length, 1);
      assert.equal(concurrentCompletions.filter(value => !value).length, 1);
      const final = await pool.query<{ status: string; server_instance_id: string }>(
        "SELECT status, server_instance_id FROM matchmaking_matches WHERE match_id = $1",
        [claimed.matchId],
      );
      assert.deepEqual(final.rows[0], { status: "allocated", server_instance_id: serverId });
      assert.equal((await matches.claimPendingMatches({ workerId: workerA, limit: 10, leaseSeconds: 30 })).length, 0);

      // A worker that disappears must lose its lease; another worker can reclaim
      // the same still-live match without an explicit failAllocation callback.
      for (let index = 0; index < 10; index += 1) await addTicket();
      assert.equal(await matches.formReadyMatches(), 1);
      const leaseOwnerA = await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      });
      assert.equal(leaseOwnerA.length, 1);
      const expiredLeaseClaim = leaseOwnerA[0]!;
      await pool.query(
        "UPDATE matchmaking_matches SET locked_until = clock_timestamp() - interval '1 second', " +
        "available_at = clock_timestamp() - interval '1 second' WHERE match_id = $1::uuid",
        [expiredLeaseClaim.matchId],
      );
      const leaseState = await pool.query<{ lease_expired: boolean; allocation_open: boolean }>(
        "SELECT locked_until <= clock_timestamp() AS lease_expired, " +
        "allocation_expires_at > clock_timestamp() AS allocation_open " +
        "FROM matchmaking_matches WHERE match_id = $1::uuid",
        [expiredLeaseClaim.matchId],
      );
      assert.deepEqual(leaseState.rows[0], { lease_expired: true, allocation_open: true });

      const leaseOwnerB = await matches.claimPendingMatches({
        workerId: workerB, limit: 1, leaseSeconds: 30,
      });
      assert.equal(leaseOwnerB.length, 1);
      assert.equal(leaseOwnerB[0]!.matchId, expiredLeaseClaim.matchId);
      assert.equal(leaseOwnerB[0]!.attempt, expiredLeaseClaim.attempt + 1);
      assert.notEqual(leaseOwnerB[0]!.leaseToken, expiredLeaseClaim.leaseToken);
      assert.equal(
        await matches.completeAllocation(expiredLeaseClaim.matchId, expiredLeaseClaim.leaseToken, randomUUID()),
        false,
      );
      assert.equal(await matches.failAllocation({
        matchId: expiredLeaseClaim.matchId,
        leaseToken: expiredLeaseClaim.leaseToken,
        retryable: true,
        maxAttempts: 12,
        retryDelaySeconds: 5,
        errorCode: "stale_worker_failure",
      }), "lease_lost");
      assert.equal(await matches.failAllocation({
        matchId: leaseOwnerB[0]!.matchId,
        leaseToken: leaseOwnerB[0]!.leaseToken,
        retryable: false,
        maxAttempts: 12,
        retryDelaySeconds: 5,
        errorCode: "test_cleanup",
      }), "failed");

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

      // If failure commits first, a delayed allocator must observe the failed
      // canonical match and must not reserve a server or create player allocations.
      const lateAllocationServerId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1, $2, 'europe', 'psz-0.1.0', 7780, 10, 'ready', 1, clock_timestamp(), $3, 1)",
        [lateAllocationServerId, "late-allocation-provider-" + lateAllocationServerId, "d".repeat(64)],
      );
      const lateAllocation = await new PostgresMatchAllocationStore(pool, 90).allocateMatch({
        matchId: secondClaim[0]!.matchId,
        region: secondClaim[0]!.region,
        buildId: secondClaim[0]!.buildId,
        accountIds: secondClaim[0]!.players.map(player => player.accountId),
        allocationRequestIds: secondClaim[0]!.players.map(player => player.allocationRequestId),
        expiresAtSeconds: secondClaim[0]!.allocationExpiresAtSeconds,
      });
      assert.deepEqual(lateAllocation, { status: "allocation_conflict" });
      const lateAllocationState = await pool.query<{ count: number; status: string }>(
        "SELECT COUNT(allocation.allocation_request_id)::int AS count, server.status " +
        "FROM server_instances AS server LEFT JOIN match_allocations AS allocation " +
        "ON allocation.server_instance_id = server.server_instance_id::text AND allocation.match_id = $2 " +
        "WHERE server.server_instance_id = $1::uuid GROUP BY server.status",
        [lateAllocationServerId, secondClaim[0]!.matchId],
      );
      assert.deepEqual(lateAllocationState.rows[0], { count: 0, status: "ready" });

      // Deadline expiry must wait for an allocator that already owns the match fence.
      for (let index = 0; index < 10; index += 1) {
        await addTicket({ region: "asia", buildId: "deadline-race-build" });
      }
      assert.equal(await matches.formReadyMatches(), 1);
      const deadlineRaceClaim = await matches.claimPendingMatches({
        workerId: workerB, limit: 1, leaseSeconds: 60,
      });
      assert.equal(deadlineRaceClaim.length, 1);
      const deadlineRaceMatch = deadlineRaceClaim[0]!;
      await pool.query(
        "UPDATE matchmaking_matches SET allocation_expires_at = clock_timestamp() - interval '1 second', " +
        "locked_until = clock_timestamp() - interval '1 second' WHERE match_id = $1::uuid",
        [deadlineRaceMatch.matchId],
      );

      let resumeDeadlineRaceAllocator!: () => void;
      const deadlineRaceAllocatorResume = new Promise<void>(resolve => {
        resumeDeadlineRaceAllocator = resolve;
      });
      let notifyDeadlineRaceAllocatorLocked!: () => void;
      const deadlineRaceAllocatorLocked = new Promise<void>(resolve => {
        notifyDeadlineRaceAllocatorLocked = resolve;
      });
      const gatedDeadlineRaceAllocatorPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (sql: string, values?: unknown[]) => {
              const result = await client.query(sql, values as never);
              if (sql.includes("pg_advisory_xact_lock(hashtextextended($1, 0))") &&
                  values?.[0] === "match:" + deadlineRaceMatch.matchId) {
                notifyDeadlineRaceAllocatorLocked();
                await deadlineRaceAllocatorResume;
              }
              return result;
            },
            release: () => client.release(),
          };
        },
      } as unknown as Pool;
      const deadlineRaceAllocator = new PostgresMatchAllocationStore(
        gatedDeadlineRaceAllocatorPool, 90,
      ).allocateMatch({
        matchId: deadlineRaceMatch.matchId,
        region: deadlineRaceMatch.region,
        buildId: deadlineRaceMatch.buildId,
        accountIds: deadlineRaceMatch.players.map(player => player.accountId),
        allocationRequestIds: deadlineRaceMatch.players.map(player => player.allocationRequestId),
        expiresAtSeconds: deadlineRaceMatch.allocationExpiresAtSeconds,
      });
      await deadlineRaceAllocatorLocked;

      let notifyDeadlineRaceClaimLockAttempt!: () => void;
      const deadlineRaceClaimLockAttempt = new Promise<void>(resolve => {
        notifyDeadlineRaceClaimLockAttempt = resolve;
      });
      const gatedDeadlineRaceClaimPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (sql: string, values?: unknown[]) => {
              if (sql.includes("pg_advisory_xact_lock(hashtextextended($1, 0))") &&
                  values?.[0] === "match:" + deadlineRaceMatch.matchId) {
                notifyDeadlineRaceClaimLockAttempt();
              }
              return client.query(sql, values as never);
            },
            release: () => client.release(),
          };
        },
      } as unknown as Pool;
      const deadlineRaceExpiry = new PostgresMatchmakingMatchStore(
        gatedDeadlineRaceClaimPool,
      ).claimPendingMatches({ workerId: workerA, limit: 1, leaseSeconds: 30 });
      await deadlineRaceClaimLockAttempt;
      resumeDeadlineRaceAllocator();

      assert.deepEqual(await deadlineRaceAllocator, { status: "allocation_conflict" });
      assert.deepEqual(await deadlineRaceExpiry, []);
      const deadlineRaceFinal = await pool.query<{
        status: string; last_error_code: string; allocation_count: number; expired_ticket_count: number;
      }>(
        "SELECT match_record.status, match_record.last_error_code, " +
        "(SELECT COUNT(*)::int FROM match_allocations WHERE match_id = match_record.match_id::text) AS allocation_count, " +
        "(SELECT COUNT(*)::int FROM matchmaking_tickets WHERE ticket_id IN " +
        "(SELECT ticket_id FROM matchmaking_match_players WHERE match_id = match_record.match_id) " +
        "AND status = 'expired' AND match_id IS NULL) AS expired_ticket_count " +
        "FROM matchmaking_matches AS match_record WHERE match_record.match_id = $1::uuid",
        [deadlineRaceMatch.matchId],
      );
      assert.deepEqual(deadlineRaceFinal.rows[0], {
        status: "failed",
        last_error_code: "allocation_window_expired",
        allocation_count: 0,
        expired_ticket_count: 10,
      });

      // An active worker lease must not permit completion beyond the match admission deadline.
      for (let index = 0; index < 10; index += 1) {
        await addTicket({ region: "asia", buildId: "deadline-build" });
      }
      assert.equal(await matches.formReadyMatches(), 1);
      const deadlineClaim = await matches.claimPendingMatches({
        workerId: workerB, limit: 1, leaseSeconds: 60,
      });
      assert.equal(deadlineClaim.length, 1);
      const deadlineServerId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1, $2, 'asia', 'deadline-build', 7781, 10, 'ready', 1, clock_timestamp(), $3, 1)",
        [deadlineServerId, "deadline-provider-" + deadlineServerId, "b".repeat(64)],
      );
      await pool.query(
        "UPDATE matchmaking_matches SET allocation_expires_at = clock_timestamp() - interval '1 second' " +
        "WHERE match_id = $1::uuid",
        [deadlineClaim[0]!.matchId],
      );
      assert.equal(await matches.completeAllocation(
        deadlineClaim[0]!.matchId, deadlineClaim[0]!.leaseToken, deadlineServerId,
      ), false);
      const deadlineStillPending = await pool.query<{ status: string }>(
        "SELECT status FROM matchmaking_matches WHERE match_id = $1::uuid",
        [deadlineClaim[0]!.matchId],
      );
      assert.equal(deadlineStillPending.rows[0]?.status, "allocation_pending");
      await pool.query(
        "UPDATE matchmaking_matches SET locked_until = clock_timestamp() - interval '1 second' " +
        "WHERE match_id = $1::uuid",
        [deadlineClaim[0]!.matchId],
      );
      assert.equal((await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      })).length, 0);
      const deadlineFailed = await pool.query<{ status: string; last_error_code: string }>(
        "SELECT status, last_error_code FROM matchmaking_matches WHERE match_id = $1::uuid",
        [deadlineClaim[0]!.matchId],
      );
      assert.deepEqual(deadlineFailed.rows[0], {
        status: "failed",
        last_error_code: "allocation_window_expired",
      });
      const deadlineTickets = await pool.query<{ status: string; match_id: string | null; count: number }>(
        "SELECT status, match_id, COUNT(*)::int AS count FROM matchmaking_tickets " +
        "WHERE ticket_id IN (SELECT ticket_id FROM matchmaking_match_players WHERE match_id = $1::uuid) " +
        "GROUP BY status, match_id",
        [deadlineClaim[0]!.matchId],
      );
      assert.deepEqual(deadlineTickets.rows, [{ status: "expired", match_id: null, count: 10 }]);

      // Recover a committed ten-player allocation after its original worker lease is lost.
      for (let index = 0; index < 10; index += 1) {
        await addTicket({ region: "asia", buildId: "recovery-build" });
      }
      assert.equal(await matches.formReadyMatches(), 1);
      // Keep sub-second precision in the canonical deadline; worker leases intentionally
      // carry whole epoch seconds and allocation expiry must be floored, never rounded up.
      await pool.query(
        "UPDATE matchmaking_matches SET allocation_expires_at = " +
        "date_trunc('second', clock_timestamp()) + interval '15 minutes 900 milliseconds' " +
        "WHERE build_id = 'recovery-build' AND status = 'allocation_pending'",
      );
      const firstRecoveryClaim = await matches.claimPendingMatches({
        workerId: workerA, limit: 1, leaseSeconds: 30,
      });
      assert.equal(firstRecoveryClaim.length, 1);
      const recoveryMatch = firstRecoveryClaim[0]!;
      const recoveryServerId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1, $2, 'asia', 'recovery-build', 7782, 10, 'ready', 1, clock_timestamp(), $3, 1)",
        [recoveryServerId, "recovery-provider-" + recoveryServerId, "c".repeat(64)],
      );
      const allocator = new PostgresMatchAllocationStore(pool, 90);
      const firstAllocation = await allocator.allocateMatch({
        matchId: recoveryMatch.matchId,
        region: recoveryMatch.region,
        buildId: recoveryMatch.buildId,
        accountIds: recoveryMatch.players.map(player => player.accountId),
        allocationRequestIds: recoveryMatch.players.map(player => player.allocationRequestId),
        expiresAtSeconds: recoveryMatch.allocationExpiresAtSeconds,
      });
      assert.deepEqual(firstAllocation, {
        status: "allocated",
        serverInstanceId: recoveryServerId,
        allocations: recoveryMatch.players.map(player => ({
          accountId: player.accountId,
          allocationRequestId: player.allocationRequestId,
        })),
      });
      await pool.query(
        "UPDATE matchmaking_matches SET locked_until = clock_timestamp() - interval '1 second' " +
        "WHERE match_id = $1::uuid",
        [recoveryMatch.matchId],
      );
      assert.equal(await matches.completeAllocation(
        recoveryMatch.matchId, recoveryMatch.leaseToken, recoveryServerId,
      ), false);
      const successorClaim = await matches.claimPendingMatches({
        workerId: workerB, limit: 1, leaseSeconds: 30,
      });
      assert.equal(successorClaim.length, 1);
      assert.equal(successorClaim[0]?.matchId, recoveryMatch.matchId);
      assert.notEqual(successorClaim[0]?.leaseToken, recoveryMatch.leaseToken);
      const recoveredAllocation = await allocator.allocateMatch({
        matchId: successorClaim[0]!.matchId,
        region: successorClaim[0]!.region,
        buildId: successorClaim[0]!.buildId,
        accountIds: successorClaim[0]!.players.map(player => player.accountId),
        allocationRequestIds: successorClaim[0]!.players.map(player => player.allocationRequestId),
        expiresAtSeconds: successorClaim[0]!.allocationExpiresAtSeconds,
      });
      assert.deepEqual(recoveredAllocation, firstAllocation);
      // A delayed failure from the current lease must not invalidate an
      // allocation that another worker already committed.
      assert.equal(await matches.failAllocation({
        matchId: successorClaim[0]!.matchId,
        leaseToken: successorClaim[0]!.leaseToken,
        retryable: false,
        maxAttempts: 12,
        retryDelaySeconds: 5,
        errorCode: "allocation_conflict",
      }), "lease_lost");
      const committedReservations = await pool.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM match_allocations " +
        "WHERE match_id = $1 AND status = 'allocated'",
        [successorClaim[0]!.matchId],
      );
      assert.equal(committedReservations.rows[0]?.count, 10);
      assert.equal(await matches.completeAllocation(
        successorClaim[0]!.matchId, successorClaim[0]!.leaseToken, recoveryServerId,
      ), true);
      const recoveredMatchState = await pool.query<{ status: string; server_instance_id: string }>(
        "SELECT status, server_instance_id FROM matchmaking_matches WHERE match_id = $1::uuid",
        [recoveryMatch.matchId],
      );
      assert.deepEqual(recoveredMatchState.rows[0], {
        status: "allocated",
        server_instance_id: recoveryServerId,
      });

      // A concurrent enqueue must serialize with formation for the same account.
      for (let index = 0; index < 10; index += 1) {
        await tickets.enqueue({
          accountId: "race-account-" + String(index).padStart(2, "0"),
          requestId: "race-original-" + index,
          region: "asia",
          playlist: "containment",
          buildId: "race-build",
        });
      }

      let resumeEnqueue!: () => void;
      const enqueueResume = new Promise<void>(resolve => { resumeEnqueue = resolve; });
      let notifyEnqueuePaused!: () => void;
      const enqueuePaused = new Promise<void>(resolve => { notifyEnqueuePaused = resolve; });
      const gatedEnqueuePool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (sql: string, values?: unknown[]) => {
              const result = await client.query(sql, values as never);
              if (sql.includes("FROM matchmaking_match_players AS player")) {
                notifyEnqueuePaused();
                await enqueueResume;
              }
              return result;
            },
            release: () => client.release(),
          };
        },
      } as unknown as Pool;
      const racingEnqueue = new PostgresMatchmakingTicketStore(gatedEnqueuePool).enqueue({
        accountId: "race-account-00",
        requestId: "race-retry",
        region: "asia",
        playlist: "containment",
        buildId: "race-build",
      });
      await enqueuePaused;

      let notifyFormationLockAttempt!: () => void;
      const formationLockAttempt = new Promise<void>(resolve => {
        notifyFormationLockAttempt = resolve;
      });
      const gatedFormationPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (sql: string, values?: unknown[]) => {
              if (sql.includes("pg_advisory_xact_lock(hashtextextended($1, 0))") &&
                  values?.[0] === "matchmaking-account:race-account-00") {
                notifyFormationLockAttempt();
              }
              return client.query(sql, values as never);
            },
            release: () => client.release(),
          };
        },
      } as unknown as Pool;
      const racingFormation = new PostgresMatchmakingMatchStore(gatedFormationPool).formReadyMatches();
      await formationLockAttempt;
      resumeEnqueue();

      const enqueueDuringFormation = await racingEnqueue;
      assert.equal(enqueueDuringFormation.status, "already_queued");
      assert.equal(await racingFormation, 1);
      const raceAccountTickets = await pool.query<{ status: string; count: string }>(
        "SELECT status, count(*)::text AS count FROM matchmaking_tickets " +
        "WHERE account_id = 'race-account-00' GROUP BY status",
      );
      assert.deepEqual(raceAccountTickets.rows, [{ status: "matched", count: "1" }]);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });
