import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const deliveredGeneration = "30000000-0000-4000-8000-000000000003";

function makeStore(selectRows: Array<{ status: string; delivered_process_generation: string }>, serverGeneration = deliveredGeneration, activeServerRows = 1) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT server.process_generation, server.heartbeat_sequence::text")) {
        return { rows: [{ process_generation: serverGeneration, heartbeat_sequence: "0" }], rowCount: activeServerRows };
      }
      if (sql.includes("UPDATE community_servers SET last_seen_at = clock_timestamp()")) {
        return { rows: [{ last_seen_at: new Date("2026-01-01T00:00:00.000Z") }], rowCount: 1 };
      }
      if (sql.includes("SELECT server.process_generation FROM community_servers")) {
        return { rows: activeServerRows === 1 ? [{ process_generation: serverGeneration }] : [], rowCount: activeServerRows };
      }
      if (sql.includes("UPDATE community_server_commands SET status = 'expired'")) {
        return { rows: [], rowCount: 0 };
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
  const expiryUpdate = statements.findIndex(call => call.sql.includes("SET status = 'expired'"));
  assert.ok(serverLock >= 0 && expiryUpdate > serverLock, "server must be locked before command rows");
  assert.match(statements[serverLock]!.sql, /FOR UPDATE OF server, credential/,
    "result transaction must lock the credential row so revocation cannot race it");
  const select = statements.find(call => call.sql.includes("SELECT command.status, command.delivered_process_generation"));
  assert.ok(select);
  assert.match(select.sql, /command\.delivered_process_generation = \$4::uuid/);
  assert.doesNotMatch(select.sql, /server\.process_generation = \$4::uuid/);
  assert.equal(select.params[3], deliveredGeneration);
  assert.ok(statements.some(call => call.sql.includes("SET status = $2, result_code = $3")));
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

test("poll reclaims only expired-lease or previous-generation unacknowledged deliveries", async () => {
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
  const expiry = calls.find(call => call.sql.includes("status IN ('queued','delivered','accepted','running')"));
  assert.ok(expiry, "queued, delivered, accepted and running commands must expire after their command lifetime");
  assert.ok(expiry.sql.includes("expires_at <= clock_timestamp()"), "expiry must use the database clock");
  const reclaim = calls.find(call => call.sql.includes("delivered_process_generation IS DISTINCT FROM"));
  assert.match(calls.find(call => call.sql.includes("SELECT server.process_generation FROM community_servers"))!.sql,
    /FOR UPDATE OF server, credential/,
    "poll transaction must lock the credential row so revocation cannot race it");
  assert.ok(reclaim, "poll must reclaim an old generation or expired delivery lease");
  assert.match(reclaim.sql, /status = 'delivered'/);
  assert.match(reclaim.sql, /last_transition_at <= clock_timestamp\(\) - \(\$3 \* INTERVAL '1 second'\)/);
  assert.deepEqual(reclaim.params, [serverId, deliveredGeneration, 30]);
});

test("delivery lease rejects unsafe configuration", () => {
  const pool = {} as Pool;
  assert.throws(() => new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
    deliveryLeaseSeconds: 1,
  }), /Command delivery lease/);
});


test("repeated terminal command result is idempotent and does not emit another audit event", async () => {
  const commandId = "40000000-0000-4000-8000-000000000004";
  const { store, statements } = makeStore([{
    status: "succeeded",
    delivered_process_generation: deliveredGeneration,
  }]);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId,
    state: "succeeded",
    resultCode: "completed",
    safeMessage: "Systemd operation completed.",
  });

  assert.equal(result, "duplicate");
  assert.ok(statements.some(call => call.sql === "COMMIT"), "duplicate result must commit the read-only transaction");
  assert.ok(!statements.some(call => call.sql.includes("SET status = $2, result_code = $3")),
    "duplicate result must not rewrite an already-terminal command");
  assert.ok(!statements.some(call => call.sql.includes("INSERT INTO community_server_audit_events")),
    "duplicate result must not emit a second command.result audit event");
});


