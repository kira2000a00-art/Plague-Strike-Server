import assert from "node:assert/strict";
import test from "node:test";
import {
  inventoryWorkerPrincipalPolicy,
  parseInventoryCommandWorkerEnvironment,
} from "./inventory-command-worker-config.js";

const validEnv = {
  DATABASE_SSL: "true",
  INVENTORY_SERVICE_KEY_ID: "mission-worker-v1",
  INVENTORY_SERVICE_PRINCIPAL_ID: "mission-reward-worker",
  INVENTORY_GRANT_ORIGINS: "reward,case,compensation",
};
const credentials = {
  databaseUrl: "postgres://psz_inventory:secret@127.0.0.1:5432/psz",
  serviceSecret: "inventory-worker-secret-at-least-32-bytes",
};

test("parses loopback-only inventory worker configuration and least-privilege policy", () => {
  const environment = parseInventoryCommandWorkerEnvironment(validEnv, credentials);
  assert.equal(environment.host, "127.0.0.1");
  assert.equal(environment.port, 8091);
  assert.equal(environment.statementTimeoutMs, 8_000);
  assert.equal(environment.lockTimeoutMs, 2_000);
  assert.equal(environment.idleInTransactionTimeoutMs, 10_000);
  assert.equal(environment.transactionTimeoutMs, 20_000);
  assert.deepEqual(environment.grantOrigins, ["reward", "case", "compensation"]);
  assert.deepEqual(inventoryWorkerPrincipalPolicy(environment), {
    "mission-reward-worker": {
      actorKind: "system",
      grantOrigins: ["reward", "case", "compensation"],
      canRevoke: false,
    },
  });
});

test("rejects non-loopback binding", () => {
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv, INVENTORY_WORKER_HOST: "0.0.0.0",
  }, credentials), /loopback-only/);
});

test("rejects malformed grant origins and duplicate permissions", () => {
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv, INVENTORY_GRANT_ORIGINS: "reward,purchase",
  }, credentials), /GRANT_ORIGINS/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv, INVENTORY_GRANT_ORIGINS: "reward,reward",
  }, credentials), /GRANT_ORIGINS/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv, INVENTORY_GRANT_ORIGINS: "reward,,case",
  }, credentials), /GRANT_ORIGINS/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv, INVENTORY_GRANT_ORIGINS: "reward,",
  }, credentials), /GRANT_ORIGINS/);
});

test("requires a sufficiently long credential and explicit TLS setting", () => {
  assert.throws(() => parseInventoryCommandWorkerEnvironment(validEnv, {
    ...credentials, serviceSecret: "short",
  }), /at least 32/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv, DATABASE_SSL: "",
  }, credentials), /DATABASE_SSL/);
});

test("rejects invalid service identity and PostgreSQL URL", () => {
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv, INVENTORY_SERVICE_KEY_ID: "bad key",
  }, credentials), /SERVICE_KEY_ID/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment(validEnv, {
    ...credentials, databaseUrl: "https://example.com",
  }), /postgres:\/\/ or postgresql:\/\//);
});

test("rejects unbounded or internally inconsistent PostgreSQL timeout configuration", () => {
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv,
    PG_STATEMENT_TIMEOUT_MS: "500",
  }, credentials), /PG_STATEMENT_TIMEOUT_MS/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv,
    PG_STATEMENT_TIMEOUT_MS: "5000",
    PG_LOCK_TIMEOUT_MS: "5000",
  }, credentials), /must be lower than/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv,
    PG_IDLE_IN_TRANSACTION_TIMEOUT_MS: "999999",
  }, credentials), /PG_IDLE_IN_TRANSACTION_TIMEOUT_MS/);
  assert.throws(() => parseInventoryCommandWorkerEnvironment({
    ...validEnv,
    PG_TRANSACTION_TIMEOUT_MS: "10000",
  }, credentials), /greater than statement and idle-in-transaction/);
});
