import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import test from "node:test";
import {
  PostgresExpiredMatchRecoveryShardLeases,
  type ExpiredMatchRecoveryShardLease,
} from "./postgres-expired-match-recovery-shard-leases.js";

function lease(): ExpiredMatchRecoveryShardLease {
  return {
    shardId: 0,
    ownerId: randomUUID(),
    ownershipEpoch: "1",
    leaseExpiresAt: new Date(Date.now() + 60_000),
  };
}

function fakePool(client: PoolClient): Pool {
  return { connect: async () => client } as unknown as Pool;
}

test("withOwnedShard preserves operation and rollback errors and discards the client", async () => {
  const operationError = new Error("injected protected operation failure");
  const rollbackError = new Error("injected rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      if (sql.includes("FROM expired_match_recovery_shard_ownership")) {
        return { rowCount: 1, rows: [{ shard_id: 0 }] };
      }
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  } as unknown as PoolClient;
  const leases = new PostgresExpiredMatchRecoveryShardLeases(fakePool(client));

  await assert.rejects(
    leases.withOwnedShard(lease(), async () => { throw operationError; }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, operationError);
      assert.deepEqual(error.errors, [operationError, rollbackError]);
      return true;
    },
  );
  assert.equal(releasedWith, rollbackError);
});

test("withOwnedShard preserves the original operation error when rollback succeeds", async () => {
  const operationError = new Error("injected protected operation failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      if (sql.includes("FROM expired_match_recovery_shard_ownership")) {
        return { rowCount: 1, rows: [{ shard_id: 0 }] };
      }
      if (sql === "ROLLBACK") return { rowCount: null, rows: [] };
      throw new Error("Unexpected SQL: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  } as unknown as PoolClient;
  const leases = new PostgresExpiredMatchRecoveryShardLeases(fakePool(client));

  await assert.rejects(
    leases.withOwnedShard(lease(), async () => { throw operationError; }),
    error => error === operationError,
  );
  assert.equal(releasedWith, undefined);
});

test("withOwnedShard attempts stale-lease rollback once and discards a broken client", async () => {
  const rollbackError = new Error("injected stale-lease rollback failure");
  let rollbackAttempts = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rowCount: null, rows: [] };
      if (sql.includes("FROM expired_match_recovery_shard_ownership")) {
        return { rowCount: 0, rows: [] };
      }
      if (sql === "ROLLBACK") {
        rollbackAttempts += 1;
        throw rollbackError;
      }
      throw new Error("Unexpected SQL: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  } as unknown as PoolClient;
  const leases = new PostgresExpiredMatchRecoveryShardLeases(fakePool(client));

  await assert.rejects(
    leases.withOwnedShard(lease(), async () => "must-not-run"),
    error => error === rollbackError,
  );
  assert.equal(rollbackAttempts, 1);
  assert.equal(releasedWith, rollbackError);
});
