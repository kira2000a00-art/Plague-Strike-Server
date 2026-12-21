import assert from "node:assert/strict";
import type { Pool, PoolClient } from "pg";
import test from "node:test";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";

async function assertRollbackFailure(
  invoke: (store: PostgresMatchmakingMatchStore) => Promise<unknown>,
): Promise<void> {
  const operationError = new Error("operation failed");
  const rollbackError = new Error("rollback failed");
  const released: unknown[] = [];
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: null };
      if (sql === "ROLLBACK") throw rollbackError;
      throw operationError;
    },
    release: (error?: Error) => { released.push(error); },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresMatchmakingMatchStore(pool);

  await assert.rejects(invoke(store), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, operationError);
    assert.deepEqual(error.errors, [operationError, rollbackError]);
    return true;
  });
  assert.deepEqual(released, [rollbackError]);
}

test("formReadyMatches discards its client when rollback fails", async () => {
  await assertRollbackFailure(store => store.formReadyMatches());
});

test("claimPendingMatches discards its client when rollback fails", async () => {
  await assertRollbackFailure(store => store.claimPendingMatches({
    workerId: "11111111-1111-4111-8111-111111111111",
    limit: 1,
    leaseSeconds: 30,
  }));
});

test("failAllocation discards its client when rollback fails", async () => {
  await assertRollbackFailure(store => store.failAllocation({
    matchId: "22222222-2222-4222-8222-222222222222",
    leaseToken: "33333333-3333-4333-8333-333333333333",
    retryable: true,
    maxAttempts: 3,
    retryDelaySeconds: 5,
    errorCode: "provider_unavailable",
  }));
});