test("terminal command result cannot be changed to a different terminal state", async () => {
  const { store, statements } = makeStore([{
    status: "succeeded",
    delivered_process_generation: deliveredGeneration,
  }]);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "failed",
    resultCode: "late_failure",
    safeMessage: "A conflicting late result.",
  });

  assert.equal(result, "conflict");
  assert.ok(statements.some(call => call.sql === "ROLLBACK"),
    "conflicting terminal result must roll back");
  assert.ok(!statements.some(call => call.sql.includes("SET status = $2, result_code = $3")),
    "conflicting terminal result must not rewrite the command");
  assert.ok(!statements.some(call => call.sql.includes("INSERT INTO community_server_audit_events")),
    "conflicting terminal result must not emit another result audit event");
});


test("command result is rejected after its Agent credential is revoked", async () => {
  const { store, statements } = makeStore([{
    status: "running",
    delivered_process_generation: deliveredGeneration,
  }], deliveredGeneration, 0);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "succeeded",
    resultCode: "completed",
  });

  assert.equal(result, "not_found");
  assert.ok(statements.some(call => call.sql === "ROLLBACK"),
    "revoked credential must roll back the result transaction");
  assert.ok(!statements.some(call => call.sql.includes("SELECT command.status, command.delivered_process_generation")),
    "revoked credential must be rejected before reading command state");
  assert.ok(!statements.some(call => call.sql.includes("SET status = $2, result_code = $3")),
    "revoked credential must not update the command");
  assert.ok(!statements.some(call => call.sql.includes("INSERT INTO community_server_audit_events")),
    "revoked credential must not emit a command.result audit event");
});


test("repeated failed command result is idempotent and preserves the first failure details", async () => {
  const { store, statements } = makeStore([{
    status: "failed",
    delivered_process_generation: deliveredGeneration,
  }]);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "failed",
    resultCode: "different_late_failure",
    safeMessage: "A later retry must not replace the original details.",
  });

  assert.equal(result, "duplicate");
  assert.ok(statements.some(call => call.sql === "COMMIT"),
    "same terminal failure must be acknowledged as committed");
  assert.ok(!statements.some(call => call.sql.includes("SET status = $2, result_code = $3")),
    "duplicate failure must preserve the first result details");
  assert.ok(!statements.some(call => call.sql.includes("INSERT INTO community_server_audit_events")),
    "duplicate failure must not emit another command.result audit event");
});


test("heartbeat, poll, acknowledgement and result lock the Agent credential with the server", async () => {
  const heartbeatFixture = makeStore([], deliveredGeneration);
  const heartbeat = await heartbeatFixture.store.heartbeat(
    { communityServerId: serverId, credentialId },
    {
      protocolVersion: 1,
      agentVersion: "1.0.0",
      processGeneration: deliveredGeneration,
      sequence: 1,
      processState: "running",
    },
  );
  assert.equal(heartbeat.status, "accepted");
  const heartbeatLock = heartbeatFixture.statements.find(call =>
    call.sql.includes("SELECT server.process_generation, server.heartbeat_sequence::text"));
  assert.ok(heartbeatLock);
  assert.match(heartbeatLock.sql, /FOR UPDATE OF server, credential/);

  const pollFixture = makeStore([], deliveredGeneration);
  await pollFixture.store.pollCommand(
    { communityServerId: serverId, credentialId },
    deliveredGeneration,
  );
  const pollLock = pollFixture.statements.find(call =>
    call.sql.includes("SELECT server.process_generation FROM community_servers"));
  assert.ok(pollLock);
  assert.match(pollLock.sql, /FOR UPDATE OF server, credential/);

  const ackFixture = makeStore([{
    status: "delivered",
    delivered_process_generation: deliveredGeneration,
  }]);
  const ack = await ackFixture.store.acknowledgeCommand({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    accepted: true,
  });
  assert.equal(ack, "updated");
  const ackLock = ackFixture.statements.find(call =>
    call.sql.includes("SELECT server.process_generation FROM community_servers"));
  assert.ok(ackLock);
  assert.match(ackLock.sql, /FOR UPDATE OF server, credential/);

  const resultFixture = makeStore([{
    status: "accepted",
    delivered_process_generation: deliveredGeneration,
  }]);
  const result = await resultFixture.store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "running",
  });
  assert.equal(result, "updated");
  const resultLock = resultFixture.statements.find(call =>
    call.sql.includes("SELECT server.process_generation FROM community_servers"));
  assert.ok(resultLock);
  assert.match(resultLock.sql, /FOR UPDATE OF server, credential/);
});

