import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";
import { PostgresMatchmakingTicketStore } from "./postgres-matchmaking-ticket-store.js";
import type { MatchmakingRegion } from "./postgres-matchmaking-ticket-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL forms only complete Mutation Wars 5v5 matches and fences allocation retries",
  { skip: !databaseUrl }, async () => {
    const schema = "psz_match_formation_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({ connectionString: databaseUrl, max: 8, options: "-c search_path=" + schema });
    try {
      for (const name of [
        "013_session_rate_limits.sql", "014_dedicated_server_registry.sql",
        "022_server_process_credentials.sql", "028_matchmaking_tickets.sql", "029_matchmaking_match_formation.sql",
        "030_trusted_match_lifecycle_start_and_lease.sql",
      ]) {
        await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
      }
      const tickets = new PostgresMatchmakingTicketStore(pool, 180);
      const matches = new PostgresMatchmakingMatchStore(pool);
      let serial = 0;
      async function addTicket(group: { playlist?: string; region?: MatchmakingRegion; buildId?: string } = {}) {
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

      for (let i = 0; i < 9; i += 1) await addTicket();
      for (let i = 0; i < 10; i += 1) await addTicket({ playlist: "biohazard" });
      for (let i = 0; i < 9; i += 1) await addTicket({ buildId: "psz-0.2.0", region: "asia" });
      await addTicket({ buildId: "psz-0.2.0" });
      assert.equal(await matches.formReadyMatches(), 0);

      for (let i = 0; i < 10; i += 1) await addTicket();

      // Match formation must take the same account lock as queue intake before
      // it locks/changes the ticket row. Holding that lock must therefore block
      // formation instead of allowing an enqueue/formation race.
      const accountLock = await pool.connect();
      await accountLock.query("BEGIN");
      await accountLock.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["matchmaking-account:match-account-1"],
      );
      let formationSettled = false;
      const formationPromise = matches.formReadyMatches().then(value => {
        formationSettled = true;
        return value;
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(formationSettled, false,
        "formation must wait for the account-scoped queue lock");
      await accountLock.query("COMMIT");
      accountLock.release();
      const formed = await formationPromise;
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

      // A held region/build lock must not block an independent queue.
      for (let i = 0; i < 10; i += 1) {
        await addTicket({ region: "europe", buildId: "psz-lock-a" });
        await addTicket({ region: "asia", buildId: "psz-lock-b" });
      }
      const heldGroupLock = await pool.connect();
      await heldGroupLock.query("BEGIN");
      await heldGroupLock.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["psz:mutation-wars:match-formation:europe:psz-lock-a"],
      );
      assert.equal(await matches.formReadyMatches(10), 1);
      const independentMatch = await pool.query<{ region: string; build_id: string }>(
        "SELECT region, build_id FROM matchmaking_matches WHERE build_id IN ('psz-lock-a', 'psz-lock-b')",
      );
      assert.deepEqual(independentMatch.rows, [{ region: "asia", build_id: "psz-lock-b" }]);
      await heldGroupLock.query("COMMIT");
      heldGroupLock.release();
      assert.equal(await matches.formReadyMatches(10), 1);
      const releasedGroupMatch = await pool.query<{ region: string; build_id: string }>(
        "SELECT region, build_id FROM matchmaking_matches WHERE build_id = 'psz-lock-a'",
      );
      assert.deepEqual(releasedGroupMatch.rows, [{ region: "europe", build_id: "psz-lock-a" }]);

      // Two workers racing for one queue may form the same ten tickets only once.
      for (let i = 0; i < 10; i += 1) {
        await addTicket({ region: "north_america", buildId: "psz-lock-c" });
      }
      const sameGroupRace = await Promise.all([
        matches.formReadyMatches(10),
        matches.formReadyMatches(10),
      ]);
      assert.equal(sameGroupRace[0]! + sameGroupRace[1]!, 1);
      const sameGroupMatches = await pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM matchmaking_matches WHERE region = 'north_america' AND build_id = 'psz-lock-c'",
      );
      assert.equal(sameGroupMatches.rows[0]?.count, "1");

      // Divide a multi-match batch fairly between two busy region/build
      // queues instead of allowing the oldest queue to monopolize the batch.
      for (let i = 0; i < 20; i += 1) {
        await addTicket({ region: "south_america", buildId: "psz-lock-d" });
        await addTicket({ region: "africa", buildId: "psz-lock-e" });
      }
      assert.equal(await matches.formReadyMatches(2), 2);
      const afterFirstCycle = await pool.query<{ region: string; build_id: string; count: string }>(
        "SELECT region, build_id, COUNT(*)::text AS count FROM matchmaking_matches " +
        "WHERE build_id IN ('psz-lock-d', 'psz-lock-e') GROUP BY region, build_id ORDER BY build_id",
      );
      assert.deepEqual(afterFirstCycle.rows, [
        { region: "south_america", build_id: "psz-lock-d", count: "1" },
        { region: "africa", build_id: "psz-lock-e", count: "1" },
      ]);
      assert.equal(await matches.formReadyMatches(2), 2);
      const afterSecondCycle = await pool.query<{ build_id: string; count: string }>(
        "SELECT build_id, COUNT(*)::text AS count FROM matchmaking_matches " +
        "WHERE build_id IN ('psz-lock-d', 'psz-lock-e') GROUP BY build_id ORDER BY build_id",
      );
      assert.deepEqual(afterSecondCycle.rows, [
        { build_id: "psz-lock-d", count: "2" },
        { build_id: "psz-lock-e", count: "2" },
      ]);

      // A single hot queue can use the full configured batch budget.
      for (let i = 0; i < 30; i += 1) {
        await addTicket({ region: "oceania", buildId: "psz-lock-f" });
      }
      assert.equal(await matches.formReadyMatches(10), 3);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });
