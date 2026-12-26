import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";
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
  const provisioning = new PostgresProviderProvisioningStore(pool);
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
    const requestId = enqueued.command.registrationRequestId;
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
      heartbeatTokenHash: registrationLease.heartbeatTokenHash,
      admissionCredentialHash: registrationLease.admissionCredentialHash,
    });
    if (typeof provisioned === "string") throw new Error("Unexpected registration conflict.");
    serverInstanceId = provisioned.serverInstanceId;
    assert.equal(await registrations.complete(
      registrationLease.registrationRequestId, registrationLease.leaseToken, serverInstanceId,
    ), true);

    // A delayed bootstrap worker may miss the provisioning startup window;
    // the real stale sweep marks the instance offline, but initial bootstrap must recover it.
    await pool.query(
      "UPDATE server_instances SET status = 'provisioning', created_at = clock_timestamp() - interval '31 seconds' " +
      "WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.ok(await registry.markStale({
      staleAfterSeconds: 30, provisioningTimeoutSeconds: 30, limit: 10,
    }) >= 1, "the stale sweep must process expired provisioning servers");
    const staleServer = await pool.query<{ status: string }>(
      "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.equal(staleServer.rows[0]?.status, "offline",
      "the stale sweep must move this expired provisioning server offline");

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
    const completionWorkerId = randomUUID();
    const completionLeaseId = randomUUID();
    const registrationCompletionLeaseId = randomUUID();
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'registration_pending', server_instance_id = NULL, completed_at = NULL, " +
      "worker_id = $2::uuid, locked_by = $3::uuid, locked_until = clock_timestamp() + interval '60 seconds' " +
      "WHERE operation_id = $1::uuid",
      [provisioningOperationId, completionWorkerId, completionLeaseId],
    );
    await pool.query(
      "UPDATE server_registration_outbox SET status = 'processing', server_instance_id = NULL, completed_at = NULL, " +
      "worker_id = $2::uuid, locked_by = $3::uuid, locked_until = clock_timestamp() + interval '60 seconds' " +
      "WHERE registration_request_id = $1::uuid",
      [requestId, completionWorkerId, registrationCompletionLeaseId],
    );
    await pool.query(
      "UPDATE server_instances SET status = 'draining' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use",
      "termination must wait while provider registration is still pending");
    assert.equal(await registrations.complete(requestId, registrationCompletionLeaseId, serverInstanceId), false,
      "registration completion must reject a draining server");
    assert.equal(await provisioning.complete({
      operationId: provisioningOperationId, leaseToken: completionLeaseId, serverInstanceId,
    }), false, "provisioning completion must reject a draining server");
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'completed', server_instance_id = $2::uuid, completed_at = clock_timestamp(), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL WHERE operation_id = $1::uuid",
      [provisioningOperationId, serverInstanceId],
    );
    await pool.query(
      "UPDATE server_registration_outbox SET status = 'completed', server_instance_id = $2::uuid, completed_at = clock_timestamp(), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL WHERE registration_request_id = $1::uuid",
      [requestId, serverInstanceId],
    );
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use",
      "termination must also wait in the gap before the bootstrap outbox row is enqueued");
    await pool.query(
      "UPDATE server_instances SET status = 'starting' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.equal(await registry.markDraining(serverInstanceId), "bootstrap_pending",
      "drain must be fenced while provider registration is still pending, before bootstrap enqueue");
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );

    assert.equal(await bootstrap.enqueueCompletedProvisioning(), 1);
    assert.equal(await bootstrap.enqueueCompletedProvisioning(), 0, "enqueue must be idempotent");
    const row = await pool.query<{ operation_id: string }>(
      "SELECT operation_id FROM server_process_bootstrap_operations WHERE provisioning_operation_id = $1::uuid",
      [provisioningOperationId],
    );
    bootstrapOperationId = row.rows[0]?.operation_id;
    assert.ok(bootstrapOperationId);

    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use",
      "a completed managed provisioning must not be terminated before bootstrap starts");
    await pool.query(
      "UPDATE server_instances SET status = 'starting' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    const registrationWorkerId = randomUUID();
    const registrationLeaseId = randomUUID();
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'registration_pending', server_instance_id = NULL, completed_at = NULL " +
      "WHERE operation_id = $1::uuid",
      [provisioningOperationId],
    );
    await pool.query(
      "UPDATE server_registration_outbox SET status = 'processing', server_instance_id = NULL, completed_at = NULL, " +
      "worker_id = $2::uuid, locked_by = $3::uuid, locked_until = clock_timestamp() + interval '60 seconds' " +
      "WHERE registration_request_id = $1::uuid",
      [requestId, registrationWorkerId, registrationLeaseId],
    );
    assert.equal(await registry.markDraining(serverInstanceId), "bootstrap_pending",
      "drain must remain fenced after server creation but before registration completion");
    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'completed', server_instance_id = $2::uuid, completed_at = clock_timestamp() " +
      "WHERE operation_id = $1::uuid",
      [provisioningOperationId, serverInstanceId],
    );
    await pool.query(
      "UPDATE server_registration_outbox SET status = 'completed', server_instance_id = $2::uuid, completed_at = clock_timestamp(), " +
      "worker_id = NULL, locked_by = NULL, locked_until = NULL " +
      "WHERE registration_request_id = $1::uuid",
      [requestId, serverInstanceId],
    );
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );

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

    const leaseLostDuringDelivery = {
      deliverProcessCredentials: async (input: Parameters<typeof provider.deliverProcessCredentials>[0]) => {
        const receipt = await provider.deliverProcessCredentials(input);
        await pool.query(
          "UPDATE server_process_bootstrap_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' " +
          "WHERE operation_id = $1::uuid",
          [bootstrapOperationId],
        );
        return receipt;
      },
      startDedicatedServer: provider.startDedicatedServer.bind(provider),
      inspectDedicatedServer: provider.inspectDedicatedServer.bind(provider),
    };
    const lostDeliveryLease = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider: leaseLostDuringDelivery, workerId: randomUUID(),
      operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(lostDeliveryLease.leaseLost, 1, "provider delivery can succeed after the worker lease expires");
    await makeAvailable(pool, bootstrapOperationId);

    const delivered = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(delivered.secretsDelivered, 1);
    const bootstrapMaterial = await registrations.getBootstrapMaterial({
      registrationRequestId: requestId,
      serverInstanceId,
      processGeneration: 1,
    });
    assert.ok(bootstrapMaterial);
    const expectedCredentials = {
      heartbeatToken: bootstrapMaterial.heartbeatToken,
      admissionCredential: bootstrapMaterial.admissionCredential,
    };
    assert.deepEqual(provider.getDeliveredCredentials(serverInstanceId, 1), expectedCredentials);
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use",
      "termination must wait while the provider has accepted credential delivery");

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

    const leaseLostDuringStart = {
      deliverProcessCredentials: provider.deliverProcessCredentials.bind(provider),
      startDedicatedServer: async (input: Parameters<typeof provider.startDedicatedServer>[0]) => {
        const receipt = await provider.startDedicatedServer(input);
        await pool.query(
          "UPDATE server_process_bootstrap_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' " +
          "WHERE operation_id = $1::uuid",
          [bootstrapOperationId],
        );
        return receipt;
      },
      inspectDedicatedServer: provider.inspectDedicatedServer.bind(provider),
    };
    const lostStartLease = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider: leaseLostDuringStart, workerId: randomUUID(),
      operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(lostStartLease.leaseLost, 1, "provider start can succeed after the worker lease expires");
    await makeAvailable(pool, bootstrapOperationId);

    const started = await processServerProcessBootstrapBatch({
      bootstrap, registrations, provider, workerId: randomUUID(), operationId: bootstrapOperationId, limit: 1,
    });
    assert.equal(started.startsRequested, 1);
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use",
      "termination must wait while provider start has been accepted but readiness is unconfirmed");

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

    // A dead-letter bootstrap row may be operator-terminated. Retrying that
    // retained row afterwards must not resurrect provider delivery/start work.
    await pool.query(
      "UPDATE server_process_bootstrap_operations SET status = 'dead_letter', ready_at = NULL, locked_by = NULL, locked_until = NULL " +
      "WHERE operation_id = $1::uuid",
      [bootstrapOperationId],
    );
    assert.notEqual(await registry.markTerminated(serverInstanceId), "still_in_use");
    assert.equal(await bootstrap.retryDeadLetter(bootstrapOperationId), "server_not_active");
    const terminalBootstrap = await pool.query<{ status: string }>(
      "SELECT status FROM server_process_bootstrap_operations WHERE operation_id = $1::uuid",
      [bootstrapOperationId],
    );
    assert.equal(terminalBootstrap.rows[0]?.status, "dead_letter",
      "a terminated server's bootstrap operation must remain terminal");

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
