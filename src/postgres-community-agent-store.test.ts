import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const generation = "30000000-0000-4000-8000-000000000003";
const commandId = "40000000-0000-4000-8000-000000000004";

function createStore(currentGeneration = generation) {
  const statements: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      statements.push({ sql: normalized, values });
      if (normalized.startsWith("SELECT server.process_generation")) {
        return { rowCount: 1, rows: [{ process_generation: currentGeneration }] };
      }
      if (normalized.startsWith("SELECT command_id, community_server_id")) {
        return {
          rowCount: 1,
          rows: [{
            command_id: commandId,
            community_server_id: serverId,
            idempotency_key: "restart-1",
            operation: "server.restart",
            parameters: {},
            created_at: new Date("2026-12-26T00:00:00.000Z"),
            expires_at: new Date("2026-12-26T00:02:00.000Z"),
          }],
        };
      }
      if (normalized.startsWith("UPDATE community_server_commands SET status = 'delivered'")) {
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };
  const pool = {
    async connect() { return client; },
    async query() { throw new Error("Unexpected pool-level query."); },
  } as unknown as Pool;
  return { store: new PostgresCommunityAgentStore(pool, { rateLimitPepper: "x".repeat(32) }), statements };
}

test("poll reclaims an unacknowledged delivery after its lease and redelivers the same command", async () => {
  const { store, statements } = createStore();
  const command = await store.pollCommand({ communityServerId: serverId, credentialId }, generation);

  assert.equal(typeof command, "object");
  assert.equal(command && command !== "stale_generation" ? command.commandId : null, commandId);

  const expireIndex = statements.findIndex(item =>
    item.sql.includes("status IN ('queued','delivered','accepted','running')") &&
    item.sql.includes("expires_at <= clock_timestamp()"));
  const reclaimIndex = statements.findIndex(item =>
    item.sql.includes("SET status = 'queued', delivered_at = NULL") &&
    item.sql.includes("delivered_at <= clock_timestamp() - interval '60 seconds'") &&
    item.sql.includes("delivered_process_generation IS DISTINCT FROM $2::uuid") &&
    item.sql.includes("delivered_at = NULL") &&
    item.sql.includes("delivered_process_generation = NULL"));
  const selectIndex = statements.findIndex(item =>
    item.sql.startsWith("SELECT command_id, community_server_id"));
  const deliverIndex = statements.findIndex(item =>
    item.sql.startsWith("UPDATE community_server_commands SET status = 'delivered'"));

  assert.ok(expireIndex >= 0, "poll must expire overdue commands, including delivered commands");
  assert.ok(reclaimIndex > expireIndex, "poll must reclaim only after terminal expiry processing");
  assert.deepEqual(statements[reclaimIndex]?.values, [serverId, generation]);
  assert.ok(selectIndex > reclaimIndex, "reclaimed command must be eligible for the same poll");
  assert.ok(deliverIndex > selectIndex, "reclaimed command must be leased again before returning");
});

test("poll does not touch commands when the process generation is stale", async () => {
  const { store, statements } = createStore("50000000-0000-4000-8000-000000000005");
  const result = await store.pollCommand({ communityServerId: serverId, credentialId }, generation);

  assert.equal(result, "stale_generation");
  assert.equal(statements.some(item => item.sql.includes("SET status = 'queued', delivered_at = NULL")), false);
});
