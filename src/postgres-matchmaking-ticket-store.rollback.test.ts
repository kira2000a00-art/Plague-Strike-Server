import assert from "node:assert/strict";
import type { Pool, PoolClient } from "pg";
import test from "node:test";
import { PostgresMatchmakingTicketStore } from "./postgres-matchmaking-ticket-store.js";

const command = {
  accountId: "psz-account-rollback",
  requestId: "rollback-request",
  region: "europe" as const,
  playlist: "containment",
  buildId: "psz-0.1.0",
};

async function assertRollbackFailure(
  invoke: (store: PostgresMatchmakingTicketStore) => Promise<unknown>,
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
  const store = new PostgresMatchmakingTicketStore(pool);

  await assert.rejects(invoke(store), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, operationError);
    assert.deepEqual(error.errors, [operationError, rollbackError]);
    return true;
  });
  assert.deepEqual(released, [rollbackError]);
}

async function assertSuccessfulRollbackPreservesOperationError(
  invoke: (store: PostgresMatchmakingTicketStore) => Promise<unknown>,
): Promise<void> {
  const operationError = new Error("operation failed");
  const released: unknown[] = [];
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: null };
      if (sql === "ROLLBACK") return { rows: [], rowCount: null };
      throw operationError;
    },
    release: (error?: Error) => { released.push(error); },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresMatchmakingTicketStore(pool);

  await assert.rejects(invoke(store), error => error === operationError);
  assert.deepEqual(released, [undefined]);
}

test("enqueue discards its client when rollback fails", async () => {
  await assertRollbackFailure(store => store.enqueue(command));
});

test("cancel discards its client when rollback fails", async () => {
  await assertRollbackFailure(store => store.cancel(command.accountId));
});

test("enqueue preserves the original operation error after successful rollback", async () => {
  await assertSuccessfulRollbackPreservesOperationError(store => store.enqueue(command));
});

test("cancel preserves the original operation error after successful rollback", async () => {
  await assertSuccessfulRollbackPreservesOperationError(store => store.cancel(command.accountId));
});
