import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const deliveredGeneration = "30000000-0000-4000-8000-000000000003";

function makeStore(selectRows: Array<{ status: string; delivered_process_generation: string }>, serverGeneration = deliveredGeneration) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT server.process_generation FROM community_servers")) {
        return { rows: [{ process_generation: serverGeneration }], rowCount: 1 };
      }
      if (sql.includes("SELECT command.status, command.delivered_process_generation")) {
        return { rows: selectRows, rowCount: selectRows.length };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = {
    async connect() { return client; },
    async query() { throw new Error("Unexpected pool-level query"); },
  } as unknown as Pool;
  return {
    store: new PostgresCommunityAgentStore(pool, { rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters" }),
    statements,
  };
}

test("command result remains reportable after its own start or restart changes server generation", async () => {
  const restartedGeneration = "60000000-0000-4000-8000-000000000006";
  const { store, statements } = makeStore([{
    status: "running",
    delivered_process_generation: deliveredGeneration,
  }], restartedGeneration);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "succeeded",
  });

  assert.equal(result, "updated");
  const serverLock = statements.findIndex(call => call.sql.includes("SELECT server.process_generation FROM community_servers"));
  const expiryUpdate = statements.findIndex(call => call.sql.includes("THEN 'execution_indeterminate' ELSE 'expired'"));
  assert.ok(serverLock >= 0 && expiryUpdate > serverLock, "server must be locked before command rows");
  const select = statements.find(call => call.sql.includes("SELECT command.status, command.delivered_process_generation"));
  assert.ok(select);
  assert.match(select.sql, /command\.delivered_process_generation = \$4::uuid/);
  assert.doesNotMatch(select.sql, /server\.process_generation = \$4::uuid/);
  assert.equal(select.params[3], deliveredGeneration);
  assert.ok(statements.some(call => call.sql.includes("SET status = $2, result_code = $3")));
});

test("terminal command results cannot bypass the execution boundary from accepted", async () => {
  for (const state of ["succeeded", "failed"] as const) {
    const { store, statements } = makeStore([{
      status: "accepted",
      delivered_process_generation: deliveredGeneration,
    }]);

    const result = await store.reportCommandResult({
      identity: { communityServerId: serverId, credentialId },
      processGeneration: deliveredGeneration,
      commandId: "40000000-0000-4000-8000-000000000004",
      state,
      resultCode: "test_result",
    });

    assert.equal(result, "conflict", `${state} must not be accepted before executing`);
    assert.equal(
      statements.some(call => call.sql.includes("SET status = $2, result_code = $3")),
      false,
      "rejected terminal result must not mutate the command row",
    );
  }
});

test("command result rejects a generation other than the one that received the command", async () => {
  const { store } = makeStore([]);
  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: "50000000-0000-4000-8000-000000000005",
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "succeeded",
  });
  assert.equal(result, "not_found");
});

test("poll reclaims expired-lease deliveries and accepted commands from previous generations, never running or executing commands", async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT server.process_generation FROM community_servers")) {
        return { rows: [{ process_generation: deliveredGeneration }], rowCount: 1 };
      }
      if (sql.includes("SELECT command_id, community_server_id, idempotency_key")) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pool = {
    async connect() { return client; },
    async query() { throw new Error("Unexpected pool-level query"); },
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
    deliveryLeaseSeconds: 30,
  });

  const result = await store.pollCommand(
    { communityServerId: serverId, credentialId },
    deliveredGeneration,
  );

  assert.equal(result, null);
  const expiry = calls.find(call => call.sql.includes("status IN ('queued','delivered','accepted','running','executing')"));
  assert.ok(expiry, "delivered commands must expire with queued commands");
  assert.match(expiry.sql, /status IN \('queued','delivered','accepted','running','executing'\)/);
  assert.match(expiry.sql, /status IN \('running','executing'\) THEN 'execution_indeterminate'/);
  assert.match(expiry.sql, /status IN \('running','executing'\) THEN NULL ELSE clock_timestamp\(\)/);

  const reclaim = calls.find(call => call.sql.includes("delivered_process_generation IS DISTINCT FROM"));
  assert.ok(reclaim, "poll must reclaim an old generation or expired delivery lease");
  assert.match(reclaim.sql, /status = 'delivered'/);
  assert.match(reclaim.sql, /status = 'accepted' AND delivered_process_generation IS DISTINCT FROM \$2::uuid/);
  assert.match(reclaim.sql, /last_transition_at <= clock_timestamp\(\) - \(\$3 \* INTERVAL '1 second'\)/);
  assert.doesNotMatch(reclaim.sql, /status = 'running'/);
  assert.deepEqual(reclaim.params, [serverId, deliveredGeneration, 30]);

  const selection = calls.find(call => call.sql.includes("SELECT candidate.command_id, candidate.community_server_id, candidate.idempotency_key"));
  assert.ok(selection, "poll must select the next eligible command");
  assert.match(selection.sql, /status = 'queued'/);
  assert.match(selection.sql, /expires_at > clock_timestamp\(\)/);
  assert.match(selection.sql, /NOT EXISTS \\(SELECT 1 FROM community_server_commands AS active/);
  assert.match(selection.sql, /'execution_indeterminate'/);
  assert.doesNotMatch(selection.sql, /status IN \('accepted','running','succeeded','failed','rejected','expired'\)/);
});

