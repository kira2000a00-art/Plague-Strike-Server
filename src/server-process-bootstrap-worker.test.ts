import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import type { DedicatedServerProcessBootstrapProvider } from "./dedicated-server-process-bootstrap-provider.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { PostgresServerProcessBootstrapStore } from "./postgres-server-process-bootstrap-store.js";
import { FakeDedicatedServerProcessBootstrapProvider } from "./dedicated-server-process-bootstrap-provider.js";
import { processServerProcessBootstrapBatch } from "./server-process-bootstrap-worker.js";

const databaseUrl = process.env.DATABASE_URL;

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

test("graceful bootstrap shutdown defers the operation without consuming retry attempts", async () => {
  const operationId = randomUUID();
  const controller = new AbortController();
  let enteredProvider!: () => void;
  const providerEntered = new Promise<void>(resolve => { enteredProvider = resolve; });
  let deferCalls = 0;
  let failCalls = 0;
  const operation = {
    operationId,
    provisioningOperationId: randomUUID(),
    registrationRequestId: randomUUID(),
    serverInstanceId: randomUUID(),
    providerServerId: "provider-server-test",
    processGeneration: 1,
    phase: "pending" as const,
    secretDeliveryReceipt: null,
    startReceipt: null,
    attempt: 1,
    leaseToken: randomUUID(),
  };
  const bootstrap = {
    claim: async () => [operation],
    defer: async () => { deferCalls += 1; return true; },
    fail: async () => { failCalls += 1; return "dead_letter" as const; },
  } as unknown as PostgresServerProcessBootstrapStore;
  const registrations = {
    getBootstrapMaterial: async () => ({
      providerServerId: operation.providerServerId,
      heartbeatToken: "pszsrv_" + "A".repeat(43),
      admissionCredential: "pszproc_" + "B".repeat(43),
    }),
  } as unknown as PostgresServerRegistrationStore;
  let releaseProvider!: () => void;
  let lateProviderCall: Promise<{ receiptId: string; processGeneration: number }> | undefined;
  const provider = {
    deliverProcessCredentials: () => {
      enteredProvider();
      // Simulate an SDK call that ignores AbortSignal and completes after shutdown.
      lateProviderCall = new Promise(resolve => {
        releaseProvider = () => resolve({ receiptId: "late-secret-receipt", processGeneration: 1 });
      });
      return lateProviderCall;
    },
  } as unknown as DedicatedServerProcessBootstrapProvider;

  const batch = processServerProcessBootstrapBatch({
    bootstrap,
    registrations,
    provider,
    workerId: randomUUID(),
    operationId,
    limit: 1,
    leaseSeconds: 15,
    operationTimeoutMs: 1_000,
    maxAttempts: 1,
    signal: controller.signal,
  });
  await providerEntered;
  controller.abort();
  const result = await batch;

  assert.equal(result.deferred, 1);
  assert.equal(result.failed, 0);
  assert.equal(deferCalls, 1);
  assert.equal(failCalls, 0, "shutdown must not consume the retry budget");
  releaseProvider();
  await lateProviderCall;
});

async function makeAvailable(pool: Pool, operationId: string): Promise<void> {
  await pool.query(
    "UPDATE server_process_bootstrap_operations SET available_at = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1::uuid",
    [operationId],
  );
}

