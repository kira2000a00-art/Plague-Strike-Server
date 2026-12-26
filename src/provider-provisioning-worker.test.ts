import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { FakeDedicatedServerProvisioningProvider } from "./dedicated-server-provisioning-provider.js";
import type { DedicatedServerProvisioningProvider, ProviderServerResource } from "./dedicated-server-provisioning-provider.js";
import { processProviderProvisioningBatch } from "./provider-provisioning-worker.js";

const databaseUrl = process.env.DATABASE_URL;
const spec = {
  region: "europe" as const,
  buildId: "psz-test-build",
  gamePort: 27015,
  maxPlayers: 16,
  machineType: "test-small",
  imageId: "psz-test-image",
};

async function migrate(pool: Pool): Promise<void> {
  const names = (await readdir(new URL("../migrations/", import.meta.url)))
    .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
  const migrations = await Promise.all(names.map(async name => ({
    version: name.slice(0, name.indexOf("_")),
    name,
    sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
  })));
  await runMigrations(pool, migrations, "up");
}

test("provider provisioning recovers a lost create response and completes registration without duplicate resources", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const registry = new PostgresDedicatedServerRegistry(pool);
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let registrationRequestId: string | undefined;
  let serverInstanceId: string | undefined;
  try {
    await migrate(pool);
    const created = await provisioning.createIntent({ idempotencyKey, spec });
    assert.equal(created.status, "created");
    operationId = created.intent.operationId;
    assert.equal(provider.resourceCount, 0, "provider must not be called before the intent is committed");
    const repeated = await provisioning.createIntent({ idempotencyKey, spec });
    assert.equal(repeated.status, "existing");
    assert.deepEqual(repeated.intent, created.intent);
    assert.equal((await provisioning.createIntent({
      idempotencyKey, spec: { ...spec, maxPlayers: 24 },
    })).status, "conflict");

    provider.failAfterCreateOnce = true;
    const firstAttempt = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(firstAttempt.failed, 1);
    assert.equal(provider.resourceCount, 1);
    const uncertainAfterLostResponse = await pool.query<{ resource_may_exist: boolean }>(
      "SELECT resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.equal(uncertainAfterLostResponse.rows[0]?.resource_may_exist, true,
      "the create-attempt marker must commit before the provider side effect");
    const idempotentReplay = await provider.createServer({
      idempotencyKey: operationId,
      operationId,
      spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: operationId },
      signal: new AbortController().signal,
    });
    assert.equal(provider.resourceCount, 1, "replaying create with the same operation UUID must not duplicate the VM");
    const recoveredLookup = await provider.findServerByProvisioningOperationId(operationId, new AbortController().signal);
    assert.equal(recoveredLookup.status, "found");
    if (recoveredLookup.status === "found") {
      assert.equal(recoveredLookup.resource.providerServerId, idempotentReplay.providerServerId);
    }
    await pool.query(
      "UPDATE provider_provisioning_operations SET available_at = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );

    const recovered = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(recovered.resourcesSaved, 1);
    assert.equal(provider.resourceCount, 1);

    // Simulate a crash after registration enqueue commits but before the provisioning row stores its request ID.
    const resourceRow = await pool.query<{ provider_server_id: string }>(
      "SELECT provider_server_id FROM provider_provisioning_operations WHERE operation_id = $1", [operationId],
    );
    const resourceLease = (await provisioning.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, operationId }))[0];
    assert.ok(resourceLease);
    const preCrashRegistration = await registrations.enqueue({
      providerServerId: resourceRow.rows[0]!.provider_server_id,
      region: spec.region, buildId: spec.buildId, gamePort: spec.gamePort, maxPlayers: spec.maxPlayers,
    });
    assert.equal(preCrashRegistration.status, "queued");
    registrationRequestId = preCrashRegistration.command.registrationRequestId;
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );
    const handoff = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(handoff.registrationsQueued, 1);

    const operationRow = await pool.query<{ registration_request_id: string; status: string; provider_server_id: string }>(
      "SELECT registration_request_id, status, provider_server_id FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(operationRow.rows[0]?.registration_request_id, registrationRequestId);
    assert.ok(registrationRequestId);
    assert.equal(operationRow.rows[0]?.status, "registration_pending");

    const registrationWorker = randomUUID();
    const claimed = await registrations.claim({ workerId: registrationWorker, limit: 1, leaseSeconds: 30, registrationRequestId });
    const registration = claimed.find(item => item.registrationRequestId === registrationRequestId);
    assert.ok(registration);
    const provisioned = await registry.provision({
      registrationRequestId: registration.registrationRequestId,
      providerServerId: registration.providerServerId,
      region: registration.region,
      buildId: registration.buildId,
      gamePort: registration.gamePort,
      maxPlayers: registration.maxPlayers,
      heartbeatTokenHash: registration.heartbeatTokenHash,
      admissionCredentialHash: registration.admissionCredentialHash,
    });
    if (typeof provisioned === "string") throw new Error("Unexpected registration conflict.");
    serverInstanceId = provisioned.serverInstanceId;
    assert.equal(await registrations.complete(
      registration.registrationRequestId, registration.leaseToken, serverInstanceId,
    ), true);

    const finalized = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(finalized.completed, 1);
    assert.equal(provider.resourceCount, 1);
    const finalRow = await pool.query<{ status: string; server_instance_id: string }>(
      "SELECT status, server_instance_id FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.deepEqual(finalRow.rows[0], { status: "completed", server_instance_id: serverInstanceId });

    // A dead-letter provisioning retry must not resurrect work after its
    // already-registered server has entered the terminal lifecycle state.
    await pool.query(
      "UPDATE server_instances SET status = 'terminated' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'dead_letter', last_error_code = 'operator_hold', " +
      "completed_at = NULL, server_instance_id = NULL WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.equal(await provisioning.retryDeadLetter(operationId, "test-operator"), "server_unavailable");
    const terminalRetry = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(terminalRetry.rows[0], { status: "dead_letter", last_error_code: "operator_hold" });
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operator_audit WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    if (registrationRequestId) {
      await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [registrationRequestId]).catch(() => undefined);
    }
    if (serverInstanceId) {
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1", [serverInstanceId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("provisioning worker rejects ambiguous provider lookup and stale leases cannot persist resource identity", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    const currentOperationId = intent.intent.operationId;
    operationId = currentOperationId;
    const workerA = randomUUID();
    const [claimA, claimB] = await Promise.all([
      provisioning.claim({ workerId: workerA, limit: 1, leaseSeconds: 30, operationId: currentOperationId }),
      provisioning.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, operationId: currentOperationId }),
    ]);
    assert.equal(claimA.length + claimB.length, 1, "concurrent workers must not claim the same intent");
    const firstLease = claimA[0] ?? claimB[0];
    assert.ok(firstLease);
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [currentOperationId],
    );
    const secondLease = (await provisioning.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, operationId: currentOperationId }))[0];
    assert.ok(secondLease);
    assert.notEqual(firstLease.leaseToken, secondLease.leaseToken);
    assert.equal(await provisioning.markResourceMayExist({
      operationId: currentOperationId, leaseToken: secondLease.leaseToken,
    }), true, "the current lease must reserve capacity before a provider create call");
    assert.equal(await provisioning.recordResource({
      operationId: currentOperationId, leaseToken: firstLease.leaseToken,
      providerServerId: "stale-provider-resource",
      providerMetadata: { psz_managed_by: "plague-strike", psz_operation_id: currentOperationId },
    }), false);
    await provider.createServer({
      idempotencyKey: currentOperationId, operationId: currentOperationId, spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: currentOperationId },
      signal: new AbortController().signal,
    });
    provider.duplicateLookupResults = true;
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [currentOperationId],
    );
    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId: currentOperationId, limit: 1,
    });
    assert.equal(result.failed, 1);
    const row = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM provider_provisioning_operations WHERE operation_id = $1",
      [currentOperationId],
    );
    assert.equal(row.rows[0]?.status, "dead_letter");
    assert.equal(row.rows[0]?.last_error_code, "provider_ambiguous_resource");
    const marker = await pool.query<{ resource_may_exist: boolean }>(
      "SELECT resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [currentOperationId],
    );
    assert.equal(marker.rows[0]?.resource_may_exist, true,
      "an ambiguous lookup must not release the capacity reservation");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("a provider create that finishes after lease loss is reconciled with the new worker without duplicate resources", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let releaseFirstCreate!: () => void;
  let markFirstCreateStarted!: () => void;
  const firstCreateGate = new Promise<void>(resolve => { releaseFirstCreate = resolve; });
  const firstCreateStarted = new Promise<void>(resolve => { markFirstCreateStarted = resolve; });
  let createCalls = 0;
  const delayedProvider = {
    findServerByProvisioningOperationId: (id: string, signal: AbortSignal) =>
      provider.findServerByProvisioningOperationId(id, signal),
    createServer: async (input: Parameters<typeof provider.createServer>[0]) => {
      createCalls += 1;
      if (createCalls === 1) {
        markFirstCreateStarted();
        await firstCreateGate;
      }
      return provider.createServer(input);
    },
    inspectServer: (id: string, signal: AbortSignal) => provider.inspectServer(id, signal),
  };
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    const staleWorker = processProviderProvisioningBatch({
      provisioning, registrations, provider: delayedProvider, workerId: randomUUID(),
      operationId, limit: 1, leaseSeconds: 80, operationTimeoutMs: 60_000,
    });
    await firstCreateStarted;
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1::uuid",
      [operationId],
    );

    const recovered = await processProviderProvisioningBatch({
      provisioning, registrations, provider: delayedProvider, workerId: randomUUID(),
      operationId, limit: 1, leaseSeconds: 80, operationTimeoutMs: 60_000,
    });
    assert.equal(recovered.resourcesSaved, 1);
    assert.equal(provider.resourceCount, 1, "the replacement worker must create exactly one provider resource");

    releaseFirstCreate();
    const staleResult = await staleWorker;
    assert.equal(staleResult.leaseLost, 1, "the worker holding the expired lease must not persist its late result");
    assert.equal(createCalls, 2, "both workers may reach the provider, but must reuse the same operation key");
    assert.equal(provider.resourceCount, 1, "provider idempotency must collapse the late duplicate request");

    const saved = await pool.query<{ provider_server_id: string; status: string }>(
      "SELECT provider_server_id, status FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.equal(saved.rows[0]?.status, "resource_created");
    assert.equal(saved.rows[0]?.provider_server_id, "fake-provider-1");
  } finally {
    releaseFirstCreate();
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("migration 062 conservatively reserves capacity for legacy pending and dead-letter operations", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    await client.query(
      "CREATE TEMP TABLE provider_provisioning_operations (" +
      "operation_id TEXT PRIMARY KEY, status TEXT NOT NULL, provider_server_id TEXT, " +
      "resource_may_exist BOOLEAN NOT NULL DEFAULT FALSE)",
    );
    await client.query(
      "INSERT INTO provider_provisioning_operations (operation_id, status, provider_server_id) VALUES " +
      "('legacy-pending', 'pending', NULL), " +
      "('legacy-dead-letter', 'dead_letter', NULL), " +
      "('known-resource', 'resource_created', 'provider-123'), " +
      "('cancelled', 'cancelled', NULL)",
    );

    const migration = await readFile(
      new URL("../migrations/062_provider_resource_may_exist_capacity_marker.sql", import.meta.url),
      "utf8",
    );
    await client.query(migration);

    const migrated = await client.query<{ operation_id: string; resource_may_exist: boolean }>(
      "SELECT operation_id, resource_may_exist FROM provider_provisioning_operations ORDER BY operation_id",
    );
    assert.deepEqual(migrated.rows, [
      { operation_id: "cancelled", resource_may_exist: false },
      { operation_id: "known-resource", resource_may_exist: true },
      { operation_id: "legacy-dead-letter", resource_may_exist: true },
      { operation_id: "legacy-pending", resource_may_exist: true },
    ]);

    await client.query(
      "INSERT INTO provider_provisioning_operations (operation_id, status) VALUES ('new-pending', 'pending')",
    );
    const fresh = await client.query<{ resource_may_exist: boolean }>(
      "SELECT resource_may_exist FROM provider_provisioning_operations WHERE operation_id = 'new-pending'",
    );
    assert.equal(fresh.rows[0]?.resource_may_exist, false,
      "the migration backfill must not mark newly created operations as possibly provisioned");
  } finally {
    client.release();
    await pool.end();
  }
});


test("provider operation deadline releases the lease when an adapter ignores AbortSignal", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const controller = new AbortController();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let markCreateStarted!: () => void;
  const createStarted = new Promise<void>(resolve => { markCreateStarted = resolve; });
  const provider: DedicatedServerProvisioningProvider = {
    findServerByProvisioningOperationId: async () => ({
      status: "authoritatively_absent" as const,
      absenceConfirmationId: "test-authoritative-absence",
    }),
    createServer: async () => {
      markCreateStarted();
      // Deliberately ignore AbortSignal to prove the worker enforces the deadline itself.
      return await new Promise<ProviderServerResource>(() => undefined);
    },
    inspectServer: async () => { throw new Error("inspect must not run after the create deadline"); },
  };
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    const batch = processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId,
      limit: 1, leaseSeconds: 80, operationTimeoutMs: 5_000, signal: controller.signal,
    });
    await createStarted;
    controller.abort();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      batch,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("provider adapter timeout was not enforced")), 2_000);
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });

    assert.equal(result.failed, 1);
    const row = await pool.query<{
      status: string; last_error_code: string; resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, last_error_code, resource_may_exist, locked_by FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "pending",
      last_error_code: "provider_timeout",
      resource_may_exist: true,
      locked_by: null,
    }, "timeout must release the lease but retain the conservative capacity marker");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("shutdown aborts every in-flight provider operation and releases all batch leases", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const controller = new AbortController();
  const operationIds: string[] = [];
  const expectedConcurrentCreates = 3;
  let startedCount = 0;
  let markAllCreatesStarted!: () => void;
  const allCreatesStarted = new Promise<void>(resolve => { markAllCreatesStarted = resolve; });
  const provider: DedicatedServerProvisioningProvider = {
    findServerByProvisioningOperationId: async () => ({
      status: "authoritatively_absent" as const,
      absenceConfirmationId: "test-authoritative-absence",
    }),
    createServer: async () => {
      startedCount += 1;
      if (startedCount === expectedConcurrentCreates) markAllCreatesStarted();
      // Simulate adapters that do not cooperate with AbortSignal.
      return await new Promise<ProviderServerResource>(() => undefined);
    },
    inspectServer: async () => { throw new Error("inspect must not run after shutdown abort"); },
  };
  try {
    await migrate(pool);
    for (let index = 0; index < expectedConcurrentCreates; index += 1) {
      const intent = await provisioning.createIntent({ idempotencyKey: randomUUID(), spec });
      if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
      operationIds.push(intent.intent.operationId);
    }

    const batch = processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(),
      limit: expectedConcurrentCreates, leaseSeconds: 80, operationTimeoutMs: 5_000,
      signal: controller.signal,
    });
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      allCreatesStarted,
      new Promise<never>((_, reject) => {
        startupTimer = setTimeout(() => reject(new Error("not all batch operations reached provider create")), 2_000);
      }),
    ]).finally(() => { if (startupTimer) clearTimeout(startupTimer); });

    controller.abort();

    let completionTimer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      batch,
      new Promise<never>((_, reject) => {
        completionTimer = setTimeout(() => reject(new Error("batch did not settle after shutdown abort")), 2_000);
      }),
    ]).finally(() => { if (completionTimer) clearTimeout(completionTimer); });

    assert.equal(result.claimed, expectedConcurrentCreates);
    assert.equal(result.failed, expectedConcurrentCreates);
    const rows = await pool.query<{
      operation_id: string; status: string; last_error_code: string;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT operation_id, status, last_error_code, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = ANY($1::uuid[]) ORDER BY operation_id",
      [operationIds],
    );
    assert.equal(rows.rowCount, expectedConcurrentCreates);
    for (const row of rows.rows) {
      assert.equal(operationIds.includes(row.operation_id), true);
      assert.equal(row.status, "pending");
      assert.equal(row.last_error_code, "provider_timeout");
      assert.equal(row.resource_may_exist, true);
      assert.equal(row.locked_by, null);
    }
  } finally {
    if (operationIds.length > 0) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = ANY($1::uuid[])", [operationIds]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("worker restart discovers a server created before the process crashed and does not create a duplicate", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let createCalls = 0;
  let lookupCalls = 0;
  const adapter: DedicatedServerProvisioningProvider = {
    findServerByProvisioningOperationId: async (id, signal) => {
      lookupCalls += 1;
      return provider.findServerByProvisioningOperationId(id, signal);
    },
    createServer: async input => {
      createCalls += 1;
      return provider.createServer(input);
    },
    inspectServer: async (id, signal) => provider.inspectServer(id, signal),
  };
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    // First process creates the external resource, then loses its response before persisting the provider ID.
    provider.failAfterCreateOnce = true;
    const crashedProcessResult = await processProviderProvisioningBatch({
      provisioning, registrations, provider: adapter, workerId: randomUUID(),
      operationId, limit: 1,
    });
    assert.equal(crashedProcessResult.failed, 1);
    assert.equal(provider.resourceCount, 1);
    assert.equal(createCalls, 1);

    const interrupted = await pool.query<{
      status: string; provider_server_id: string | null;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, provider_server_id, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(interrupted.rows[0], {
      status: "pending",
      provider_server_id: null,
      resource_may_exist: true,
      locked_by: null,
    }, "after the lost response the DB must retain the uncertain-create marker and release the lease");

    // A fresh worker process retries the durable operation after its retry delay is made due.
    await pool.query(
      "UPDATE provider_provisioning_operations SET available_at = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE operation_id = $1::uuid",
      [operationId],
    );
    const restartedProcessResult = await processProviderProvisioningBatch({
      provisioning, registrations, provider: adapter, workerId: randomUUID(),
      operationId, limit: 1,
    });

    assert.equal(restartedProcessResult.resourcesSaved, 1);
    assert.equal(restartedProcessResult.failed, 0);
    assert.equal(lookupCalls, 2, "the restarted worker must look up the external resource before attempting create");
    assert.equal(createCalls, 1, "recovery must not issue a second create request");
    assert.equal(provider.resourceCount, 1, "recovery must not create a duplicate provider resource");

    const recovered = await pool.query<{
      status: string; provider_server_id: string | null;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, provider_server_id, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.equal(recovered.rows[0]?.status, "resource_created");
    assert.equal(recovered.rows[0]?.provider_server_id, "fake-provider-1");
    assert.equal(recovered.rows[0]?.resource_may_exist, true);
    assert.equal(recovered.rows[0]?.locked_by, null);
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("worker dead-letters ambiguous provider lookup without issuing another create", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let createCalls = 0;
  const adapter: DedicatedServerProvisioningProvider = {
    findServerByProvisioningOperationId: (id, signal) =>
      provider.findServerByProvisioningOperationId(id, signal),
    createServer: async input => {
      createCalls += 1;
      return provider.createServer(input);
    },
    inspectServer: (id, signal) => provider.inspectServer(id, signal),
  };
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    // Simulate a lost create response followed by two externally visible resources
    // carrying the same operation identity. The lookup must fail closed.
    provider.failAfterCreateOnce = true;
    const first = await processProviderProvisioningBatch({
      provisioning, registrations, provider: adapter, workerId: randomUUID(),
      operationId, limit: 1,
    });
    assert.equal(first.failed, 1);
    assert.equal(createCalls, 1);
    assert.equal(provider.resourceCount, 1);

    provider.duplicateOperationResource(operationId);
    provider.duplicateLookupResults = true;
    assert.equal(provider.resourceCount, 2);
    await pool.query(
      "UPDATE provider_provisioning_operations SET available_at = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE operation_id = $1::uuid",
      [operationId],
    );

    const retry = await processProviderProvisioningBatch({
      provisioning, registrations, provider: adapter, workerId: randomUUID(),
      operationId, limit: 1,
    });
    assert.equal(retry.failed, 1);
    assert.equal(createCalls, 1, "ambiguous lookup must not fall through to another create");
    assert.equal(provider.resourceCount, 2, "worker must not increase the ambiguous resource count");

    const row = await pool.query<{
      status: string; last_error_code: string; provider_server_id: string | null;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, last_error_code, provider_server_id, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "dead_letter",
      last_error_code: "provider_ambiguous_resource",
      provider_server_id: null,
      resource_may_exist: true,
      locked_by: null,
    });
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("worker dead-letters a discovered resource whose immutable provisioning metadata does not match", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    // Model an externally discovered resource with the right operation tag but altered immutable metadata.
    const resource = await provider.createServer({
      idempotencyKey: operationId,
      operationId,
      spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: operationId },
      signal: new AbortController().signal,
    });
    provider.corruptMetadata(resource.providerServerId, "psz_managed_by", "another-service");
    await pool.query(
      "UPDATE provider_provisioning_operations SET resource_may_exist = TRUE WHERE operation_id = $1::uuid",
      [operationId],
    );

    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(result.failed, 1);
    assert.equal(provider.resourceCount, 1, "a mismatched discovered resource must never trigger another create");

    const row = await pool.query<{
      status: string; last_error_code: string; provider_server_id: string | null;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, last_error_code, provider_server_id, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "dead_letter",
      last_error_code: "provider_resource_mismatch",
      provider_server_id: null,
      resource_may_exist: true,
      locked_by: null,
    });
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("worker reserves capacity when lookup discovers a resource that fails inspection", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    const resource = await provider.createServer({
      idempotencyKey: operationId,
      operationId,
      spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: operationId },
      signal: new AbortController().signal,
    });
    provider.corruptMetadata(resource.providerServerId, "psz_managed_by", "unexpected-owner");

    const before = await pool.query<{ resource_may_exist: boolean }>(
      "SELECT resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.equal(before.rows[0]?.resource_may_exist, false,
      "a fresh intent begins without a provider capacity reservation");

    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(result.failed, 1);
    assert.equal(provider.resourceCount, 1);

    const row = await pool.query<{
      status: string; last_error_code: string; provider_server_id: string | null;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, last_error_code, provider_server_id, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "dead_letter",
      last_error_code: "provider_resource_mismatch",
      provider_server_id: null,
      resource_may_exist: true,
      locked_by: null,
    }, "a discovered but rejected resource must still reserve provider capacity");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("worker rejects provider identity changes between lookup and inspection", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let createCalls = 0;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    const original = await provider.createServer({
      idempotencyKey: operationId,
      operationId,
      spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: operationId },
      signal: new AbortController().signal,
    });
    provider.duplicateOperationResource(operationId);
    await pool.query(
      "UPDATE provider_provisioning_operations SET resource_may_exist = TRUE WHERE operation_id = $1::uuid",
      [operationId],
    );

    const substitutedProvider: DedicatedServerProvisioningProvider = {
      findServerByProvisioningOperationId: async () => ({
        status: "found" as const,
        resource: structuredClone(original),
      }),
      createServer: async input => {
        createCalls += 1;
        return provider.createServer(input);
      },
      inspectServer: (id, signal) => provider.inspectServer(
        id === original.providerServerId ? "fake-provider-2" : id, signal,
      ),
    };
    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider: substitutedProvider,
      workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(result.failed, 1);
    assert.equal(createCalls, 0, "identity substitution must not fall through to another create");
    assert.equal(provider.resourceCount, 2);

    const row = await pool.query<{
      status: string; last_error_code: string; provider_server_id: string | null;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, last_error_code, provider_server_id, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "dead_letter",
      last_error_code: "provider_resource_identity_mismatch",
      provider_server_id: null,
      resource_may_exist: true,
      locked_by: null,
    });
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("provisioning does not enqueue registration until the provider resource is running", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    const created = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(created.resourcesSaved, 1);

    const lookup = await provider.findServerByProvisioningOperationId(operationId, new AbortController().signal);
    assert.equal(lookup.status, "found");
    if (lookup.status !== "found") throw new Error("Expected the fake provider resource to exist.");
    provider.setResourceState(lookup.resource.providerServerId, "creating");
    await pool.query(
      "UPDATE provider_provisioning_operations SET available_at = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1::uuid",
      [operationId],
    );

    const notReady = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(notReady.failed, 1);
    const pending = await pool.query<{
      status: string; registration_request_id: string | null; last_error_code: string;
      resource_may_exist: boolean; locked_by: string | null;
    }>(
      "SELECT status, registration_request_id, last_error_code, resource_may_exist, locked_by " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(pending.rows[0], {
      status: "resource_created",
      registration_request_id: null,
      last_error_code: "provider_resource_not_ready",
      resource_may_exist: true,
      locked_by: null,
    });

    provider.setResourceState(lookup.resource.providerServerId, "running");
    await pool.query(
      "UPDATE provider_provisioning_operations SET available_at = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1::uuid",
      [operationId],
    );
    const ready = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(ready.registrationsQueued, 1);
    const queued = await pool.query<{ status: string; registration_request_id: string | null }>(
      "SELECT status, registration_request_id FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.equal(queued.rows[0]?.status, "registration_pending");
    assert.ok(queued.rows[0]?.registration_request_id);
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("worker refuses to create when provider lookup lacks a valid authoritative absence reference", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let createCalls = 0;
  const provider: DedicatedServerProvisioningProvider = {
    findServerByProvisioningOperationId: async () => ({
      status: "authoritatively_absent",
      absenceConfirmationId: "provider lookup returned 404 without authoritative consistency",
    }),
    createServer: async () => {
      createCalls += 1;
      throw new Error("create must not run for an invalid absence reference");
    },
    inspectServer: async () => { throw new Error("inspect must not run"); },
  };
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;
    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(result.failed, 1);
    assert.equal(createCalls, 0);
    const row = await pool.query<{ status: string; last_error_code: string; resource_may_exist: boolean }>(
      "SELECT status, last_error_code, resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "dead_letter",
      last_error_code: "provider_invalid_lookup_result",
      resource_may_exist: false,
    });
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("provisioning dead-letter operator listing and retry are audited, concurrent-safe, and preserve uncertain capacity", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  try {
    await migrate(pool);
    const created = await provisioning.createIntent({ idempotencyKey, spec });
    if (created.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = created.intent.operationId;
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'dead_letter', resource_may_exist = TRUE, " +
      "failure_attempts = 12, attempts = 12, last_error_code = 'provider_timeout', " +
      "created_at = clock_timestamp() - interval '2 days', updated_at = clock_timestamp() WHERE operation_id = $1::uuid",
      [operationId],
    );

    const summary = await provisioning.getDeadLetterSummary();
    assert.ok(summary.deadLetter >= 1);
    assert.ok(summary.resourceMayExist >= 1);
    assert.ok(typeof summary.oldestAgeSeconds === "number" && summary.oldestAgeSeconds >= 0);
    assert.ok(summary.oldestAgeSeconds < 60,
      "dead-letter age must be measured from the latest transition into dead_letter, not operation creation");
    const listed = await provisioning.listDeadLetters(100);
    const listedOperation = listed.find(item => item.operationId === operationId);
    assert.ok(listedOperation);
    assert.equal(listedOperation.resourceMayExist, true);
    assert.equal(listedOperation.lastErrorCode, "provider_timeout");
    assert.equal("immutableSpec" in listedOperation, false);

    const outcomes = await Promise.all([
      provisioning.retryDeadLetter(operationId, "operator-alpha"),
      provisioning.retryDeadLetter(operationId, "operator-beta"),
    ]);
    assert.equal(outcomes.filter(value => value === "requeued").length, 1);
    assert.equal(outcomes.filter(value => value === "not_dead_letter").length, 1);

    const row = await pool.query<{
      status: string; resource_may_exist: boolean; attempts: number;
      failure_attempts: number; last_error_code: string | null;
    }>(
      "SELECT status, resource_may_exist, attempts, failure_attempts, last_error_code " +
      "FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "pending",
      resource_may_exist: true,
      attempts: 0,
      failure_attempts: 0,
      last_error_code: null,
    });
    const audit = await pool.query<{ actor_principal_id: string; outcome: string }>(
      "SELECT actor_principal_id, outcome FROM provider_provisioning_operator_audit " +
      "WHERE operation_id = $1::uuid ORDER BY actor_principal_id",
      [operationId],
    );
    assert.deepEqual(audit.rows.map(row => row.outcome).sort(), ["not_dead_letter", "requeued"]);
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operator_audit WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});
