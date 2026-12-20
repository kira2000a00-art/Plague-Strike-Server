import assert from "node:assert/strict";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { PostgresDirectoryRefreshCoordinator } from "./postgres-directory-refresh-coordinator.js";

function fakePool(locked: boolean, failOnRefresh = false, failOnRollback = false) {
  const statements: string[] = [];
  let released = false;
  let releasedWithError: Error | undefined;
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked }], rowCount: 1 };
      if (failOnRefresh && sql === "REFRESH DIRECTORY") throw new Error("provider query failed");
      if (failOnRollback && sql === "ROLLBACK") throw new Error("rollback failed");
      return { rows: [], rowCount: 0 };
    },
    release(error?: Error) { released = true; releasedWithError = error; },
  };
  const pool = {
    async connect() { return client; },
  } as unknown as Pool;
  return { pool, client, statements, wasReleased: () => released, releasedWithError: () => releasedWithError };
}

test("coordinator runs refresh on the locked client and commits", async () => {
  const fake = fakePool(true);
  const coordinator = new PostgresDirectoryRefreshCoordinator(fake.pool);
  const result = await coordinator.execute(
    async executor => {
      assert.equal(executor, fake.client);
      await executor.query("REFRESH DIRECTORY");
      return "fresh";
    },
    async () => "fallback",
    async () => "busy",
  );
  assert.equal(result, "fresh");
  assert.deepEqual(fake.statements, [
    "BEGIN",
    "SELECT pg_try_advisory_xact_lock($1::integer, $2::integer) AS locked",
    "SAVEPOINT community_directory_refresh",
    "REFRESH DIRECTORY",
    "RELEASE SAVEPOINT community_directory_refresh",
    "COMMIT",
  ]);
  assert.equal(fake.wasReleased(), true);
});

test("coordinator reads the existing snapshot without refreshing when lock is busy", async () => {
  const fake = fakePool(false);
  const coordinator = new PostgresDirectoryRefreshCoordinator(fake.pool);
  let refreshCalls = 0;
  const result = await coordinator.execute(
    async () => { refreshCalls += 1; return "fresh"; },
    async () => "fallback",
    async executor => {
      assert.equal(executor, fake.client);
      await executor.query("READ SNAPSHOT");
      return "current";
    },
  );
  assert.equal(result, "current");
  assert.equal(refreshCalls, 0);
  assert.deepEqual(fake.statements, [
    "BEGIN",
    "SELECT pg_try_advisory_xact_lock($1::integer, $2::integer) AS locked",
    "READ SNAPSHOT",
    "COMMIT",
  ]);
  assert.equal(fake.wasReleased(), true);
});

test("coordinator rolls back to savepoint before stale fallback after SQL failure", async () => {
  const fake = fakePool(true, true);
  const coordinator = new PostgresDirectoryRefreshCoordinator(fake.pool);
  const result = await coordinator.execute(
    async executor => {
      await executor.query("REFRESH DIRECTORY");
      return "fresh";
    },
    async executor => {
      await executor.query("READ LAST SNAPSHOT");
      await executor.query("WRITE STALE SNAPSHOT");
      return "stale";
    },
    async () => "busy",
  );
  assert.equal(result, "stale");
  assert.deepEqual(fake.statements, [
    "BEGIN",
    "SELECT pg_try_advisory_xact_lock($1::integer, $2::integer) AS locked",
    "SAVEPOINT community_directory_refresh",
    "REFRESH DIRECTORY",
    "ROLLBACK TO SAVEPOINT community_directory_refresh",
    "READ LAST SNAPSHOT",
    "WRITE STALE SNAPSHOT",
    "RELEASE SAVEPOINT community_directory_refresh",
    "COMMIT",
  ]);
  assert.equal(fake.wasReleased(), true);
});

test("coordinator rolls back the transaction and releases the client when fallback fails", async () => {
  const fake = fakePool(true, true);
  const coordinator = new PostgresDirectoryRefreshCoordinator(fake.pool);
  await assert.rejects(coordinator.execute(
    async executor => { await executor.query("REFRESH DIRECTORY"); return "fresh"; },
    async () => { throw new Error("snapshot unavailable"); },
    async () => "busy",
  ), /snapshot unavailable/);
  assert.equal(fake.statements.at(-1), "ROLLBACK");
  assert.equal(fake.wasReleased(), true);
});

 
test("coordinator destroys the client when transaction rollback fails", async () => {
  const fake = fakePool(true, true, true);
  const coordinator = new PostgresDirectoryRefreshCoordinator(fake.pool);
  await assert.rejects(coordinator.execute(
    async executor => { await executor.query("REFRESH DIRECTORY"); return "fresh"; },
    async () => { throw new Error("snapshot unavailable"); },
    async () => "busy",
  ), /snapshot unavailable/);
  assert.equal(fake.wasReleased(), true);
  assert.equal(fake.releasedWithError()?.message, "rollback failed");
});