test("process bootstrap replays lost secret/start responses and requires a fresh authenticated ready heartbeat", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const encryptionKey = new Uint8Array(randomBytes(32));
  const registrations = new PostgresServerRegistrationStore(pool, encryptionKey);
  const registry = new PostgresDedicatedServerRegistry(pool);
  const bootstrap = new PostgresServerProcessBootstrapStore(pool);
  const provider = new FakeDedicatedServerProcessBootstrapProvider();
  const providerServerId = "bootstrap-test-" + randomUUID();
  const provisioningOperationId = randomUUID();
  const idempotencyKey = randomUUID();
  let serverInstanceId: string | undefined;
  let bootstrapOperationId: string | undefined;
  try {
    await migrate(pool);
    const enqueued = await registrations.enqueue({
      providerServerId,
      region: "europe",
      buildId: "psz-test-build",
      gamePort: 27015,
      maxPlayers: 16,
    });
    assert.equal(enqueued.status, "queued");
    const requestId = enqueued.registrationRequestId;
    assert.ok(requestId);

    const registrationLease = (await registrations.claim({
      workerId: randomUUID(), limit: 1, leaseSeconds: 30, registrationRequestId: requestId,
    }))[0];
    assert.ok(registrationLease);
    const provisioned = await registry.provision({
      registrationRequestId: registrationLease.registrationRequestId,
      providerServerId: registrationLease.providerServerId,
      region: registrationLease.region,
      buildId: registrationLease.buildId,
      gamePort: registrationLease.gamePort,
      maxPlayers: registrationLease.maxPlayers,
      heartbeatToken: registrationLease.heartbeatToken,
      admissionCredential: registrationLease.admissionCredential,
    });
    if (typeof provisioned === "string") throw new Error("Unexpected registration conflict.");
    serverInstanceId = provisioned.serverInstanceId;
    assert.equal(await registrations.complete(
      registrationLease.registrationRequestId, registrationLease.leaseToken, serverInstanceId,
    ), true);

    // A delayed bootstrap worker may miss the provisioning startup window;
    // the stale sweep marks the instance offline, but initial bootstrap must recover it.
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );

    const spec = {
      region: "europe",
      buildId: "psz-test-build",
      gamePort: 27015,
      maxPlayers: 16,
      machineType: "test-small",
      imageId: "psz-test-image",
    };
    await pool.query(
      "INSERT INTO provider_provisioning_operations " +
      "(operation_id, idempotency_key, immutable_spec, region, build_id, game_port, max_players, " +
      "provider_server_id, provider_metadata, registration_request_id, server_instance_id, status, completed_at) " +
      "VALUES ($1::uuid, $2::uuid, $3::jsonb, $4, $5, $6, $7, $8, $9::jsonb, $10::uuid, $11::uuid, 'completed', clock_timestamp())",
      [provisioningOperationId, idempotencyKey, JSON.stringify(spec), spec.region, spec.buildId,
        spec.gamePort, spec.maxPlayers, providerServerId,
        JSON.stringify({ psz_managed_by: "plague-strike", psz_operation_id: provisioningOperationId }),
        requestId, serverInstanceId],
    );

    assert.equal(await bootstrap.enqueueCompletedProvisioning(), 1);
    assert.equal(await bootstrap.enqueueCompletedProvisioning(), 0, "enqueue must be idempotent");
    const row = await pool.query<{ operation_id: string }>(
      "SELECT operation_id FROM server_process_bootstrap_operations WHERE provisioning_operation_id = $1::uuid",
      [provisioningOperationId],
    );
    bootstrapOperationId = row.rows[0]?.operation_id;
    assert.ok(bootstrapOperationId);

    assert.equal(await registry.rotateAdmissionCredential(serverInstanceId, {
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "Q".repeat(43),
    }), "busy", "initial process credentials cannot rotate before bootstrap is ready");

    const wrongGeneration = await registrations.getBootstrapMaterial({
      registrationRequestId: requestId,
      serverInstanceId,
      processGeneration: 2,
    });
    assert.equal(wrongGeneration, null, "credentials must not be released for a different process generation");

    provider.loseDeliveryResponseOnce = true;
    const lostDelivery = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(lostDelivery.failed, 1);
    await makeAvailable(pool, bootstrapOperationId);

    const delivered = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(delivered.secretsDelivered, 1);
    const expectedCredentials = {
      heartbeatToken: registrationLease.heartbeatToken,
      admissionCredential: registrationLease.admissionCredential,
    };
    assert.deepEqual(provider.getDeliveredCredentials(serverInstanceId, 1), expectedCredentials);

    // The process first reports starting. An authenticated "ready" heartbeat
    // still cannot expose it to matchmaking before the provider start receipt.
    assert.equal((await registry.heartbeat(
      expectedCredentials.heartbeatToken,
      expectedCredentials.admissionCredential,
      { processGeneration: 1, sequence: 1, status: "starting", currentPlayers: 0 },
    )).status, "accepted");
    const earlyReady = await registry.heartbeat(
      expectedCredentials.heartbeatToken,
      expectedCredentials.admissionCredential,
      { processGeneration: 1, sequence: 2, status: "ready", currentPlayers: 0 },
    );
    assert.equal(earlyReady.status, "accepted");
    assert.equal(earlyReady.serverStatus, "starting");
    const earlyStatus = await pool.query<{ status: string }>(
      "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.equal(earlyStatus.rows[0]?.status, "starting");

    provider.loseStartResponseOnce = true;
    const lostStart = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(lostStart.failed, 1);
    await makeAvailable(pool, bootstrapOperationId);

    const started = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(started.startsRequested, 1);

    provider.setProcessState(serverInstanceId, 1, "ready");
    const providerReadyWithoutHeartbeat = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(providerReadyWithoutHeartbeat.deferred, 1, "provider readiness alone must not complete bootstrap");

    assert.equal((await registry.heartbeat(
      expectedCredentials.heartbeatToken,
      expectedCredentials.admissionCredential,
      { processGeneration: 1, sequence: 3, status: "starting", currentPlayers: 0 },
    )).status, "accepted");
    assert.equal((await registry.heartbeat(
      expectedCredentials.heartbeatToken,
      expectedCredentials.admissionCredential,
      { processGeneration: 1, sequence: 4, status: "ready", currentPlayers: 0 },
    )).status, "accepted");
    await makeAvailable(pool, bootstrapOperationId);

    const ready = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(ready.ready, 1);
    const finalRow = await pool.query<{ status: string; process_generation: string; secret_delivery_receipt: string; start_receipt: string }>(
      "SELECT status, process_generation, secret_delivery_receipt, start_receipt " +
      "FROM server_process_bootstrap_operations WHERE operation_id = $1::uuid",
      [bootstrapOperationId],
    );
    assert.equal(finalRow.rows[0]?.status, "ready");
    assert.equal(Number(finalRow.rows[0]?.process_generation), 1);
    assert.ok(finalRow.rows[0]?.secret_delivery_receipt);
    assert.ok(finalRow.rows[0]?.start_receipt);

    await pool.query(
      "UPDATE server_instances SET status = 'offline', current_players = 0 WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    const rotated = await registry.rotateAdmissionCredential(serverInstanceId, {
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "Z".repeat(43),
    });
    assert.equal(typeof rotated, "object", "rotation is permitted after initial bootstrap completes");
    if (typeof rotated === "string") throw new Error("Expected a post-bootstrap credential rotation.");
    assert.equal(rotated.processGeneration, 2);
    assert.equal(await registrations.getBootstrapMaterial({
      registrationRequestId: requestId,
      serverInstanceId,
      processGeneration: 2,
    }), null, "the generation-1 encrypted bootstrap payload must never be delivered as generation 2");
    assert.equal(await registry.authenticateAdmissionCredential(serverInstanceId, expectedCredentials.admissionCredential), null);

    const bootstrapJson = await pool.query<{ row_json: string }>(
      "SELECT to_jsonb(operation)::text AS row_json FROM server_process_bootstrap_operations AS operation WHERE operation_id = $1::uuid",
      [bootstrapOperationId],
    );
    assert.equal(bootstrapJson.rows[0]?.row_json.includes(expectedCredentials.heartbeatToken), false);
    assert.equal(bootstrapJson.rows[0]?.row_json.includes(expectedCredentials.admissionCredential), false);
    const ciphertext = await pool.query<{ heartbeat: string; admission: string }>(
      "SELECT heartbeat_token_ciphertext AS heartbeat, admission_credential_ciphertext AS admission " +
      "FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
      [requestId],
    );
    assert.notEqual(ciphertext.rows[0]?.heartbeat, expectedCredentials.heartbeatToken);
    assert.notEqual(ciphertext.rows[0]?.admission, expectedCredentials.admissionCredential);
  } finally {
    await pool.query("DELETE FROM server_process_bootstrap_operations WHERE provisioning_operation_id = $1::uuid", [provisioningOperationId]).catch(() => undefined);
    await pool.query("DELETE FROM provider_provisioning_operations WHERE operation_id = $1::uuid", [provisioningOperationId]).catch(() => undefined);
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [providerServerId]).catch(() => undefined);
    if (serverInstanceId) {
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1::uuid", [serverInstanceId]).catch(() => undefined);
    }
    await pool.end();
  }
});
