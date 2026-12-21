import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchmakingTicketStore } from "./postgres-matchmaking-ticket-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL matchmaking tickets are session-account scoped, idempotent and concurrency safe",
  { skip: !databaseUrl }, async () => {
    const schema = "psz_matchmaking_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl, max: 6, options: "-c search_path=" + schema,
    });
    try {
      for (const migrationName of [
        "004_match_allocations.sql", "013_session_rate_limits.sql", "014_dedicated_server_registry.sql",
        "028_matchmaking_tickets.sql", "029_matchmaking_match_formation.sql", "061_rename_matchmaking_playlist_to_containment.sql", "030_trusted_match_lifecycle_start_and_lease.sql", "031_trusted_match_completion_and_allocation_release.sql",
      ]) {
        const sql = await readFile(new URL("../migrations/" + migrationName, import.meta.url), "utf8");
        await pool.query(sql);
      }
      const store = new PostgresMatchmakingTicketStore(pool, 60);
      const command = {
        accountId: "psz-account-1",
        requestId: "request-1",
        region: "europe" as const,
        playlist: "containment",
        buildId: "psz-0.1.0",
      };

      const created = await store.enqueue(command);
      assert.equal(created.status, "created");
      if (created.status !== "created") throw new Error("Expected created ticket.");
      assert.equal(created.ticket.status, "waiting");
      assert.equal(created.ticket.accountId, command.accountId);
      assert.equal(created.ticket.region, "europe");
      assert.ok(Date.parse(created.ticket.expiresAt) > Date.now());

      const retry = await store.enqueue(command);
      assert.deepEqual(retry, { status: "existing", ticket: created.ticket });

      await assert.rejects(
        store.enqueue({ ...command, playlist: "biohazard" }),
        { name: "TypeError", message: "Invalid matchmaking ticket command." },
      );
      await assert.rejects(
        store.enqueue({ ...command, playlist: "mutation-wars" }),
        { name: "TypeError", message: "Invalid matchmaking ticket command." },
      );
      assert.deepEqual(await store.enqueue({ ...command, buildId: "psz-0.2.0" }), {
        status: "request_conflict",
      });

      const duplicate = await store.enqueue({ ...command, requestId: "request-2" });
      assert.equal(duplicate.status, "already_queued");
      if (duplicate.status !== "already_queued") throw new Error("Expected active queue conflict.");
      assert.equal(duplicate.ticket.ticketId, created.ticket.ticketId);

      assert.deepEqual(await store.findCurrent(command.accountId), created.ticket);
      assert.equal(await store.findCurrent("psz-account-other"), null);

      const concurrentAccount = "psz-account-concurrent";
      const concurrent = await Promise.all([
        store.enqueue({ ...command, accountId: concurrentAccount, requestId: "parallel-a" }),
        store.enqueue({ ...command, accountId: concurrentAccount, requestId: "parallel-b" }),
      ]);
      assert.equal(concurrent.filter(item => item.status === "created").length, 1);
      assert.equal(concurrent.filter(item => item.status === "already_queued").length, 1);

      assert.equal(await store.cancel(command.accountId), "cancelled");
      assert.equal(await store.findCurrent(command.accountId), null);
      const afterCancel = await store.enqueue({ ...command, requestId: "request-after-cancel" });
      assert.equal(afterCancel.status, "created");
      if (afterCancel.status !== "created") throw new Error("Expected a new ticket after cancellation.");
      assert.equal(await store.cancel("psz-account-never-queued"), "not_found");

      // The ticket expires after cancel's cleanup UPDATE but before its cancellation UPDATE.
      const cancelExpiryAccount = "psz-account-cancel-expiry-race";
      const cancelExpiryTicket = await store.enqueue({
        ...command, accountId: cancelExpiryAccount, requestId: "cancel-expiry-race",
      });
      assert.equal(cancelExpiryTicket.status, "created");
      await pool.query(
        "UPDATE matchmaking_tickets SET expires_at = clock_timestamp() + interval '150 milliseconds' " +
        "WHERE ticket_id = $1::uuid",
        [cancelExpiryTicket.ticket.ticketId],
      );
      const cancelExpiryPool = {
        connect: async () => {
          const client = await pool.connect();
          let delayed = false;
          return {
            query: async (...args: Parameters<typeof client.query>) => {
              const result = await client.query(...args);
              if (!delayed && typeof args[0] === "string" &&
                  args[0].startsWith("UPDATE matchmaking_tickets SET status = 'expired'")) {
                delayed = true;
                await pool.query("SELECT pg_sleep(0.3)");
              }
              return result;
            },
            release: () => client.release(),
          };
        },
      } as unknown as Pool;
      assert.equal(await new PostgresMatchmakingTicketStore(cancelExpiryPool).cancel(cancelExpiryAccount), "not_found");
      const cancelExpiryState = await pool.query<{ status: string }>(
        "SELECT status FROM matchmaking_tickets WHERE ticket_id = $1::uuid",
        [cancelExpiryTicket.ticket.ticketId],
      );
      assert.equal(cancelExpiryState.rows[0]?.status, "expired",
        "cancel must persist expiry when the ticket crosses its deadline after cleanup");

      const matchId = randomUUID();
      const serverInstanceId = randomUUID();
      await pool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, heartbeat_token_hash, status) " +
        "VALUES ($1::uuid, $2, 'europe', 'psz-0.1.0', 7777, 10, $3, 'allocated')",
        [serverInstanceId, "provider-" + serverInstanceId, "a".repeat(64)],
      );
      await pool.query(
        "INSERT INTO matchmaking_matches (match_id, playlist, region, build_id, allocation_expires_at) " +
        "VALUES ($1, 'containment', 'europe', 'psz-0.1.0', clock_timestamp() + interval '15 minutes')",
        [matchId],
      );
      await pool.query(
        "INSERT INTO matchmaking_match_players (match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
        "VALUES ($1, $2, $3, 'allocation-match-test', 0, 0)",
        [matchId, afterCancel.ticket.ticketId, command.accountId],
      );
      await pool.query(
        "UPDATE matchmaking_tickets SET status = 'matched', match_id = $2 WHERE ticket_id = $1",
        [afterCancel.ticket.ticketId, matchId],
      );
      assert.equal(await store.cancel(command.accountId), "not_waiting");
      const matched = await store.findCurrent(command.accountId);
      assert.equal(matched?.status, "matched");
      assert.equal(matched?.matchId, matchId);
      assert.deepEqual(await store.enqueue({ ...command, requestId: "queue-during-match" }), {
        status: "already_in_match", matchId, matchStatus: "allocation_pending",
      });
      await pool.query(
        "UPDATE matchmaking_matches SET status = 'in_progress', server_instance_id = $2::uuid, " +
        "allocated_at = clock_timestamp(), started_at = clock_timestamp(), " +
        "allocation_expires_at = clock_timestamp() - interval '1 second', " +
        "lease_expires_at = clock_timestamp() + interval '120 seconds' WHERE match_id = $1::uuid",
        [matchId, serverInstanceId],
      );
      assert.deepEqual(await store.enqueue({ ...command, requestId: "queue-during-live-match" }), {
        status: "already_in_match", matchId, matchStatus: "in_progress",
      });
      await pool.query(
        "UPDATE matchmaking_matches SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE match_id = $1::uuid",
        [matchId],
      );
      assert.equal((await store.enqueue({ ...command, requestId: "queue-after-lease-expiry" })).status, "created");
      await pool.query(
        "UPDATE matchmaking_matches SET status = 'completed', completed_at = clock_timestamp(), " +
        "lease_expires_at = NULL WHERE match_id = $1::uuid",
        [matchId],
      );
      const currentAfterCompletion = await store.findCurrent(command.accountId);
      assert.equal(currentAfterCompletion?.status, "waiting",
        "a completed historical match must not be returned as the current active ticket");
      assert.equal(currentAfterCompletion?.matchId, null);

      // A ticket can expire after the cleanup UPDATE but before the lookup SELECT.
      const expiryRaceAccount = "psz-account-expiry-race";
      const expiryRaceTicket = await store.enqueue({
        ...command, accountId: expiryRaceAccount, requestId: "expiry-race",
      });
      assert.equal(expiryRaceTicket.status, "created");
      const expiryRacePool = {
        query: async (...args: Parameters<Pool["query"]>) => {
          const result = await pool.query(...args);
          if (typeof args[0] === "string" &&
              args[0].startsWith("UPDATE matchmaking_tickets SET status = 'expired'")) {
            await pool.query(
              "UPDATE matchmaking_tickets SET created_at = clock_timestamp() - interval '2 seconds', " +
              "expires_at = clock_timestamp() - interval '1 second' " +
              "WHERE account_id = $1 AND status = 'waiting'",
              [expiryRaceAccount],
            );
          }
          return result;
        },
      } as unknown as Pool;
      assert.equal(
        await new PostgresMatchmakingTicketStore(expiryRacePool).findCurrent(expiryRaceAccount),
        null,
        "findCurrent must recheck expiry in its SELECT after the cleanup statement",
      );

      // Enqueue can race with expiry after its first cleanup and active-ticket lookup.
      const enqueueRaceAccount = "psz-account-enqueue-expiry-race";
      const enqueueRaceSeed = await store.enqueue({
        ...command, accountId: enqueueRaceAccount, requestId: "enqueue-expiry-seed",
      });
      assert.equal(enqueueRaceSeed.status, "created");
      const enqueueRacePool = {
        connect: async () => {
          const client = await pool.connect();
          let injected = false;
          return {
            query: async (...args: Parameters<typeof client.query>) => {
              const result = await client.query(...args);
              if (!injected && typeof args[0] === "string" &&
                  args[0].startsWith("UPDATE matchmaking_tickets SET status = 'expired'")) {
                injected = true;
                await pool.query(
                  "UPDATE matchmaking_tickets SET created_at = clock_timestamp() - interval '2 seconds', " +
                  "expires_at = clock_timestamp() - interval '1 second' " +
                  "WHERE account_id = $1 AND status = 'waiting'",
                  [enqueueRaceAccount],
                );
              }
              return result;
            },
            release: () => client.release(),
          };
        },
      } as unknown as Pool;
      const afterExpiryRace = await new PostgresMatchmakingTicketStore(enqueueRacePool).enqueue({
        ...command, accountId: enqueueRaceAccount, requestId: "enqueue-expiry-retry",
      });
      assert.equal(afterExpiryRace.status, "created",
        "enqueue must retry after an expired waiting ticket conflicts with the partial unique index");
      const expiryRaceRows = await pool.query<{ status: string; request_id: string }>(
        "SELECT status, request_id FROM matchmaking_tickets WHERE account_id = $1 ORDER BY created_at",
        [enqueueRaceAccount],
      );
      assert.deepEqual(expiryRaceRows.rows.map(row => [row.request_id, row.status]), [
        ["enqueue-expiry-seed", "expired"],
        ["enqueue-expiry-retry", "waiting"],
      ]);

      // Reusing an expired requestId returns its original result; a new requestId starts a new attempt.
      const expiredRequestRetry = await store.enqueue({
        ...command, accountId: expiryRaceAccount, requestId: "expiry-race",
      });
      assert.equal(expiredRequestRetry.status, "existing");
      if (expiredRequestRetry.status !== "existing") {
        throw new Error("Expected the original expired request to remain idempotent.");
      }
      assert.equal(expiredRequestRetry.ticket.ticketId, expiryRaceTicket.ticket.ticketId);
      assert.equal(expiredRequestRetry.ticket.status, "expired");

      const freshRequestRetry = await store.enqueue({
        ...command, accountId: expiryRaceAccount, requestId: "expiry-race-new",
      });
      assert.equal(freshRequestRetry.status, "created",
        "a new requestId must create a new ticket after the prior request expires");
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });
