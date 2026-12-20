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
    const idempotentReplay = await provider.createServer({
      idempotencyKey: operationId,
      operationId,
      spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: operationId },
      signal: new AbortController().signal,
    });
    assert.equal(provider.resourceCount, 1, "replaying create with the same operation UUID must not duplicate the VM");
    assert.equal((await provider.findServerByProvisioningOperationId(operationId, new AbortController().signal))?.providerServerId,
      idempotentReplay.providerServerId);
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
      heartbeatToken: registration.heartbeatToken,
      admissionCredential: registration.admissionCredential,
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
  } finally {
    if (operationId) {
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
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("resource_created phase rejects an inspected provider resource with a different identity", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let providerServerId: string | undefined;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    assert.equal(intent.status, "created");
    operationId = intent.intent.operationId;
    const created = await provider.createServer({
      idempotencyKey: operationId,
      operationId,
      spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: operationId },
      signal: new AbortController().signal,
    });
    providerServerId = created.providerServerId;
    const saved = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(saved.resourcesSaved, 1);

    const mismatchedProvider = {
      async findServerByProvisioningOperationId() { return null; },
      async createServer() { throw new Error("create_must_not_run"); },
      async inspectServer() {
        return {
          providerServerId: "different-provider-resource",
          metadata: {
            psz_managed_by: "plague-strike",
            psz_operation_id: operationId!,
          },
          spec,
          state: "running" as const,
        };
      },
    };
    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider: mismatchedProvider,
      workerId: randomUUID(), operationId, limit: 1,
    });
    assert.equal(result.failed, 1);
    const row = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.deepEqual(row.rows[0], {
      status: "dead_letter",
      last_error_code: "provider_resource_identity_mismatch",
    });
    const outbox = await pool.query(
      "SELECT 1 FROM server_registration_outbox WHERE provider_server_id = $1",
      ["different-provider-resource"],
    );
    assert.equal(outbox.rowCount, 0, "mismatched provider identity must not be registered");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    if (providerServerId) {
      // The fake provider is process-local; no external resource cleanup is needed.
    }
    await pool.end();
  }
});