test("owner server list is bounded and always scoped by the authenticated account ID", async () => {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      return {
        rows: [{
          community_server_id: serverId,
          display_name: "Owned VPS",
          created_at: new Date("2026-12-25T00:00:00.000Z"),
          revoked_at: null,
          agent_version: "1.0.0",
          server_process_state: "running",
          server_build: "build-1",
          current_map: "psz_test",
          current_mode: "containment",
          player_count: 3,
          last_seen_at: new Date("2026-12-25T00:00:10.000Z"),
          heartbeat_fresh: true,
          agent_credential_active: true,
          is_listed: false,
          public_address: null,
          game_port: null,
          query_port: null,
          max_players: null,
          region: "unknown",
          password_protected: false,
          tags: [],
        }],
        rowCount: 1,
      };
    },
    async connect() { throw new Error("Unexpected connection checkout"); },
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
  });

  const servers = await store.listOwnerServers("owner-account-1");
  assert.equal(servers.length, 1);
  assert.equal(servers[0]!.communityServerId, serverId);
  assert.equal(servers[0]!.name, "Owned VPS");
  assert.equal(servers[0]!.heartbeatFresh, true);
  assert.equal(servers[0]!.agentCredentialActive, true);
  assert.equal(servers[0]!.publicListing.enabled, false);
  assert.deepEqual(statements[0]!.params, ["owner-account-1"]);
  assert.match(statements[0]!.sql, /WHERE owner_account_id = \$1/);
  assert.match(statements[0]!.sql, /LIMIT 100/);
  await assert.rejects(() => store.listOwnerServers("invalid account id"), /Invalid community server owner account/);
});

test("owner listing update is account-scoped and writes an audit event atomically", async () => {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      return { rows: [{ community_server_id: serverId }], rowCount: 1 };
    },
    async connect() { throw new Error("Unexpected connection checkout"); },
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
  });
  const listing = {
    enabled: true,
    address: "game.example.com",
    gamePort: 27015,
    queryPort: 27016,
    maxPlayers: 32,
    region: "europe" as const,
    passwordProtected: false,
    tags: ["containment"],
  };
  const updated = await store.updateOwnerServerListing({
    accountId: "owner-account-1",
    communityServerId: serverId,
    listing,
  });
  assert.equal(updated, true);
  assert.equal(statements.length, 1);
  assert.deepEqual(statements[0]!.params, [
    serverId, "owner-account-1", true, "game.example.com", 27015, 27016, 32,
    "europe", false, ["containment"],
  ]);
  assert.match(statements[0]!.sql, /community_server_id = \$1::uuid AND owner_account_id = \$2 AND revoked_at IS NULL/);
  assert.match(statements[0]!.sql, /INSERT INTO community_server_audit_events/);
  assert.match(statements[0]!.sql, /community_server\.listing\.updated/);
});

test("owner listing update validates fields before reaching PostgreSQL", async () => {
  let queries = 0;
  const pool = {
    async query() { queries++; return { rows: [], rowCount: 0 }; },
    async connect() { throw new Error("Unexpected connection checkout"); },
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, {
    rateLimitPepper: "test-pepper-value-that-is-at-least-32-characters",
  });
  await assert.rejects(() => store.updateOwnerServerListing({
    accountId: "owner-account-1",
    communityServerId: serverId,
    listing: {
      enabled: true, address: null, gamePort: null, queryPort: null,
      maxPlayers: null, region: "unknown", passwordProtected: false, tags: [],
    },
  }), /Enabled public listing requires address/);
  assert.equal(queries, 0);
});
