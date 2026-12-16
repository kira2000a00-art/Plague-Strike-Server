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
        "013_session_rate_limits.sql", "014_dedicated_server_registry.sql",
        "028_matchmaking_tickets.sql", "029_matchmaking_match_formation.sql",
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

      assert.equal(await store.cancel(command.accountId), "cancelled");
      assert.equal(await store.findCurrent(command.accountId), null);
      const afterCancel = await store.enqueue({ ...command, requestId: "request-after-cancel" });
      assert.equal(afterCancel.status, "created");
      if (afterCancel.status !== "created") throw new Error("Expected a new ticket after cancellation.");
      assert.equal(await store.cancel("psz-account-never-queued"), "not_found");

      const matchId = randomUUID();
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
      assert.equal(await store.cancel(command.accountId), "not_waiting");
      const matched = await store.findCurrent(command.accountId);
      assert.equal(matched?.status, "matched");
      assert.equal(matched?.matchId, matchId);
      assert.deepEqual(await store.enqueue({ ...command, requestId: "queue-during-match" }), {
        status: "already_in_match", matchId, matchStatus: "allocation_pending",
      });
      await pool.query("UPDATE matchmaking_matches SET status = 'failed' WHERE match_id = $1", [matchId]);
      await pool.query("UPDATE matchmaking_tickets SET status = 'expired', match_id = NULL WHERE ticket_id = $1", [afterCancel.ticket.ticketId]);
      assert.equal((await store.enqueue({ ...command, requestId: "queue-after-match-failure" })).status, "created");
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  });
