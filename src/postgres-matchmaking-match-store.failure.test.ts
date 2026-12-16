import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { PostgresMatchmakingMatchStore } from "./postgres-matchmaking-match-store.js";

const command = {
  matchId: "11111111-1111-4111-8111-111111111111",
  leaseToken: "22222222-2222-4222-8222-222222222222",
  retryable: true,
  maxAttempts: 12,
  retryDelaySeconds: 5,
  errorCode: "no_server_capacity",
};

function fakePool(options: {
  beginError?: Error;
  selectError?: Error;
  rollbackError?: Error;
}) {
  const calls: string[] = [];
  let releasedWith: Error | undefined;
  const client = {
    query: async (query: string) => {
      const sql = query.trim().toUpperCase();
      calls.push(sql.startsWith("SELECT") ? "SELECT" : sql);
      if (sql === "BEGIN" && options.beginError) throw options.beginError;
      if (sql.startsWith("SELECT") && options.selectError) throw options.selectError;
      if (sql === "ROLLBACK" && options.rollbackError) throw options.rollbackError;
      return { rows: [], rowCount: 0 };
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return {
    store: new PostgresMatchmakingMatchStore(pool),
    calls,
    releasedWith: () => releasedWith,
  };
}

test("failAllocation rolls back when BEGIN acknowledgement is uncertain", async () => {
  const beginError = new Error("BEGIN acknowledgement lost");
  const h = fakePool({ beginError });
  await assert.rejects(h.store.failAllocation(command), error => error === beginError);
  assert.deepEqual(h.calls, ["BEGIN", "ROLLBACK"]);
  assert.equal(h.releasedWith(), undefined);
});

test("failAllocation destroys the client when rollback fails and preserves the original error", async () => {
  const operationError = new Error("allocation failure query failed");
  const rollbackError = new Error("rollback failed");
  const h = fakePool({ selectError: operationError, rollbackError });
  await assert.rejects(h.store.failAllocation(command), error => error === operationError);
  assert.deepEqual(h.calls, ["BEGIN", "SELECT", "ROLLBACK"]);
  assert.equal(h.releasedWith(), rollbackError);
});

test("failAllocation releases a normally rolled-back client without destroying it", async () => {
  const operationError = new Error("allocation failure query failed");
  const h = fakePool({ selectError: operationError });
  await assert.rejects(h.store.failAllocation(command), error => error === operationError);
  assert.deepEqual(h.calls, ["BEGIN", "SELECT", "ROLLBACK"]);
  assert.equal(h.releasedWith(), undefined);
});

const completionCommand = {
  matchId: "11111111-1111-4111-8111-111111111111",
  leaseToken: "22222222-2222-4222-8222-222222222222",
  serverInstanceId: "33333333-3333-4333-8333-333333333333",
};

test("completeAllocation rolls back when BEGIN acknowledgement is uncertain", async () => {
  const beginError = new Error("BEGIN acknowledgement lost");
  const h = fakePool({ beginError });
  await assert.rejects(
    h.store.completeAllocation(
      completionCommand.matchId, completionCommand.leaseToken, completionCommand.serverInstanceId,
    ),
    error => error === beginError,
  );
  assert.deepEqual(h.calls, ["BEGIN", "ROLLBACK"]);
  assert.equal(h.releasedWith(), undefined);
});

test("completeAllocation destroys the client when rollback fails and preserves the original error", async () => {
  const operationError = new Error("completion advisory lock query failed");
  const rollbackError = new Error("rollback failed");
  const h = fakePool({ selectError: operationError, rollbackError });
  await assert.rejects(
    h.store.completeAllocation(
      completionCommand.matchId, completionCommand.leaseToken, completionCommand.serverInstanceId,
    ),
    error => error === operationError,
  );
  assert.deepEqual(h.calls, ["BEGIN", "SELECT", "ROLLBACK"]);
  assert.equal(h.releasedWith(), rollbackError);
});

test("completeAllocation releases a normally rolled-back client without destroying it", async () => {
  const operationError = new Error("completion advisory lock query failed");
  const h = fakePool({ selectError: operationError });
  await assert.rejects(
    h.store.completeAllocation(
      completionCommand.matchId, completionCommand.leaseToken, completionCommand.serverInstanceId,
    ),
    error => error === operationError,
  );
  assert.deepEqual(h.calls, ["BEGIN", "SELECT", "ROLLBACK"]);
  assert.equal(h.releasedWith(), undefined);
});
