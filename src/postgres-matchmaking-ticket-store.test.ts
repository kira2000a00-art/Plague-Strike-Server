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
        "028_matchmaking_tickets.sql", "029_matchmaking_match_formation.sql", "030_trusted_match_lifecycle_start_and_lease.sql", "031_trusted_match_completion_and_allocation_release.sql",
      ]) {
        const sql = await readFile(new URL("../migrations/" + migrationName, import.meta.url), "utf8");
        await pool.query(sql);
      }
      const store = new PostgresMatchmakingTicketStore(pool, 60);
      const command = {
        accountId: "psz-account-1",
        requestId: "request-1",
        region: "europe" as const,
        playlist: "mutation-wars",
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

      // Simulate loss of the application acknowledgement after the ticket
      // INSERT and PostgreSQL COMMIT have completed. The same request ID must
      // resolve to the existing ticket on retry, never create a duplicate.
      const enqueueAckLossCommand = {
        ...command, accountId: "psz-account-enqueue-ack-loss", requestId: "enqueue-ack-loss",
      };
      let loseEnqueueCommitAcknowledgement = true;
      const enqueueAckLossPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number)[]) => {
              const result = await client.query(queryText, values);
              if (queryText.trim().toUpperCase() === "COMMIT" && loseEnqueueCommitAcknowledgement) {
                loseEnqueueCommitAcknowledgement = false;
                throw new Error("simulated lost enqueue COMMIT acknowledgement");
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const enqueueAckLossStore = new PostgresMatchmakingTicketStore(enqueueAckLossPool, 60);
      await assert.rejects(
        enqueueAckLossStore.enqueue(enqueueAckLossCommand),
        /simulated lost enqueue COMMIT acknowledgement/,
      );
      const enqueueAckRetry = await store.enqueue(enqueueAckLossCommand);
      assert.equal(enqueueAckRetry.status, "existing");
      if (enqueueAckRetry.status !== "existing") throw new Error("Expected existing ticket after lost acknowledgement.");
      const enqueueAckCount = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM matchmaking_tickets WHERE account_id = $1 AND request_id = $2",
        [enqueueAckLossCommand.accountId, enqueueAckLossCommand.requestId],
      );
      assert.equal(enqueueAckCount.rows[0]?.count, "1");

      assert.deepEqual(await store.enqueue({ ...command, playlist: "biohazard" }), {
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

      assert.equal(await store.cancel(command.accountId, command.requestId), "cancelled");
      assert.equal(await store.findCurrent(command.accountId), null);
      const afterCancel = await store.enqueue({ ...command, requestId: "request-after-cancel" });
      assert.equal(afterCancel.status, "created");
      if (afterCancel.status !== "created") throw new Error("Expected a new ticket after cancellation.");
      // A delayed retry for the old ticket must not cancel the newer ticket.
      assert.equal(await store.cancel(command.accountId, command.requestId), "cancelled");
      assert.equal(await store.cancel(command.accountId, command.requestId), "cancelled");
      assert.deepEqual(await store.findCurrent(command.accountId), afterCancel.ticket);
      assert.equal(await store.cancel("psz-account-never-queued", "request-missing"), "not_found");

      // Simulate lost application acknowledgement after the real PostgreSQL
      // COMMIT. A retry must recover the committed cancellation result.
      const ackLossAccount = "psz-account-cancel-ack-loss";
      const ackLossTicket = await store.enqueue({
        ...command, accountId: ackLossAccount, requestId: "cancel-ack-loss",
      });
      assert.equal(ackLossTicket.status, "created");
      let loseCommitAcknowledgement = true;
      const ackLossPool = {
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (queryText: string, values?: (string | number)[]) => {
              const result = await client.query(queryText, values);
              if (queryText.trim().toUpperCase() === "COMMIT" && loseCommitAcknowledgement) {
                loseCommitAcknowledgement = false;
                throw new Error("simulated lost cancellation COMMIT acknowledgement");
              }
              return result;
            },
            release: (error?: Error) => client.release(error),
          };
        },
      } as unknown as Pool;
      const ackLossStore = new PostgresMatchmakingTicketStore(ackLossPool);
      await assert.rejects(
        ackLossStore.cancel(ackLossAccount, "cancel-ack-loss"),
        /simulated lost cancellation COMMIT acknowledgement/,
      );
      assert.equal(await store.cancel(ackLossAccount, "cancel-ack-loss"), "cancelled");
      assert.equal(await store.findCurrent(ackLossAccount), null);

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
        "VALUES ($1, 'mutation-wars', 'europe', 'psz-0.1.0', clock_timestamp() + interval '15 minutes')",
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
      assert.equal(await store.cancel(command.accountId, afterCancel.ticket.requestId), "not_waiting");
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
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });


test("matchmaking cancellation discards a client when rollback fails", async () => {
  const operationError = new Error("simulated query failure");
  const rollbackError = new Error("simulated rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "ROLLBACK") throw rollbackError;
      throw operationError;
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const pool = {
    connect: async () => client,
  } as unknown as Pool;
  const store = new PostgresMatchmakingTicketStore(pool);

  await assert.rejects(store.cancel("account-rollback-test"), error => error === operationError);
  assert.equal(releasedWith, rollbackError,
    "a client with an unconfirmed rollback must be discarded rather than reused");
});

test("matchmaking cancellation reuses a client after a successful rollback", async () => {
  const operationError = new Error("simulated query failure");
  let releaseCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw operationError;
    },
    release: (error?: Error) => { releaseCalls += 1; releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresMatchmakingTicketStore(pool);

  await assert.rejects(store.cancel("account-rollback-test"), error => error === operationError);
  assert.equal(releaseCalls, 1);
  assert.equal(releasedWith, undefined,
    "a client may return to the pool after rollback succeeds");
});

test("matchmaking ticket store rolls back when BEGIN outcome is uncertain", async () => {
  const beginError = new Error("simulated lost BEGIN response");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") { rollbackCalls += 1; return { rows: [], rowCount: 0 }; }
      throw new Error("Unexpected SQL in matchmaking BEGIN test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresMatchmakingTicketStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.enqueue({
    accountId: "begin-matchmaking-account", requestId: "begin-request",
    region: "europe", playlist: "mutation-wars", buildId: "begin-build",
  }), error => error === beginError);
  assert.equal(rollbackCalls, 1);
  assert.equal(releasedWith, undefined);
});
