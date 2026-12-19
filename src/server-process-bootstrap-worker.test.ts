import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { PostgresServerProcessBootstrapStore } from "./postgres-server-process-bootstrap-store.js";
import { FakeDedicatedServerProcessBootstrapProvider } from "./dedicated-server-process-bootstrap-provider.js";
import { processServerProcessBootstrapBatch } from "./server-process-bootstrap-worker.js";

const databaseUrl = process.env.DATABASE_URL;
const adminDatabaseUrl = process.env.DATABASE_ADMIN_URL;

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
  skip: !databaseUrl || !adminDatabaseUrl,
}, async () => {
  if (!databaseUrl || !adminDatabaseUrl) return;
  const pool = new Pool({ connectionString: adminDatabaseUrl, max: 8 });
  let workerPool: Pool | undefined;
  let loginRole: string | undefined;
  let createdGroupRole = false;
  const encryptionKey = new Uint8Array(randomBytes(32));
  const adminRegistrations = new PostgresServerRegistrationStore(pool, encryptionKey);
  const registry = new PostgresDedicatedServerRegistry(pool);
  let registrations: PostgresServerRegistrationStore;
  let bootstrap: PostgresServerProcessBootstrapStore;
  const provider = new FakeDedicatedServerProcessBootstrapProvider();
  const providerServerId = "bootstrap-test-" + randomUUID();
  const provisioningOperationId = randomUUID();
  const idempotencyKey = randomUUID();
  let serverInstanceId: string | undefined;
  let bootstrapOperationId: string | undefined;
  try {
    const databaseIdentity = await pool.query<{ database_name: string }>(
      "SELECT current_database() AS database_name",
    );
    assert.match(databaseIdentity.rows[0]!.database_name, /_test$/,
      "restricted-role integration test must only run against a disposable *_test database");
    await migrate(pool);

    const groupRole = await pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'psz_server_bootstrap'");
    assert.equal(groupRole.rowCount, 0,
      "refusing to reuse an existing psz_server_bootstrap role in the test database");
    await pool.query(
      "CREATE ROLE psz_server_bootstrap NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
    );
    createdGroupRole = true;
    loginRole = "psz_bootstrap_test_" + randomUUID().replace(/-/g, "");
    const loginPassword = randomBytes(32).toString("base64url");
    const createLogin = await pool.query<{ sql: string }>(
      "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', $1, $2) AS sql",
      [loginRole, loginPassword],
    );
    await pool.query(createLogin.rows[0]!.sql);
    const grantMembership = await pool.query<{ sql: string }>(
      "SELECT format('GRANT psz_server_bootstrap TO %I', $1) AS sql",
      [loginRole],
    );
    await pool.query(grantMembership.rows[0]!.sql);

    const grants = await readFile(
      new URL("../ops/postgres/psz-server-bootstrap-role-grants.sql", import.meta.url),
      "utf8",
    );
    await pool.query(grants);

    const workerUrl = new URL(adminDatabaseUrl);
    workerUrl.username = loginRole;
    workerUrl.password = loginPassword;
    workerPool = new Pool({ connectionString: workerUrl.toString(), max: 8 });
    await workerPool.query("SELECT 1");
    registrations = new PostgresServerRegistrationStore(workerPool, encryptionKey);
    bootstrap = new PostgresServerProcessBootstrapStore(workerPool);

    const effective = await workerPool.query<{
      can_select_bootstrap: boolean;
      can_insert_bootstrap: boolean;
      can_update_bootstrap: boolean;
      can_insert_provisioning: boolean;
      can_update_registry: boolean;
      can_read_provider_id: boolean;
      can_read_ungranted_spec: boolean;
    }>(
      "SELECT " +
      "has_table_privilege(current_user, 'public.server_process_bootstrap_operations', 'SELECT') AS can_select_bootstrap, " +
      "has_table_privilege(current_user, 'public.server_process_bootstrap_operations', 'INSERT') AS can_insert_bootstrap, " +
      "has_table_privilege(current_user, 'public.server_process_bootstrap_operations', 'UPDATE') AS can_update_bootstrap, " +
      "has_table_privilege(current_user, 'public.provider_provisioning_operations', 'INSERT') AS can_insert_provisioning, " +
      "has_table_privilege(current_user, 'public.server_instances', 'UPDATE') AS can_update_registry, " +
      "has_column_privilege(current_user, 'public.server_instances', 'provider_server_id', 'SELECT') AS can_read_provider_id, " +
      "has_column_privilege(current_user, 'public.provider_provisioning_operations', 'immutable_spec', 'SELECT') AS can_read_ungranted_spec",
    );
    assert.deepEqual(effective.rows[0], {
      can_select_bootstrap: true,
      can_insert_bootstrap: false,
      can_update_bootstrap: true,
      can_insert_provisioning: false,
      can_update_registry: false,
      can_read_provider_id: true,
      can_read_ungranted_spec: false,
    });
    await assert.rejects(
      workerPool.query("SELECT immutable_spec FROM provider_provisioning_operations LIMIT 1"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("SELECT region FROM server_registration_outbox LIMIT 1"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("SELECT heartbeat_token_hash FROM server_instances LIMIT 1"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("UPDATE server_instances SET status = status WHERE false"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("DELETE FROM server_process_bootstrap_operations WHERE false"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("TRUNCATE TABLE server_process_bootstrap_operations"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("INSERT INTO provider_provisioning_operations (operation_id) VALUES ($1::uuid)", [randomUUID()]),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("UPDATE provider_provisioning_operations SET status = status WHERE false"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("INSERT INTO server_registration_outbox (registration_request_id) VALUES ($1::uuid)", [randomUUID()]),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("DELETE FROM server_registration_outbox WHERE false"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("DELETE FROM server_instances WHERE false"),
      /permission denied/i,
    );
    await assert.rejects(
      workerPool.query("CREATE TABLE public.psz_bootstrap_forbidden_test (id integer)"),
      /permission denied/i,
    );

    // Direct grants to the LOGIN member are additive to inherited group-role
    // grants and must be rejected, even when the direct grant is column-scoped.
    const directTableGrant = await pool.query<{ sql: string }>(
      "SELECT format('GRANT SELECT ON TABLE public.provider_provisioning_operations TO %I', $1) AS sql",
      [loginRole],
    );
    await pool.query(directTableGrant.rows[0]!.sql);
    await assert.rejects(pool.query(grants), /direct relation privileges/i);
    const revokeDirectTableGrant = await pool.query<{ sql: string }>(
      "SELECT format('REVOKE SELECT ON TABLE public.provider_provisioning_operations FROM %I', $1) AS sql",
      [loginRole],
    );
    await pool.query(revokeDirectTableGrant.rows[0]!.sql);

    const directColumnGrant = await pool.query<{ sql: string }>(
      "SELECT format('GRANT SELECT (immutable_spec) ON TABLE public.provider_provisioning_operations TO %I', $1) AS sql",
      [loginRole],
    );
    await pool.query(directColumnGrant.rows[0]!.sql);
    await assert.rejects(pool.query(grants), /direct column privileges/i);
    const revokeDirectColumnGrant = await pool.query<{ sql: string }>(
      "SELECT format('REVOKE SELECT (immutable_spec) ON TABLE public.provider_provisioning_operations FROM %I', $1) AS sql",
      [loginRole],
    );
    await pool.query(revokeDirectColumnGrant.rows[0]!.sql);

    const enqueued = await adminRegistrations.enqueue({
      providerServerId,
      region: "europe",
      buildId: "psz-test-build",
      gamePort: 27015,
      maxPlayers: 16,
    });
    assert.equal(enqueued.status, "queued");
    const requestId = enqueued.command.registrationRequestId;
    assert.ok(requestId);

    const registrationLease = (await adminRegistrations.claim({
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
    assert.equal(await adminRegistrations.complete(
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
    if (workerPool) await workerPool.end();
    if (loginRole) {
      const revokeMembership = await pool.query<{ sql: string }>(
        "SELECT format('REVOKE psz_server_bootstrap FROM %I', $1) AS sql", [loginRole],
      );
      await pool.query(revokeMembership.rows[0]!.sql).catch(() => undefined);
      const dropOwnedLogin = await pool.query<{ sql: string }>(
        "SELECT format('DROP OWNED BY %I', $1) AS sql", [loginRole],
      );
      await pool.query(dropOwnedLogin.rows[0]!.sql).catch(() => undefined);
      const dropLogin = await pool.query<{ sql: string }>(
        "SELECT format('DROP ROLE IF EXISTS %I', $1) AS sql", [loginRole],
      );
      await pool.query(dropLogin.rows[0]!.sql).catch(() => undefined);
    }
    if (createdGroupRole) {
      await pool.query("DROP OWNED BY psz_server_bootstrap").catch(() => undefined);
      await pool.query("DROP ROLE IF EXISTS psz_server_bootstrap").catch(() => undefined);
    }
    await pool.end();
  }
});
