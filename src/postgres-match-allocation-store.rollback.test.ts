import assert from "node:assert/strict";
import type { Pool, PoolClient } from "pg";
import test from "node:test";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";

function createMockStore(
  query: (sql: string) => Promise<{ rows: unknown[]; rowCount?: number | null }>,
) {
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => query(sql),
    release: (error?: Error) => { releasedWith = error; },
  } as unknown as PoolClient;
  const pool = { connect: async () => client } as unknown as Pool;
  return {
    store: new PostgresMatchAllocationStore(pool, 30),
    getReleasedWith: () => releasedWith,
  };
}

const command = {
  matchId: "rollback-test-match",
  region: "europe" as const,
  buildId: "test-build",
  accountIds: ["rollback-test-account"],
  allocationRequestIds: ["rollback-test-request"],
  expiresAtSeconds: Math.floor(Date.now() / 1000) + 120,
};

test("allocation result rollback failure discards the PostgreSQL client", async () => {
  const rollbackError = new Error("rollback connection failure");
  let rollbackAttempts = 0;
  const { store, getReleasedWith } = createMockStore(async (sql) => {
    if (sql === "ROLLBACK") {
      rollbackAttempts += 1;
      throw rollbackError;
    }
    if (sql === "SELECT to_timestamp($1) > clock_timestamp() AS expiry_future") {
      return { rows: [{ expiry_future: false }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  await assert.rejects(store.allocateMatch(command), error => error === rollbackError);
  assert.equal(rollbackAttempts, 1);
  assert.equal(getReleasedWith(), rollbackError);
});

test("allocation operation and rollback failures are both preserved", async () => {
  const operationError = new Error("allocation query failure");
  const rollbackError = new Error("rollback connection failure");
  const { store, getReleasedWith } = createMockStore(async (sql) => {
    if (sql === "ROLLBACK") throw rollbackError;
    if (sql === "BEGIN") return { rows: [], rowCount: null };
    throw operationError;
  });

  await assert.rejects(store.allocateMatch(command), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, operationError);
    assert.deepEqual(error.errors, [operationError, rollbackError]);
    return true;
  });
  assert.equal(getReleasedWith(), rollbackError);
});

test("successful rollback preserves the original allocation operation error", async () => {
  const operationError = new Error("allocation query failure");
  const { store, getReleasedWith } = createMockStore(async (sql) => {
    if (sql === "ROLLBACK") return { rows: [], rowCount: null };
    if (sql === "BEGIN") return { rows: [], rowCount: null };
    throw operationError;
  });

  await assert.rejects(store.allocateMatch(command), error => error === operationError);
  assert.equal(getReleasedWith(), undefined);
});
