import assert from "node:assert/strict";
import type { Pool, PoolClient, QueryResult } from "pg";
import test from "node:test";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

type Handler = (sql: string) => Promise<Partial<QueryResult>>;

function mockStore(handler: Handler) {
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => await handler(sql),
    release: (error?: Error) => { releasedWith = error; },
  };
  const pool = { connect: async () => client, query: async () => ({ rows: [] }) };
  return {
    store: new PostgresCommunityAgentStore(pool as unknown as Pool, { rateLimitPepper: "p".repeat(32) }),
    releasedWith: () => releasedWith,
  };
}

const serverId = "11111111-1111-4111-8111-111111111111";
const credentialId = "22222222-2222-4222-8222-222222222222";
const generation = "33333333-3333-4333-8333-333333333333";
const commandId = "44444444-4444-4444-8444-444444444444";
const identity = { communityServerId: serverId, credentialId };

const scenarios: Array<{ name: string; invoke: (store: PostgresCommunityAgentStore) => Promise<unknown> }> = [
  {
    name: "pairing redemption",
    invoke: (store) => store.redeemPairingChallenge({
      codeDigest: "a".repeat(64), communityServerId: serverId, credentialId, tokenDigest: "b".repeat(64),
    }),
  },
  {
    name: "heartbeat",
    invoke: (store) => store.heartbeat(identity, {
      protocolVersion: 1, agentVersion: "1.0.0", processGeneration: generation,
      sequence: 1, processState: "running",
    }),
  },
  {
    name: "command poll",
    invoke: (store) => store.pollCommand(identity, generation),
  },
  {
    name: "command acknowledgement",
    invoke: (store) => store.acknowledgeCommand({
      identity, processGeneration: generation, commandId, accepted: true,
    }),
  },
  {
    name: "command result",
    invoke: (store) => store.reportCommandResult({
      identity, processGeneration: generation, commandId, state: "running",
    }),
  },
  {
    name: "owner command creation",
    invoke: (store) => store.createOwnerCommand({
      accountId: "account-1", communityServerId: serverId,
      idempotencyKey: "request-1", operation: "server.start",
    }),
  },
];

for (const scenario of scenarios) {
  test(`${scenario.name} discards its connection when expected-result rollback fails`, async () => {
    const rollbackError = new Error("rollback failed");
    const mock = mockStore(async (sql) => {
      if (sql === "ROLLBACK") throw rollbackError;
      return { rows: [], rowCount: 0 };
    });

    await assert.rejects(scenario.invoke(mock.store), (error) => error === rollbackError);
    assert.equal(mock.releasedWith(), rollbackError);
  });
}

test("pairing redemption preserves operation and rollback failures", async () => {
  const operationError = new Error("server insert failed");
  const rollbackError = new Error("rollback failed");
  const mock = mockStore(async (sql) => {
    if (sql.startsWith("SELECT account_id")) return {
      rows: [{ account_id: "account-1", server_label: "Community" }], rowCount: 1,
    };
    if (sql.startsWith("INSERT INTO community_servers")) throw operationError;
    if (sql === "ROLLBACK") throw rollbackError;
    return { rows: [], rowCount: 1 };
  });

  await assert.rejects(mock.store.redeemPairingChallenge({
    codeDigest: "a".repeat(64), communityServerId: serverId, credentialId, tokenDigest: "b".repeat(64),
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [operationError, rollbackError]);
    return true;
  });
  assert.equal(mock.releasedWith(), rollbackError);
});

test("heartbeat preserves the original operation error when rollback succeeds", async () => {
  const operationError = new Error("heartbeat update failed");
  const mock = mockStore(async (sql) => {
    if (sql.startsWith("SELECT server.process_generation")) return {
      rows: [{ process_generation: generation, heartbeat_sequence: "0" }], rowCount: 1,
    };
    if (sql.startsWith("UPDATE community_servers SET last_seen_at")) throw operationError;
    return { rows: [], rowCount: 1 };
  });

  await assert.rejects(mock.store.heartbeat(identity, {
    protocolVersion: 1, agentVersion: "1.0.0", processGeneration: generation,
    sequence: 1, processState: "running",
  }), (error) => error === operationError);
  assert.equal(mock.releasedWith(), undefined);
});
