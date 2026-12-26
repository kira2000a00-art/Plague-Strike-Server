import assert from "node:assert/strict";
import type { Pool } from "pg";
import test from "node:test";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import type { AllocateMatchCommand, CreateMatchAllocationCommand } from "./postgres-match-allocation-store.js";

type Operation = "allocateMatch" | "createAllocation";

function allocateMatchCommand(): AllocateMatchCommand {
  return {
    matchId: "11111111-1111-4111-8111-111111111111",
    leaseToken: "33333333-3333-4333-8333-333333333333",
    region: "europe",
    buildId: "psz-0.1.0",
    accountIds: Array.from({ length: 10 }, (_, index) => `account-${index + 1}`),
    allocationRequestIds: Array.from({ length: 10 }, (_, index) => `allocation-request-${index + 1}`),
    expiresAtSeconds: 1_900_000_000,
  };
}

function createAllocationCommand(): CreateMatchAllocationCommand {
  return {
    allocationRequestId: "allocation-request-1",
    accountId: "account-1",
    matchId: "match-1",
    serverInstanceId: "22222222-2222-4222-8222-222222222222",
    serverProcessGeneration: 1,
    expiresAtSeconds: 1_900_000_000,
  };
}

function invoke(store: PostgresMatchAllocationStore, operation: Operation): Promise<unknown> {
  return operation === "allocateMatch"
    ? store.allocateMatch(allocateMatchCommand())
    : store.createAllocation(createAllocationCommand());
}

function makeStore(query: (sql: string) => Promise<unknown>) {
  let releasedWith: Error | undefined;
  let releaseCalls = 0;
  const client = {
    query: async (sql: string) => query(sql),
    release: (error?: Error) => {
      releaseCalls += 1;
      releasedWith = error;
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return {
    store: new PostgresMatchAllocationStore(pool, 30),
    get releasedWith() { return releasedWith; },
    get releaseCalls() { return releaseCalls; },
  };
}

for (const operation of ["allocateMatch", "createAllocation"] as const) {
  test(operation + " discards a client when rollback fails and preserves the operation error", async () => {
    const operationError = new Error("simulated allocation query failure");
    const rollbackError = new Error("simulated allocation rollback failure");
    const h = makeStore(async sql => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "ROLLBACK") throw rollbackError;
      throw operationError;
    });

    await assert.rejects(invoke(h.store, operation), error => error === operationError);
    assert.equal(h.releaseCalls, 1);
    assert.equal(h.releasedWith, rollbackError);
  });

  test(operation + " reuses a client only after rollback succeeds", async () => {
    const operationError = new Error("simulated allocation query failure");
    const h = makeStore(async sql => {
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw operationError;
    });

    await assert.rejects(invoke(h.store, operation), error => error === operationError);
    assert.equal(h.releaseCalls, 1);
    assert.equal(h.releasedWith, undefined);
  });

  test(operation + " rolls back when the BEGIN acknowledgement is uncertain", async () => {
    const beginError = new Error("simulated lost BEGIN acknowledgement");
    let rollbackCalls = 0;
    const h = makeStore(async sql => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") {
        rollbackCalls += 1;
        return { rows: [], rowCount: 0 };
      }
      throw new Error("Unexpected SQL in uncertain BEGIN test: " + sql);
    });

    await assert.rejects(invoke(h.store, operation), error => error === beginError);
    assert.equal(rollbackCalls, 1);
    assert.equal(h.releaseCalls, 1);
    assert.equal(h.releasedWith, undefined);
  });

  test(operation + " destroys the client when uncertain BEGIN cannot be rolled back", async () => {
    const beginError = new Error("simulated lost BEGIN acknowledgement");
    const rollbackError = new Error("simulated rollback failure");
    const h = makeStore(async sql => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in uncertain BEGIN rollback-failure test: " + sql);
    });

    await assert.rejects(invoke(h.store, operation), error => error === beginError);
    assert.equal(h.releaseCalls, 1);
    assert.equal(h.releasedWith, rollbackError);
  });
}
