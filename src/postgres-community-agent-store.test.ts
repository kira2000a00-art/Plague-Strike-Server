import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const deliveredGeneration = "30000000-0000-4000-8000-000000000003";

function makeStore(selectRows: Array<{ status: string; delivered_process_generation: string }>) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      statements.push({ sql, params });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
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
  const { store, statements } = makeStore([{
    status: "running",
    delivered_process_generation: deliveredGeneration,
  }]);

  const result = await store.reportCommandResult({
    identity: { communityServerId: serverId, credentialId },
    processGeneration: deliveredGeneration,
    commandId: "40000000-0000-4000-8000-000000000004",
    state: "succeeded",
  });

  assert.equal(result, "updated");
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
