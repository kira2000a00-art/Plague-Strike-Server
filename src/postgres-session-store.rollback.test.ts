import assert from "node:assert/strict";
import type { Pool, PoolClient, QueryResult } from "pg";
import test from "node:test";
import { PostgresSessionStore } from "./postgres-session-store.js";

type QueryHandler = (sql: string) => Promise<Partial<QueryResult>>;

function mockPool(handler: QueryHandler) {
  const calls: string[] = [];
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      return await handler(sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const pool = {
    connect: async () => client,
    query: async () => { throw new Error("Unexpected pool.query call"); },
  };
  return {
    store: new PostgresSessionStore(pool as unknown as Pool),
    calls,
    releasedWith: () => releasedWith,
  };
}

const session = {
  id: "session-1",
  accountId: "account-1",
  tokenHash: "a".repeat(64),
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  expiresAt: new Date("2026-01-01T01:00:00.000Z"),
  absoluteExpiresAt: new Date("2026-01-02T00:00:00.000Z"),
};

test("session create discards its connection when rollback fails", async () => {
  const operationError = new Error("token insert failed");
  const rollbackError = new Error("rollback failed");
  const mock = mockPool(async (sql) => {
    if (sql.startsWith("INSERT INTO account_session_tokens")) throw operationError;
    if (sql === "ROLLBACK") throw rollbackError;
    return {};
  });

  await assert.rejects(mock.store.create(session), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [operationError, rollbackError]);
    return true;
  });
  assert.equal(mock.calls.filter((sql) => sql === "ROLLBACK").length, 1);
  assert.equal(mock.releasedWith(), rollbackError);
});

test("session create preserves the operation error when rollback succeeds", async () => {
  const operationError = new Error("token insert failed");
  const mock = mockPool(async (sql) => {
    if (sql.startsWith("INSERT INTO account_session_tokens")) throw operationError;
    return {};
  });

  await assert.rejects(mock.store.create(session), (error) => error === operationError);
  assert.equal(mock.releasedWith(), undefined);
});

test("session rotation discards its connection when an expected-result rollback fails", async () => {
  const rollbackError = new Error("rollback failed");
  const mock = mockPool(async (sql) => {
    if (sql.startsWith("SELECT s.id")) return { rowCount: 0, rows: [] };
    if (sql === "ROLLBACK") throw rollbackError;
    return {};
  });

  await assert.rejects(mock.store.rotate({
    id: session.id, oldTokenHash: session.tokenHash, newTokenHash: "b".repeat(64),
    now: session.createdAt, expiresAt: session.expiresAt,
  }), (error) => error === rollbackError);
  assert.equal(mock.releasedWith(), rollbackError);
});

test("session rotation preserves operation and rollback errors", async () => {
  const operationError = new Error("token insert failed");
  const rollbackError = new Error("rollback failed");
  const mock = mockPool(async (sql) => {
    if (sql.startsWith("SELECT s.id")) return { rowCount: 1, rows: [{ id: session.id }] };
    if (sql.startsWith("UPDATE account_session_tokens")) return { rowCount: 1, rows: [] };
    if (sql.startsWith("INSERT INTO account_session_tokens")) throw operationError;
    if (sql === "ROLLBACK") throw rollbackError;
    return { rowCount: 1, rows: [] };
  });

  await assert.rejects(mock.store.rotate({
    id: session.id, oldTokenHash: session.tokenHash, newTokenHash: "b".repeat(64),
    now: session.createdAt, expiresAt: session.expiresAt,
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [operationError, rollbackError]);
    return true;
  });
  assert.equal(mock.releasedWith(), rollbackError);
});
