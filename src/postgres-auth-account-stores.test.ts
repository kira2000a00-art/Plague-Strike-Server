import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PostgresOidcAccountStore } from "./postgres-oidc-account-store.js";
import { PostgresSteamAccountStore } from "./postgres-steam-account-store.js";

type MockClient = {
  query(sql: string): Promise<{ rows: Array<{ account_id?: string }>; rowCount: number }>;
  release(error?: Error): void;
};

function mockPool(client: MockClient) {
  return {
    connect: async () => client,
    query: async () => { throw new Error("Unexpected pool-level query."); },
  };
}

for (const scenario of [
  {
    name: "OIDC",
    makeStore: (pool: ReturnType<typeof mockPool>) => new PostgresOidcAccountStore(pool as never),
    invoke: (store: PostgresOidcAccountStore) => store.findOrCreate({
      proposedAccountId: randomUUID(), provider: "apple", providerSubject: "apple-subject-1",
    }),
  },
  {
    name: "Steam",
    makeStore: (pool: ReturnType<typeof mockPool>) => new PostgresSteamAccountStore(pool as never),
    invoke: (store: PostgresSteamAccountStore) => store.findOrCreateSteamAccount({
      proposedAccountId: randomUUID(), steamId: "76561198000000001",
    }),
  },
]) {
  test(`${scenario.name} account store destroys a client when rollback fails`, async () => {
    const operationError = new Error("simulated identity insert failure");
    const rollbackError = new Error("simulated rollback connection failure");
    let releasedWith: Error | undefined;
    const client: MockClient = {
      query: async sql => {
        if (sql === "BEGIN") return { rows: [], rowCount: 0 };
        if (sql.startsWith("INSERT INTO accounts")) return { rows: [{ account_id: "new-account" }], rowCount: 1 };
        if (sql.startsWith("INSERT INTO account_platform_identities")) throw operationError;
        if (sql === "ROLLBACK") throw rollbackError;
        throw new Error("Unexpected SQL: " + sql);
      },
      release: error => { releasedWith = error; },
    };
    const store = scenario.makeStore(mockPool(client));
    await assert.rejects(scenario.invoke(store as never), error => error === operationError);
    assert.equal(releasedWith, rollbackError);
  });

  test(`${scenario.name} account store refuses a colliding proposed account ID`, async () => {
    let identityInsertAttempted = false;
    let rollbackCalled = false;
    const client: MockClient = {
      query: async sql => {
        if (sql === "BEGIN") return { rows: [], rowCount: 0 };
        if (sql.startsWith("INSERT INTO accounts")) return { rows: [], rowCount: 0 };
        if (sql.startsWith("INSERT INTO account_platform_identities")) {
          identityInsertAttempted = true;
          return { rows: [{ account_id: "existing-account" }], rowCount: 1 };
        }
        if (sql === "ROLLBACK") { rollbackCalled = true; return { rows: [], rowCount: 0 }; }
        throw new Error("Unexpected SQL: " + sql);
      },
      release: () => undefined,
    };
    const store = scenario.makeStore(mockPool(client));
    await assert.rejects(scenario.invoke(store as never), /already exists; refusing identity attachment/);
    assert.equal(identityInsertAttempted, false);
    assert.equal(rollbackCalled, true);
  });
}