test("delivery lease rejects unsafe configuration", () => {
  const pool = {} as Pool;
  assert.throws(() => new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
    deliveryLeaseSeconds: 1,
  }), /Command delivery lease/);
});

test("owner command insertion rejects parameters the current Agent protocol cannot execute", async () => {
  const store = new PostgresCommunityAgentStore({} as Pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
  });
  const base = {
    accountId: "owner-1",
    communityServerId: serverId,
    idempotencyKey: "restart-1",
    operation: "server.restart" as const,
  };

  await assert.rejects(
    store.createOwnerCommand({ ...base, parameters: { force: true } }),
    /Invalid owner command/,
  );
  await assert.rejects(
    store.createOwnerCommand({ ...base, parameters: [] as unknown as Record<string, unknown> }),
    /Invalid owner command/,
  );
  await assert.rejects(
    store.createOwnerCommand({ ...base, parameters: Object.assign(Object.create(null), {}) }),
    /Invalid owner command/,
  );
});

test("owner command insertion persists an empty parameter object for the current Agent protocol", async () => {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql.includes("SELECT community_server_id FROM community_servers")) {
        return { rows: [{ community_server_id: serverId }], rowCount: 1 };
      }
      if (sql.includes("SELECT command_id, operation, parameters FROM community_server_commands")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT command_id FROM community_server_commands")) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
  });

  const result = await store.createOwnerCommand({
    accountId: "owner-1",
    communityServerId: serverId,
    idempotencyKey: "restart-empty-parameters",
    operation: "server.restart",
    parameters: {},
  });

  assert.equal(result.status, "queued");
  const insert = statements.find(call => call.sql.includes("INSERT INTO community_server_commands"));
  assert.ok(insert);
  assert.equal(insert.params[5], "{}");
});



test("an expired executing command retains its lock and accepts a late same-generation terminal result", async () => {
  const { store, statements } = makeStore([{
    status: "execution_indeterminate",
    delivered_process_generation: deliveredGeneration,
  }]);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "succeeded",
    resultCode: "completed",
  });

  assert.equal(result, "updated");
  const expiry = statements.find(call => call.sql.includes("THEN 'execution_indeterminate' ELSE 'expired'"));
  assert.ok(expiry, "running expiry must become execution_indeterminate rather than expired");
  assert.match(expiry.sql, /status IN \('delivered','accepted','running','executing'\)/);
  const transition = statements.find(call => call.sql.includes("SET status = $2, result_code = $3"));
  assert.ok(transition, "late same-generation terminal result must be persisted");
  assert.deepEqual(transition.params.slice(1, 3), ["succeeded", "completed"]);
});


test("expired running commands close safely, but execution_indeterminate cannot be expired", async () => {
  const running = makeStore([{
    status: "running",
    delivered_process_generation: deliveredGeneration,
  }]);
  const runningResult = await running.store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "expired",
    resultCode: "command_expired",
  });
  assert.equal(runningResult, "updated");
  const expiry = running.statements.find(call => call.sql.includes("SET status = CASE"));
  assert.ok(expiry);
  assert.match(expiry.sql, /status IN \('running','executing'\) THEN 'execution_indeterminate' ELSE 'expired'/);
  assert.match(expiry.sql, /status IN \('running','executing'\) THEN NULL ELSE clock_timestamp\(\)/);

  const explicitlyExpired = makeStore([{
    status: "execution_indeterminate",
    delivered_process_generation: deliveredGeneration,
  }]);
  const explicitExpiryResult = await explicitlyExpired.store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "expired",
    resultCode: "command_expired",
  });
  assert.equal(explicitExpiryResult, "updated", "Agent's durable pre-execution state may resolve an indeterminate expiry");

});

test("execution boundary is accepted only from running and rejected after expiry", async () => {
  const current = makeStore([{
    status: "running",
    delivered_process_generation: deliveredGeneration,
  }]);
  const accepted = await current.store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "executing",
  });
  assert.equal(accepted, "updated");
  const transition = current.statements.find(call => call.sql.includes("SET status = $2, result_code = $3"));
  assert.ok(transition);
  assert.equal(transition.params[1], "executing");

  const expired = makeStore([{
    status: "execution_indeterminate",
    delivered_process_generation: deliveredGeneration,
  }]);
  const rejected = await expired.store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "executing",
  });
  assert.equal(rejected, "conflict");
  assert.equal(expired.statements.some(call => call.sql.includes("SET status = $2, result_code = $3")), false);
});

