import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const databaseUrl = process.env.DATABASE_URL?.trim();

async function withCommunityAgentSchema(run: (pool: Pool) => Promise<void>): Promise<void> {
  if (!databaseUrl) throw new Error("DATABASE_URL is required for PostgreSQL concurrency tests.");

  const admin = new Pool({ connectionString: databaseUrl, max: 1 });
  const schema = "psz_agent_test_" + randomUUID().replaceAll("-", "");
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
      max: 4,
    });
    for (const name of [
      "055_community_agent_control_plane.sql",
      "056_community_agent_fencing_and_rate_limits.sql",
    ]) {
      const sql = await readFile(resolve(process.cwd(), "migrations", name), "utf8");
      await pool.query(sql);
    }
    await run(pool);
  } finally {
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
}

async function seedServer(pool: Pool): Promise<{
  serverId: string;
  credentialId: string;
  generation: string;
}> {
  const serverId = randomUUID();
  const credentialId = randomUUID();
  const generation = randomUUID();
  await pool.query(
    "INSERT INTO community_servers (community_server_id, owner_account_id, display_name, process_generation) " +
    "VALUES ($1::uuid, 'integration-test-owner', 'Concurrency test server', $2::uuid)",
    [serverId, generation],
  );
  await pool.query(
    "INSERT INTO community_agent_credentials (credential_id, community_server_id, token_digest) " +
    "VALUES ($1::uuid, $2::uuid, decode(repeat('a', 64), 'hex'))",
    [credentialId, serverId],
  );
  return { serverId, credentialId, generation };
}

async function seedCommand(
  pool: Pool,
  serverId: string,
  generation: string,
  status: "queued" | "delivered",
): Promise<string> {
  const commandId = randomUUID();
  await pool.query(
    "INSERT INTO community_server_commands " +
    "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
    "expires_at, delivered_at, delivered_process_generation, last_transition_at) " +
    "VALUES ($1::uuid, $2::uuid, 'integration-test-owner', $3, 'server.status.refresh', $4, " +
    "clock_timestamp() + INTERVAL '5 minutes', " +
    "CASE WHEN $4 = 'delivered' THEN clock_timestamp() END, " +
    "CASE WHEN $4 = 'delivered' THEN $5::uuid END, " +
    "CASE WHEN $4 = 'delivered' THEN clock_timestamp() END)",
    [commandId, serverId, "test-" + commandId, status, generation],
  );
  return commandId;
}

function createStore(pool: Pool): PostgresCommunityAgentStore {
  return new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "integration-test-pepper-value-long-enough-32",
    deliveryLeaseSeconds: 30,
  });
}

test("PostgreSQL 19: concurrent polls deliver one queued command to only one request", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "queued");
    const store = createStore(pool);

    const results = await Promise.all([
      store.pollCommand(
        { communityServerId: identity.serverId, credentialId: identity.credentialId },
        identity.generation,
      ),
      store.pollCommand(
        { communityServerId: identity.serverId, credentialId: identity.credentialId },
        identity.generation,
      ),
    ]);

    const deliveries = results.filter(result => result !== null);
    assert.equal(deliveries.length, 1, "exactly one concurrent poll may receive the command");
    assert.equal(deliveries[0] && typeof deliveries[0] === "object" ? deliveries[0].commandId : null, commandId);

    const stored = await pool.query(
      "SELECT status, delivered_process_generation FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    assert.equal(stored.rows[0]?.status, "delivered");
    assert.equal(stored.rows[0]?.delivered_process_generation, identity.generation);
  });
});

test("PostgreSQL 19: poll racing ACK never redelivers an acknowledged command", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    const store = createStore(pool);

    const [pollResult, ackResult] = await Promise.all([
      store.pollCommand(
        { communityServerId: identity.serverId, credentialId: identity.credentialId },
        identity.generation,
      ),
      store.acknowledgeCommand({
        identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
        processGeneration: identity.generation,
        commandId,
        accepted: true,
      }),
    ]);

    assert.equal(ackResult, "updated");
    assert.equal(pollResult, null, "poll must not redeliver a command once ACK has won the server-row lock");
    const stored = await pool.query(
      "SELECT status, acknowledged_at FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    assert.equal(stored.rows[0]?.status, "accepted");
    assert.ok(stored.rows[0]?.acknowledged_at instanceof Date);
  });
});

test("PostgreSQL 19: generation switch fences old poll and makes an unacknowledged command recoverable", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const nextGeneration = randomUUID();
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "queued");
    const store = createStore(pool);

    const [oldPoll, heartbeat] = await Promise.all([
      store.pollCommand(
        { communityServerId: identity.serverId, credentialId: identity.credentialId },
        identity.generation,
      ),
      store.heartbeat(
        { communityServerId: identity.serverId, credentialId: identity.credentialId },
        {
          protocolVersion: 1,
          agentVersion: "integration-test",
          processGeneration: nextGeneration,
          sequence: 0,
          processState: "running",
        },
      ),
    ]);

    assert.equal(heartbeat.status, "accepted");
    assert.ok(
      oldPoll === "stale_generation" ||
      (oldPoll !== null && typeof oldPoll === "object" && oldPoll.commandId === commandId),
      "the old poll may finish before the generation switch or be fenced after it",
    );

    const recovered = await store.pollCommand(
      { communityServerId: identity.serverId, credentialId: identity.credentialId },
      nextGeneration,
    );
    assert.ok(recovered && typeof recovered === "object");
    assert.equal(recovered.commandId, commandId, "the new generation must recover the unacknowledged command");

    const staleRetry = await store.pollCommand(
      { communityServerId: identity.serverId, credentialId: identity.credentialId },
      identity.generation,
    );
    assert.equal(staleRetry, "stale_generation");

    const stored = await pool.query(
      "SELECT status, delivered_process_generation FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    assert.equal(stored.rows[0]?.status, "delivered");
    assert.equal(stored.rows[0]?.delivered_process_generation, nextGeneration);
  });
});

test("PostgreSQL 19: stale process cannot report a result after command redelivery to a new generation", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const nextGeneration = randomUUID();
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    const store = createStore(pool);

    const heartbeat = await store.heartbeat(
      { communityServerId: identity.serverId, credentialId: identity.credentialId },
      {
        protocolVersion: 1,
        agentVersion: "integration-test",
        processGeneration: nextGeneration,
        sequence: 0,
        processState: "running",
      },
    );
    assert.equal(heartbeat.status, "accepted");

    const redelivered = await store.pollCommand(
      { communityServerId: identity.serverId, credentialId: identity.credentialId },
      nextGeneration,
    );
    assert.ok(redelivered && typeof redelivered === "object");
    assert.equal(redelivered.commandId, commandId);

    assert.equal(await store.reportCommandResult({
      identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
      processGeneration: identity.generation,
      commandId,
      state: "succeeded",
      resultCode: "stale_process_result",
    }), "not_found");

    const stored = await pool.query(
      "SELECT status, result_code, completed_at, delivered_process_generation FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    assert.equal(stored.rows[0]?.status, "delivered");
    assert.equal(stored.rows[0]?.result_code, null);
    assert.equal(stored.rows[0]?.completed_at, null);
    assert.equal(stored.rows[0]?.delivered_process_generation, nextGeneration);
  });
});

test("PostgreSQL 19: expired delivery lease requeues the same unacknowledged command", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    await pool.query(
      "UPDATE community_server_commands SET last_transition_at = clock_timestamp() - INTERVAL '31 seconds' " +
      "WHERE command_id = $1::uuid",
      [commandId],
    );
    const store = createStore(pool);

    const recovered = await store.pollCommand(
      { communityServerId: identity.serverId, credentialId: identity.credentialId },
      identity.generation,
    );
    assert.ok(recovered && typeof recovered === "object");
    assert.equal(recovered.commandId, commandId);

    const stored = await pool.query(
      "SELECT status, delivered_process_generation FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    assert.equal(stored.rows[0]?.status, "delivered");
    assert.equal(stored.rows[0]?.delivered_process_generation, identity.generation);
  });
});

test("PostgreSQL 19: credential revocation serializes with Agent polling", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    await seedCommand(pool, identity.serverId, identity.generation, "queued");
    const store = createStore(pool);
    const revoker = await pool.connect();
    try {
      await revoker.query("BEGIN");
      await revoker.query(
        "SELECT server.community_server_id FROM community_servers AS server " +
        "JOIN community_agent_credentials AS credential " +
        "ON credential.community_server_id = server.community_server_id " +
        "WHERE server.community_server_id = $1::uuid AND credential.credential_id = $2::uuid " +
        "FOR UPDATE OF server, credential",
        [identity.serverId, identity.credentialId],
      );
      await revoker.query(
        "UPDATE community_agent_credentials SET revoked_at = clock_timestamp() WHERE credential_id = $1::uuid",
        [identity.credentialId],
      );

      const polling = store.pollCommand(
        { communityServerId: identity.serverId, credentialId: identity.credentialId },
        identity.generation,
      );
      await revoker.query("COMMIT");
      assert.equal(await polling, null, "poll must observe the committed credential revocation");

      const heartbeat = await store.heartbeat(
        { communityServerId: identity.serverId, credentialId: identity.credentialId },
        {
          protocolVersion: 1,
          agentVersion: "integration-test",
          processGeneration: identity.generation,
          sequence: 1,
          processState: "running",
        },
      );
      assert.equal(heartbeat.status, "not_found");
    } catch (error) {
      await revoker.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      revoker.release();
    }
  });
});

test("PostgreSQL 19: concurrent ACK and successful result preserve a valid serialized lifecycle", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    const store = createStore(pool);

    const [ack, result] = await Promise.all([
      store.acknowledgeCommand({
        identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
        processGeneration: identity.generation,
        commandId,
        accepted: true,
      }),
      store.reportCommandResult({
        identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
        processGeneration: identity.generation,
        commandId,
        state: "succeeded",
        resultCode: "completed",
      }),
    ]);

    assert.equal(ack, "updated");
    assert.ok(
      result === "updated" || result === "conflict",
      "result may succeed only when ACK acquired the server lock first",
    );

    const stored = await pool.query(
      "SELECT status, acknowledged_at, completed_at, result_code FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    if (result === "updated") {
      assert.equal(stored.rows[0]?.status, "succeeded");
      assert.ok(stored.rows[0]?.acknowledged_at instanceof Date);
      assert.ok(stored.rows[0]?.completed_at instanceof Date);
      assert.equal(stored.rows[0]?.result_code, "completed");
    } else {
      assert.equal(stored.rows[0]?.status, "accepted");
      assert.ok(stored.rows[0]?.acknowledged_at instanceof Date);
      assert.equal(stored.rows[0]?.completed_at, null);
      assert.equal(stored.rows[0]?.result_code, null);
    }
  });
});

test("PostgreSQL 19: expired commands cannot be revived by ACK or result reporting", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const ackCommandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    const resultCommandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    await pool.query(
      "UPDATE community_server_commands SET created_at = clock_timestamp() - INTERVAL '2 seconds', " +
      "expires_at = clock_timestamp() - INTERVAL '1 second' WHERE command_id = ANY($1::uuid[])",
      [[ackCommandId, resultCommandId]],
    );
    const store = createStore(pool);

    assert.equal(await store.acknowledgeCommand({
      identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
      processGeneration: identity.generation,
      commandId: ackCommandId,
      accepted: true,
    }), "conflict");

    assert.equal(await store.reportCommandResult({
      identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
      processGeneration: identity.generation,
      commandId: resultCommandId,
      state: "succeeded",
      resultCode: "late_completion",
    }), "conflict");

    const stored = await pool.query(
      "SELECT command_id, status, acknowledged_at, completed_at, result_code FROM community_server_commands " +
      "WHERE command_id = ANY($1::uuid[]) ORDER BY command_id",
      [[ackCommandId, resultCommandId]],
    );
    assert.equal(stored.rowCount, 2);
    for (const row of stored.rows) {
      assert.equal(row.status, "expired");
      assert.equal(row.acknowledged_at, null);
      assert.ok(row.completed_at instanceof Date);
      assert.equal(row.result_code, null);
    }
  });
});



test("PostgreSQL 19: concurrent duplicate ACKs produce one transition and one audit event", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    const store = createStore(pool);
    const input = {
      identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
      processGeneration: identity.generation,
      commandId,
      accepted: true,
    };

    const results = await Promise.all([
      store.acknowledgeCommand(input),
      store.acknowledgeCommand(input),
    ]);

    assert.deepEqual(results.slice().sort(), ["duplicate", "updated"]);
    const stored = await pool.query(
      "SELECT status, acknowledged_at FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    assert.equal(stored.rows[0]?.status, "accepted");
    assert.ok(stored.rows[0]?.acknowledged_at instanceof Date);

    const audit = await pool.query(
      "SELECT count(*)::integer AS count FROM community_server_audit_events " +
      "WHERE community_server_id = $1::uuid AND command_id = $2::uuid AND event_type = 'command.acknowledged'",
      [identity.serverId, commandId],
    );
    assert.equal(audit.rows[0]?.count, 1, "duplicate ACK must not emit a second audit event");
  });
});

