import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import test from "node:test";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";

test("provider provisioning manual retry discards its client when rollback fails", async () => {
  const operationError = new Error("simulated provisioning audit query failure");
  const rollbackError = new Error("simulated rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT status, failure_attempts")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in provider provisioning test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresProviderProvisioningStore({ connect: async () => client } as unknown as Pool);

  await assert.rejects(store.retryDeadLetter(randomUUID(), "operator:fault-test"),
    error => error === operationError);
  assert.equal(releasedWith, rollbackError);
});

test("provider provisioning manual retry normally releases its client after rollback", async () => {
  const operationError = new Error("simulated provisioning audit query failure");
  let releaseCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT status, failure_attempts")) throw operationError;
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw new Error("Unexpected SQL in provider provisioning test: " + sql);
    },
    release: (error?: Error) => { releaseCalls += 1; releasedWith = error; },
  };
  const store = new PostgresProviderProvisioningStore({ connect: async () => client } as unknown as Pool);

  await assert.rejects(store.retryDeadLetter(randomUUID(), "operator:fault-test"),
    error => error === operationError);
  assert.equal(releaseCalls, 1);
  assert.equal(releasedWith, undefined);
});
