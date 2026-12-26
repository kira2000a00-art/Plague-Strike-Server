import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool, type QueryResult } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { FakeDedicatedServerProvisioningProvider } from "./dedicated-server-provisioning-provider.js";
import { processProviderProvisioningBatch } from "./provider-provisioning-worker.js";
import { PostgresCapacityPlanner } from "./postgres-capacity-planner.js";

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
    assert.deepEqual(await provider.findServerByProvisioningOperationId(operationId, new AbortController().signal), {
      status: "found", resource: idempotentReplay,
    });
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
    registrationRequestId = preCrashRegistration.registrationRequestId;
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
    assert.equal(await provisioning.ownsLease({
      operationId: currentOperationId, leaseToken: firstLease.leaseToken,
    }), true, "the current worker must be able to verify its active lease");
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [currentOperationId],
    );
    assert.equal(await provisioning.ownsLease({
      operationId: currentOperationId, leaseToken: firstLease.leaseToken,
    }), false, "an expired lease must be rejected before provider I/O");
    const secondLease = (await provisioning.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, operationId: currentOperationId }))[0];
    assert.ok(secondLease);
    assert.notEqual(firstLease.leaseToken, secondLease.leaseToken);
    const reclaimedCounts = await pool.query<{ attempts: number; failure_attempts: number }>(
      "SELECT attempts, failure_attempts FROM provider_provisioning_operations WHERE operation_id = $1",
      [currentOperationId],
    );
    assert.equal(reclaimedCounts.rows[0]?.attempts, 2, "lifetime claims must include the expired lease reclaim");
    assert.equal(reclaimedCounts.rows[0]?.failure_attempts, 1, "expired lease reclaim must consume one automatic retry");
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
      provisioning, registrations, provider, workerId: randomUUID(), operationId: currentOperationId, limit: 1, maxAttempts: 3,
    });
    assert.equal(result.failed, 1);
    const row = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM provider_provisioning_operations WHERE operation_id = $1",
      [currentOperationId],
    );
    assert.equal(row.rows[0]?.status, "dead_letter");
    assert.equal(row.rows[0]?.last_error_code, "provider_lookup_indeterminate");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("graceful worker shutdown stops waiting for an uncooperative provider and reconciles its late create", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const controller = new AbortController();
  let operationId: string | undefined;
  let enteredCreate!: () => void;
  let releaseCreate!: () => void;
  let lateCreate: ReturnType<typeof provider.createServer> | undefined;
  const createEntered = new Promise<void>(resolve => { enteredCreate = resolve; });
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
  const originalCreate = provider.createServer.bind(provider);
  provider.createServer = input => {
    enteredCreate();
    // Deliberately ignore AbortSignal to model an adapter stuck in an SDK/network call.
    lateCreate = (async () => {
      await createGate;
      return originalCreate({ ...input, signal: new AbortController().signal });
    })();
    return lateCreate;
  };
  try {
    await migrate(pool);
    const created = await provisioning.createIntent({ idempotencyKey: randomUUID(), spec });
    assert.equal(created.status, "created");
    if (created.status !== "created") throw new Error("Provisioning intent was not created.");
    operationId = created.intent.operationId;

    const batch = processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(),
      operationId, limit: 1, leaseSeconds: 70, operationTimeoutMs: 60_000,
      maxAttempts: 1, signal: controller.signal,
    });
    await createEntered;
    controller.abort();
    const result = await batch;
    assert.equal(result.deferred, 1, "shutdown must stop waiting and release the lease");
    assert.equal(result.failed, 0, "graceful shutdown is not a provider failure");
    assert.equal(provider.resourceCount, 0, "the blocked provider call has not completed yet");

    const deferredRow = await pool.query<{
      status: string; failure_attempts: number; resource_may_exist: boolean;
      worker_id: string | null; locked_by: string | null; locked_until: Date | null;
    }>(
      "SELECT status, failure_attempts, resource_may_exist, worker_id, locked_by, locked_until " +
      "FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(deferredRow.rows[0]?.status, "pending");
    assert.equal(deferredRow.rows[0]?.failure_attempts, 0, "shutdown must not consume maxAttempts");
    assert.equal(deferredRow.rows[0]?.resource_may_exist, true,
      "the provider-create uncertainty marker must survive graceful shutdown");
    assert.equal(deferredRow.rows[0]?.worker_id, null);
    assert.equal(deferredRow.rows[0]?.locked_by, null);
    assert.equal(deferredRow.rows[0]?.locked_until, null);

    // The provider may finish after the worker has relinquished its lease.
    releaseCreate();
    await lateCreate;
    assert.equal(provider.resourceCount, 1, "the late external side effect may still have happened");
    const afterLateCreate = await pool.query<{ provider_server_id: string | null; resource_may_exist: boolean }>(
      "SELECT provider_server_id, resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(afterLateCreate.rows[0]?.provider_server_id, null,
      "the stopped worker must not persist the late provider result");
    assert.equal(afterLateCreate.rows[0]?.resource_may_exist, true);

    await pool.query(
      "UPDATE provider_provisioning_operations SET available_at = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );
    const recovered = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(),
      operationId, limit: 1, maxAttempts: 1,
    });
    assert.equal(recovered.resourcesSaved, 1,
      "the next worker must discover and persist the late resource by the same operation ID");
    assert.equal(provider.resourceCount, 1, "reconciliation must not create a duplicate resource");
  } finally {
    releaseCreate?.();
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("duplicate provider resources for one operation are treated as indeterminate", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  let operationId: string | undefined;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey: randomUUID(), spec });
    if (intent.status !== "created") throw new Error("Provisioning intent was not created.");
    operationId = intent.intent.operationId;
    await provider.createServer({
      idempotencyKey: operationId,
      operationId,
      spec,
      metadata: { psz_managed_by: "plague-strike", psz_operation_id: operationId },
      signal: new AbortController().signal,
    });
    provider.duplicateOperationResource(operationId);
    assert.equal(provider.resourceCount, 2);
    // Even a duplicate with tampered ownership metadata remains an operation-ID collision.
    provider.corruptMetadata("fake-provider-2", "psz_managed_by", "foreign-provider");
    assert.deepEqual(
      await provider.findServerByProvisioningOperationId(operationId, new AbortController().signal),
      { status: "indeterminate" },
      "lookup must not silently select one of multiple matching provider resources",
    );

    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(),
      operationId, limit: 1, maxAttempts: 1,
    });
    assert.equal(result.failed, 1);
    const row = await pool.query<{
      status: string; last_error_code: string; provider_server_id: string | null;
      resource_may_exist: boolean;
    }>(
      "SELECT status, last_error_code, provider_server_id, resource_may_exist " +
      "FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(row.rows[0]?.status, "dead_letter");
    assert.equal(row.rows[0]?.last_error_code, "provider_lookup_indeterminate");
    assert.equal(row.rows[0]?.provider_server_id, null,
      "ambiguous duplicate resources must not be attached to the provisioning operation");
    assert.equal(row.rows[0]?.resource_may_exist, true);
    assert.equal(provider.resourceCount, 2, "the worker must not issue another create");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("invalid runtime provider lookup outcomes fail closed without creating a resource", {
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
    provider.findServerByProvisioningOperationId = async () => ({ status: "unexpected_runtime_value" } as never);

    const result = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(),
      operationId, limit: 1, maxAttempts: 1,
    });
    assert.equal(result.failed, 1);
    assert.equal(provider.resourceCount, 0, "an unknown lookup outcome must never authorize provider create");
    const row = await pool.query<{ status: string; last_error_code: string; resource_may_exist: boolean }>(
      "SELECT status, last_error_code, resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(row.rows[0]?.status, "dead_letter");
    assert.equal(row.rows[0]?.last_error_code, "provider_lookup_invalid");
    assert.equal(row.rows[0]?.resource_may_exist, true,
      "uncertainty remains conservatively recorded even when the adapter contract is invalid");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("registration dead-letter retry is fenced by the owning provisioning lease", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  let registrationRequestId: string | undefined;
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;
    const lease = (await provisioning.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, operationId }))[0];
    assert.ok(lease);
    const queued = await registrations.enqueue({
      providerServerId: "lease-fence-provider-" + operationId,
      region: spec.region, buildId: spec.buildId, gamePort: spec.gamePort, maxPlayers: spec.maxPlayers,
    });
    if (queued.status !== "queued") throw new Error("Unexpected registration idempotency conflict.");
    const currentRegistrationRequestId = queued.registrationRequestId;
    registrationRequestId = currentRegistrationRequestId;
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'registration_pending', provider_server_id = $2, " +
      "provider_metadata = $4::jsonb, registration_request_id = $3::uuid WHERE operation_id = $1",
      [operationId, "lease-fence-provider-" + operationId, registrationRequestId,
        JSON.stringify({ psz_operation_id: operationId, psz_managed_by: "plague-strike" })],
    );
    await pool.query(
      "UPDATE server_registration_outbox SET status = 'dead_letter' WHERE registration_request_id = $1",
      [currentRegistrationRequestId],
    );
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );
    await registrations.retryDeadLetter(currentRegistrationRequestId, {
      operationId, leaseToken: lease.leaseToken,
    });
    let row = await pool.query<{ status: string }>(
      "SELECT status FROM server_registration_outbox WHERE registration_request_id = $1",
      [currentRegistrationRequestId],
    );
    assert.equal(row.rows[0]?.status, "dead_letter", "a stale provisioning lease must not requeue registration");
    const renewed = (await provisioning.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, operationId }))[0];
    assert.ok(renewed);
    assert.equal(await registrations.retryDeadLetter(currentRegistrationRequestId, {
      operationId, leaseToken: renewed.leaseToken,
    }), "requeued");
    row = await pool.query<{ status: string }>(
      "SELECT status FROM server_registration_outbox WHERE registration_request_id = $1",
      [currentRegistrationRequestId],
    );
    assert.equal(row.rows[0]?.status, "pending", "the current provisioning lease may requeue registration");
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    if (registrationRequestId) {
      await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [registrationRequestId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("lease expiry during provider create preserves uncertainty and next worker reconciles by the same operation UUID", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const registrations = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));
  const provider = new FakeDedicatedServerProvisioningProvider();
  const idempotencyKey = randomUUID();
  let operationId: string | undefined;
  const capacityTicketIds: string[] = [];
  let enteredCreate!: () => void;
  let releaseCreate!: () => void;
  const createEntered = new Promise<void>(resolve => { enteredCreate = resolve; });
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
  const originalCreate = provider.createServer.bind(provider);
  provider.createServer = async input => {
    enteredCreate();
    await createGate;
    return originalCreate(input);
  };
  try {
    await migrate(pool);
    const intent = await provisioning.createIntent({ idempotencyKey, spec });
    if (intent.status === "conflict") throw new Error("Unexpected provisioning idempotency conflict.");
    operationId = intent.intent.operationId;

    const oldWorker = processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(),
      operationId, limit: 1, leaseSeconds: 70, operationTimeoutMs: 60_000,
    });
    await createEntered;
    const beforeExpiry = await pool.query<{ resource_may_exist: boolean; locked_by: string }>(
      "SELECT resource_may_exist, locked_by FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(beforeExpiry.rows[0]?.resource_may_exist, true,
      "uncertainty must be durable before the external create call");
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );
    releaseCreate();
    const oldResult = await oldWorker;
    assert.equal(oldResult.leaseLost, 1, "the old worker must not persist a result after lease expiry");
    assert.equal(provider.resourceCount, 1, "the provider created exactly one resource");
    const afterOldWorker = await pool.query<{ status: string; provider_server_id: string | null; resource_may_exist: boolean }>(
      "SELECT status, provider_server_id, resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(afterOldWorker.rows[0]?.provider_server_id, null);
    assert.equal(afterOldWorker.rows[0]?.resource_may_exist, true);

    // A dead-lettered ambiguous resource must still consume the fleet slot.
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'dead_letter' WHERE operation_id = $1",
      [operationId],
    );
    for (let index = 0; index < 20; index += 1) {
      const ticketId = randomUUID();
      capacityTicketIds.push(ticketId);
      await pool.query(
        "INSERT INTO matchmaking_tickets (ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
        "VALUES ($1::uuid, $2, $3, $4, 'mutation-wars', $5, clock_timestamp() + INTERVAL '1 hour')",
        [ticketId, "lease-expiry-capacity-" + ticketId, randomUUID(), spec.region, spec.buildId],
      );
    }
    const planner = new PostgresCapacityPlanner(pool, {
      region: spec.region, buildId: spec.buildId, spec,
      maxServersGlobal: 1, maxServersPerRegion: 1, heartbeatMaxAgeSeconds: 30,
    });
    const capacity = await planner.planOne();
    assert.equal(capacity.status, "fleet_limit_reached",
      "resource_may_exist must keep an ambiguous dead-letter VPS counted against capacity");
    await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [capacityTicketIds]);
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'pending', available_at = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );

    const recovered = await processProviderProvisioningBatch({
      provisioning, registrations, provider, workerId: randomUUID(),
      operationId, limit: 1, leaseSeconds: 70, operationTimeoutMs: 60_000,
    });
    assert.equal(recovered.resourcesSaved, 1);
    assert.equal(provider.resourceCount, 1, "the new worker must discover the existing resource, not create another");
    const finalRow = await pool.query<{ status: string; provider_server_id: string | null; resource_may_exist: boolean }>(
      "SELECT status, provider_server_id, resource_may_exist FROM provider_provisioning_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(finalRow.rows[0]?.status, "resource_created");
    assert.ok(finalRow.rows[0]?.provider_server_id);
    assert.equal(finalRow.rows[0]?.resource_may_exist, true);
  } finally {
    releaseCreate?.();
    if (capacityTicketIds.length > 0) {
      await pool.query("DELETE FROM matchmaking_tickets WHERE ticket_id = ANY($1::uuid[])", [capacityTicketIds]).catch(() => undefined);
    }
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("manual provisioning dead-letter retries are audited, bounded, and preserve operation identity", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const provisioning = new PostgresProviderProvisioningStore(pool);
  const idempotencyKey = randomUUID();
  const actor = "server-orchestrator";
  let operationId: string | undefined;
  try {
    await migrate(pool);
    const created = await provisioning.createIntent({ idempotencyKey, spec });
    assert.equal(created.status, "created");
    operationId = created.intent.operationId;
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'dead_letter', attempts = 42, " +
      "failure_attempts = 12 WHERE operation_id = $1",
      [operationId],
    );

    const hasResourceOutcomeFlag = await pool.query<{ exists: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM information_schema.columns " +
      "WHERE table_schema = current_schema() AND table_name = 'provider_provisioning_operations' " +
      "AND column_name = 'resource_may_exist') AS exists",
    );
    if (hasResourceOutcomeFlag.rows[0]?.exists) {
      await pool.query(
        "UPDATE provider_provisioning_operations SET resource_may_exist = true WHERE operation_id = $1",
        [operationId],
      );
    }

    for (let retry = 1; retry <= 3; retry += 1) {
      assert.equal(await provisioning.retryDeadLetter(operationId, actor), "requeued");
      const operationStateResult: QueryResult<{ status: string; attempts: number; failure_attempts: number; manual_retry_count: number; idempotency_key: string; resource_may_exist: boolean | null }> = await pool.query<{ status: string; attempts: number; failure_attempts: number; manual_retry_count: number; idempotency_key: string; resource_may_exist: boolean | null }>(
        "SELECT status, attempts, failure_attempts, manual_retry_count, idempotency_key, " +
        (hasResourceOutcomeFlag.rows[0]?.exists ? "resource_may_exist " : "NULL::boolean AS resource_may_exist ") +
        "FROM provider_provisioning_operations WHERE operation_id = $1",
        [operationId],
      );
      assert.equal(operationStateResult.rows[0]?.status, "pending");
      assert.equal(operationStateResult.rows[0]?.attempts, 42, "total worker claims must remain monotonic");
      assert.equal(operationStateResult.rows[0]?.failure_attempts, 0, "a manual recovery starts a fresh automatic retry window");
      assert.equal(operationStateResult.rows[0]?.manual_retry_count, retry);
      assert.equal(operationStateResult.rows[0]?.idempotency_key, idempotencyKey);
      if (hasResourceOutcomeFlag.rows[0]?.exists) {
        assert.equal(operationStateResult.rows[0]?.resource_may_exist, true, "uncertain provider resource marker must never be cleared by retry");
      }
      await pool.query(
        "UPDATE provider_provisioning_operations SET status = 'dead_letter', failure_attempts = 12 WHERE operation_id = $1",
        [operationId],
      );
    }

    assert.equal(await provisioning.retryDeadLetter(operationId, actor), "retry_limit_reached");
    const audit = await pool.query<{
      actor_principal_id: string; outcome: string; manual_retry_count_after: number;
    }>(
      "SELECT actor_principal_id, outcome, manual_retry_count_after FROM provider_provisioning_admin_audit " +
      "WHERE operation_id = $1 ORDER BY audit_id",
      [operationId],
    );
    assert.deepEqual(audit.rows, [
      { actor_principal_id: actor, outcome: "requeued", manual_retry_count_after: 1 },
      { actor_principal_id: actor, outcome: "requeued", manual_retry_count_after: 2 },
      { actor_principal_id: actor, outcome: "requeued", manual_retry_count_after: 3 },
      { actor_principal_id: actor, outcome: "retry_limit_reached", manual_retry_count_after: 3 },
    ]);
  } finally {
    if (operationId) {
      await pool.query("DELETE FROM provider_provisioning_admin_audit WHERE operation_id = $1", [operationId]).catch(() => undefined);
      await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1", [operationId]).catch(() => undefined);
    }
    await pool.end();
  }
});