test("execution-boundary reports are rejected after the Dedicated Server generation changes", async () => {
  const changedGeneration = "70000000-0000-4000-8000-000000000007";
  for (const tc of [
    { state: "running" as const, rowStatus: "accepted" },
    { state: "executing" as const, rowStatus: "running" },
  ]) {
    const { store, statements } = makeStore([{
      status: tc.rowStatus,
      delivered_process_generation: deliveredGeneration,
    }], changedGeneration);
    const result = await store.reportCommandResult({
      identity: { communityServerId: serverId, credentialId },
      processGeneration: deliveredGeneration,
      commandId: "40000000-0000-4000-8000-000000000004",
      state: tc.state,
    });
    assert.equal(result, "conflict", tc.state);
    assert.equal(statements.some(call => call.sql.includes("SELECT command.status, command.delivered_process_generation")), false);
    assert.equal(statements.some(call => call.sql.includes("SET status = $2, result_code = $3")), false);
  }
});

test("the original generation may explicitly expire a command that never crossed its execution boundary", async () => {
  const changedGeneration = "70000000-0000-4000-8000-000000000007";
  const { store, statements } = makeStore([{
    status: "execution_indeterminate",
    delivered_process_generation: deliveredGeneration,
  }], changedGeneration);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "expired",
    resultCode: "process_generation_changed",
  });

  assert.equal(result, "updated");
  const transition = statements.find(call => call.sql.includes("SET status = $2, result_code = $3"));
  assert.ok(transition);
  assert.equal(transition.params[1], "expired");
  assert.equal(transition.params[2], "process_generation_changed");
});

test("Agent can report execution_indeterminate from executing state", async () => {
  const { store, statements } = makeStore([{
    status: "executing",
    delivered_process_generation: deliveredGeneration,
  }]);
  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "execution_indeterminate",
    resultCode: "execution_indeterminate",
  });
  assert.equal(result, "updated");
  const transition = statements.find(call => call.sql.includes("SET status = $2, result_code = $3"));
  assert.ok(transition);
  assert.equal(transition.params[1], "execution_indeterminate");
});

test("an expiry report is idempotently accepted when Backend already expired the accepted command", async () => {
  const { store } = makeStore([{
    status: "expired",
    delivered_process_generation: deliveredGeneration,
  }]);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "expired",
    resultCode: "process_generation_changed",
  });

  assert.equal(result, "duplicate");
});


test("stale heartbeat sequence returns the locked Backend sequence for recovery", async () => {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql.includes("SELECT server.process_generation, server.heartbeat_sequence::text")) {
        return { rows: [{ process_generation: deliveredGeneration, heartbeat_sequence: "41" }], rowCount: 1 };
      }
      throw new Error("Unexpected query after stale sequence detection: " + sql);
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
  });
  const result = await store.heartbeat(
    { communityServerId: serverId, credentialId },
    { protocolVersion: 1, agentVersion: "1.0.0", processGeneration: deliveredGeneration, sequence: 9, processState: "running" },
  );
  assert.deepEqual(result, { status: "stale_sequence", lastAcceptedSequence: "41" });
  assert.ok(statements.some(call => call.sql === "ROLLBACK"));
  assert.equal(statements.some(call => call.sql.includes("UPDATE community_servers SET")), false);
});


test("owner cannot queue a second lifecycle command while one is queued or indeterminate", async () => {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const activeCommandId = "50000000-0000-4000-8000-000000000005";
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql.includes("SELECT community_server_id FROM community_servers")) {
        return { rows: [{ community_server_id: serverId }], rowCount: 1 };
      }
      if (sql.includes("SELECT command_id, operation, parameters FROM community_server_commands")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT command_id FROM community_server_commands")) {
        return { rows: [{ command_id: activeCommandId }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
  });

  const result = await store.createOwnerCommand({
    accountId: "owner-1",
    communityServerId: serverId,
    idempotencyKey: "restart-after-ambiguous",
    operation: "server.restart",
  });

  assert.deepEqual(result, { commandId: activeCommandId, status: "conflict" });
  assert.equal(statements.some(call => call.sql.includes("INSERT INTO community_server_commands")), false);
  const guard = statements.find(call => call.sql.includes("SELECT command_id FROM community_server_commands"));
  assert.ok(guard);
  assert.match(guard.sql, /'execution_indeterminate'/);
});
