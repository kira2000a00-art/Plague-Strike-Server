import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import test from "node:test";
import { PostgresServerProcessBootstrapStore } from "./postgres-server-process-bootstrap-store.js";

function createPoolHarness(claimRows: unknown[] = []) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const pool = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes("RETURNING operation.operation_id")) {
        return { rows: claimRows, rowCount: claimRows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Pool;
  return { pool, calls };
}

test("bootstrap claim counts expired leases against maxAttempts and returns the updated attempt", async () => {
  const workerId = randomUUID();
  const operationId = randomUUID();
  const leaseToken = randomUUID();
  const { pool, calls } = createPoolHarness([{
    operation_id: operationId,
    provisioning_operation_id: randomUUID(),
    registration_request_id: randomUUID(),
    server_instance_id: randomUUID(),
    provider_server_id: "provider-server-1",
    process_generation: "2",
    status: "secrets_delivered",
    secret_delivery_receipt: "secret-receipt",
    start_receipt: null,
    failure_attempts: 1,
    locked_by: leaseToken,
  }]);
  const store = new PostgresServerProcessBootstrapStore(pool);

  const claimed = await store.claim({
    workerId, operationId, limit: 1, leaseSeconds: 30, maxAttempts: 3,
  });

  assert.equal(calls.length, 2, "exhaustion quarantine runs before claiming");
  assert.match(calls[0]!.sql, /failure_attempts \\+ CASE WHEN locked_until IS NOT NULL/);
  assert.match(calls[0]!.sql, /bootstrap_lease_expired/);
  assert.deepEqual(calls[0]!.values, [3, operationId]);
  assert.match(calls[1]!.sql, /failure_attempts < \$5/);
  assert.match(calls[1]!.sql, /failure_attempts = operation\.failure_attempts \+ CASE/);
  assert.deepEqual(calls[1]!.values, [1, 30, workerId, operationId, 3]);
  assert.equal(claimed[0]?.attempt, 2);
  assert.equal(claimed[0]?.phase, "secrets_delivered");
});

test("bootstrap claim rejects invalid maxAttempts before database access", async () => {
  const { pool, calls } = createPoolHarness();
  const store = new PostgresServerProcessBootstrapStore(pool);
  await assert.rejects(
    store.claim({ workerId: randomUUID(), maxAttempts: 0 }),
    TypeError,
  );
  assert.equal(calls.length, 0);
});
