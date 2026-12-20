import assert from "node:assert/strict";
import test from "node:test";
import {
  parseProviderOperationWorkerEnvironment,
  toWorkerRuntimeConfig,
} from "./provider-operation-worker-config.js";

const base: NodeJS.ProcessEnv = {
  DATABASE_URL: "postgres://psz:secret@localhost:5432/psz",
  DATABASE_SSL: "false",
  PROVIDER_WORKER_ADAPTER_MODULE: "/opt/psz/provider-adapter.js",
};

test("provider worker environment applies bounded defaults and creates runtime config", () => {
  const parsed = parseProviderOperationWorkerEnvironment(base);
  assert.equal(parsed.pollIntervalMs, 5_000);
  assert.equal(parsed.batchSize, 5);
  assert.equal(parsed.leaseSeconds, 120);
  assert.equal(parsed.operationTimeoutMs, 60_000);
  assert.equal(parsed.maxAttempts, 12);
  assert.equal(parsed.heartbeatIntervalMs, 10_000);
  assert.equal(parsed.poolMax, 3);
  assert.deepEqual(toWorkerRuntimeConfig("40000000-0000-4000-8000-000000000004", parsed), {
    workerId: "40000000-0000-4000-8000-000000000004",
    pollIntervalMs: 5_000,
    batchSize: 5,
    leaseSeconds: 120,
    operationTimeoutMs: 60_000,
    maxAttempts: 12,
    heartbeatIntervalMs: 10_000,
  });
});

test("provider worker requires explicit database SSL mode and trusted absolute adapter path", () => {
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base, DATABASE_SSL: undefined,
  }), /DATABASE_SSL/);
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base, PROVIDER_WORKER_ADAPTER_MODULE: "./adapter.js",
  }), /absolute filesystem path/);
});

test("provider worker rejects lease shorter than operation timeout plus safety margin", () => {
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base,
    PROVIDER_WORKER_LEASE_SECONDS: "60",
    PROVIDER_WORKER_OPERATION_TIMEOUT_MS: "60000",
  }), /must exceed the operation timeout/);
});

test("provider worker rejects unsafe polling, batch and timeout bounds", () => {
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base, PROVIDER_WORKER_POLL_INTERVAL_MS: "10",
  }), /PROVIDER_WORKER_POLL_INTERVAL_MS/);
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base, PROVIDER_WORKER_BATCH_SIZE: "101",
  }), /PROVIDER_WORKER_BATCH_SIZE/);
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base, PROVIDER_WORKER_OPERATION_TIMEOUT_MS: "999999",
  }), /PROVIDER_WORKER_OPERATION_TIMEOUT_MS/);
});

test("provider worker requires PostgreSQL URL and rejects CA without SSL", () => {
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base, DATABASE_URL: "https://example.com",
  }), /postgres:\/\/ or postgresql:\/\//);
  assert.throws(() => parseProviderOperationWorkerEnvironment({
    ...base, DATABASE_SSL_CA: "not-used",
  }), /requires DATABASE_SSL=true/);
});
