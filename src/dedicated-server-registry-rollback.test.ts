import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Pool, PoolClient } from "pg";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";

const operationError = new Error("simulated registry query failure");
const rollbackError = new Error("simulated registry rollback failure");

function createRegistryHarness() {
  let releasedWith: Error | undefined;
  let rollbackCalls = 0;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "ROLLBACK") {
        rollbackCalls += 1;
        throw rollbackError;
      }
      throw operationError;
    },
    release: (error?: Error) => {
      releasedWith = error;
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  return {
    registry: new PostgresDedicatedServerRegistry(pool),
    get releasedWith() { return releasedWith; },
    get rollbackCalls() { return rollbackCalls; },
  };
}

const validProvisionCommand = {
  registrationRequestId: randomUUID(),
  providerServerId: "provider-server-1",
  region: "europe" as const,
  buildId: "psz-test",
  gamePort: 27015,
  maxPlayers: 10,
  heartbeatToken: "pszsrv_" + "A".repeat(43),
  admissionCredential: "pszproc_" + "B".repeat(43),
};

test("registry discards the connection when provision rollback fails", async () => {
  const h = createRegistryHarness();
  await assert.rejects(h.registry.provision(validProvisionCommand), error => error === operationError);
  assert.equal(h.rollbackCalls, 1);
  assert.equal(h.releasedWith, rollbackError);
});

test("registry discards the connection when credential rotation rollback fails", async () => {
  const h = createRegistryHarness();
  await assert.rejects(h.registry.rotateAdmissionCredential(randomUUID(), {
    expectedProcessGeneration: 1,
    admissionCredential: "pszproc_" + "C".repeat(43),
  }), error => error === operationError);
  assert.equal(h.rollbackCalls, 1);
  assert.equal(h.releasedWith, rollbackError);
});

test("registry discards the connection when heartbeat rollback fails", async () => {
  const h = createRegistryHarness();
  await assert.rejects(h.registry.heartbeat(
    "pszsrv_" + "D".repeat(43),
    "pszproc_" + "E".repeat(43),
    { processGeneration: 1, sequence: 1, status: "ready", currentPlayers: 0 },
  ), error => error === operationError);
  assert.equal(h.rollbackCalls, 1);
  assert.equal(h.releasedWith, rollbackError);
});

test("registry discards the connection when termination rollback fails", async () => {
  const h = createRegistryHarness();
  await assert.rejects(h.registry.markTerminated(randomUUID()), error => error === operationError);
  assert.equal(h.rollbackCalls, 1);
  assert.equal(h.releasedWith, rollbackError);
});