test("PostgreSQL 19: concurrent duplicate terminal results produce one transition and one audit event", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const commandId = await seedCommand(pool, identity.serverId, identity.generation, "delivered");
    const store = createStore(pool);
    const agentIdentity = {
      identity: { communityServerId: identity.serverId, credentialId: identity.credentialId },
      processGeneration: identity.generation,
      commandId,
    };

    assert.equal(await store.acknowledgeCommand({
      ...agentIdentity,
      accepted: true,
    }), "updated");

    const input = {
      ...agentIdentity,
      state: "succeeded" as const,
      resultCode: "completed",
      safeMessage: "Systemd operation completed.",
    };
    const results = await Promise.all([
      store.reportCommandResult(input),
      store.reportCommandResult(input),
    ]);

    assert.deepEqual(results.slice().sort(), ["duplicate", "updated"]);
    const stored = await pool.query(
      "SELECT status, result_code, safe_message, completed_at FROM community_server_commands WHERE command_id = $1::uuid",
      [commandId],
    );
    assert.equal(stored.rows[0]?.status, "succeeded");
    assert.equal(stored.rows[0]?.result_code, "completed");
    assert.equal(stored.rows[0]?.safe_message, "Systemd operation completed.");
    assert.ok(stored.rows[0]?.completed_at instanceof Date);

    const audit = await pool.query(
      "SELECT event_type, count(*)::integer AS count FROM community_server_audit_events " +
      "WHERE community_server_id = $1::uuid AND command_id = $2::uuid " +
      "AND event_type IN ('command.acknowledged', 'command.result') GROUP BY event_type",
      [identity.serverId, commandId],
    );
    assert.deepEqual(
      Object.fromEntries(audit.rows.map(row => [row.event_type, row.count])),
      { "command.acknowledged": 1, "command.result": 1 },
    );
  });
});

test("PostgreSQL 19: concurrent owner command requests with the same idempotency key create one command", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const store = createStore(pool);
    const input = {
      accountId: "integration-test-owner",
      communityServerId: identity.serverId,
      idempotencyKey: "concurrent-stable-command-key",
      operation: "server.status.refresh" as const,
      parameters: {
        filters: { state: "running", region: "eu" },
        includeMetrics: true,
      },
    };

    const results = await Promise.all([
      store.createOwnerCommand(input),
      store.createOwnerCommand(input),
    ]);

    assert.deepEqual(
      results.map(result => result.status).sort(),
      ["existing", "queued"],
      "one request must create the command and the other must observe it as existing",
    );
    assert.equal(results[0]?.commandId, results[1]?.commandId,
      "both concurrent requests must return the same command ID");

    const stored = await pool.query(
      "SELECT count(*)::integer AS count FROM community_server_commands WHERE community_server_id = $1::uuid",
      [identity.serverId],
    );
    assert.equal(stored.rows[0]?.count, 1, "concurrent retries must not create duplicate commands");

    const audit = await pool.query(
      "SELECT count(*)::integer AS count FROM community_server_audit_events " +
      "WHERE community_server_id = $1::uuid AND event_type = 'command.queued'",
      [identity.serverId],
    );
    assert.equal(audit.rows[0]?.count, 1, "only the command creator may emit the queued audit event");
  });
});

test("PostgreSQL 19: owner command idempotency compares JSON parameters independent of key order", {
  skip: !databaseUrl,
}, async () => {
  await withCommunityAgentSchema(async pool => {
    const identity = await seedServer(pool);
    const store = createStore(pool);
    const first = await store.createOwnerCommand({
      accountId: "integration-test-owner",
      communityServerId: identity.serverId,
      idempotencyKey: "stable-command-key",
      operation: "server.status.refresh",
      parameters: {
        filters: { state: "running", region: "eu" },
        includeMetrics: true,
      },
    });
    assert.equal(first.status, "queued");

    const reordered = await store.createOwnerCommand({
      accountId: "integration-test-owner",
      communityServerId: identity.serverId,
      idempotencyKey: "stable-command-key",
      operation: "server.status.refresh",
      parameters: {
        includeMetrics: true,
        filters: { region: "eu", state: "running" },
      },
    });
    assert.equal(reordered.status, "existing");
    assert.equal(reordered.commandId, first.commandId);

    const changed = await store.createOwnerCommand({
      accountId: "integration-test-owner",
      communityServerId: identity.serverId,
      idempotencyKey: "stable-command-key",
      operation: "server.status.refresh",
      parameters: {
        includeMetrics: false,
        filters: { region: "eu", state: "running" },
      },
    });
    assert.equal(changed.status, "conflict");
    assert.equal(changed.commandId, first.commandId);

    const stored = await pool.query(
      "SELECT count(*)::integer AS count FROM community_server_commands WHERE community_server_id = $1::uuid",
      [identity.serverId],
    );
    assert.equal(stored.rows[0]?.count, 1, "idempotent retries must not create duplicate commands");
  });
});

