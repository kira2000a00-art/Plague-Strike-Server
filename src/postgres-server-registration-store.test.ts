import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresServerRegistrationStore } from "./postgres-server-registration-store.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { runMigrations } from "./migration-runner.js";

const databaseUrl = process.env.DATABASE_URL;
const canRun = Boolean(databaseUrl);

test("server registration outbox encrypts secrets, deduplicates provider events and safely reclaims leases", {
  skip: !canRun,
}, async () => {
  const applicationName = "psz-registration-" + randomUUID();
  const pool = new Pool({ connectionString: databaseUrl, max: 6, application_name: applicationName });
  const key = new Uint8Array(randomBytes(32));
  const store = new PostgresServerRegistrationStore(pool, key);
  const providerServerId = "registration-outbox-" + randomUUID();
  let registrationRequestId: string | undefined;
  try {
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(names.map(async name => ({
      version: name.slice(0, name.indexOf("_")), name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));
    await runMigrations(pool, migrations, "up");

    const input = { providerServerId, region: "europe" as const, buildId: "psz-test", gamePort: 27015, maxPlayers: 16 };
    const first = await store.enqueue(input);
    assert.equal(first.status, "queued");
    registrationRequestId = first.command.registrationRequestId;
    assert.match(first.command.heartbeatTokenHash, /^[0-9a-f]{64}$/);
    assert.match(first.command.admissionCredentialHash, /^[0-9a-f]{64}$/);

    const persisted = await pool.query<{
      heartbeat_token_ciphertext: string; admission_credential_ciphertext: string;
      heartbeat_token_hash: string | null; admission_credential_hash: string | null;
    }>(
      "SELECT heartbeat_token_ciphertext, admission_credential_ciphertext, heartbeat_token_hash, admission_credential_hash " +
      "FROM server_registration_outbox WHERE registration_request_id = $1",
      [registrationRequestId],
    );
    assert.equal(persisted.rowCount, 1);
    assert.notEqual(persisted.rows[0]?.heartbeat_token_ciphertext, first.command.heartbeatTokenHash);
    assert.notEqual(persisted.rows[0]?.admission_credential_ciphertext, first.command.admissionCredentialHash);
    const heartbeatHash = first.command.heartbeatTokenHash;
    const admissionHash = first.command.admissionCredentialHash;
    assert.equal(persisted.rows[0]?.heartbeat_token_hash, heartbeatHash);
    assert.equal(persisted.rows[0]?.admission_credential_hash, admissionHash);

    // Exercise the resumable application-level path used for pre-096 rows.
    await pool.query(
      "UPDATE server_registration_outbox SET heartbeat_token_hash = NULL, admission_credential_hash = NULL " +
      "WHERE registration_request_id = $1::uuid",
      [registrationRequestId],
    );
    assert.equal(await store.backfillSecretHashes(10), 1);
    const backfilled = await pool.query<{ heartbeat_token_hash: string; admission_credential_hash: string }>(
      "SELECT heartbeat_token_hash, admission_credential_hash FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
      [registrationRequestId],
    );
    assert.deepEqual(backfilled.rows[0], {
      heartbeat_token_hash: heartbeatHash,
      admission_credential_hash: admissionHash,
    });

    // A partially populated but incorrect digest must stop the backfill rather
    // than be silently overwritten with a newly computed value.
    await pool.query(
      "UPDATE server_registration_outbox SET heartbeat_token_hash = NULL, admission_credential_hash = $2 " +
      "WHERE registration_request_id = $1::uuid",
      [registrationRequestId, "0".repeat(64)],
    );
    await assert.rejects(store.backfillSecretHashes(10), /digest does not match/);
    await pool.query(
      "UPDATE server_registration_outbox SET heartbeat_token_hash = $2, admission_credential_hash = $3 " +
      "WHERE registration_request_id = $1::uuid",
      [registrationRequestId, heartbeatHash, admissionHash],
    );

    const repeated = await store.enqueue(input);
    assert.equal(repeated.status, "existing");
    assert.deepEqual(repeated.command, first.command);
    assert.equal(
      (await store.enqueue({ ...input, buildId: "psz-different" })).status,
      "conflict",
    );

    const workerA = randomUUID();
    const workerB = randomUUID();
    const [claimA, claimB] = await Promise.all([
      store.claim({ workerId: workerA, limit: 1, leaseSeconds: 30 }),
      store.claim({ workerId: workerB, limit: 1, leaseSeconds: 30 }),
    ]);
    assert.equal(claimA.length + claimB.length, 1);
    const claimed = claimA[0] ?? claimB[0];
    assert.ok(claimed);
    assert.equal(claimed.registrationRequestId, registrationRequestId);
    assert.equal(claimed.heartbeatTokenHash, first.command.heartbeatTokenHash);
    assert.equal(claimed.admissionCredentialHash, first.command.admissionCredentialHash);

    const failed = await store.fail({
      registrationRequestId: claimed.registrationRequestId,
      leaseToken: claimed.leaseToken,
      errorCode: "temporary_network_error",
      retryable: true,
      retryDelaySeconds: 1,
      maxAttempts: 3,
    });
    assert.equal(failed, "retry_scheduled");
    await pool.query(
      "UPDATE server_registration_outbox SET available_at = clock_timestamp() - INTERVAL '1 second' WHERE registration_request_id = $1",
      [registrationRequestId],
    );
    const recovered = await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0]?.registrationRequestId, registrationRequestId);
    const registry = new PostgresDedicatedServerRegistry(pool);
    const provisioned = await registry.provision({
      ...recovered[0]!,
    });
    if (typeof provisioned === "string") throw new Error("Unexpected server registration conflict.");
    assert.equal(await store.complete(registrationRequestId, recovered[0]!.leaseToken, provisioned.serverInstanceId), true);
    const completedBootstrapMaterial = await store.getBootstrapMaterial({
      registrationRequestId, serverInstanceId: provisioned.serverInstanceId, processGeneration: 1,
    });
    assert.ok(completedBootstrapMaterial);
    assert.match(completedBootstrapMaterial.heartbeatToken, /^pszsrv_[A-Za-z0-9_-]{43}$/);
    assert.match(completedBootstrapMaterial.admissionCredential, /^pszproc_[A-Za-z0-9_-]{43}$/);
    await pool.query(
      "UPDATE server_instances SET heartbeat_token_hash = $2 WHERE server_instance_id = $1::uuid",
      [provisioned.serverInstanceId, "0".repeat(64)],
    );
    assert.equal(await store.getBootstrapMaterial({
      registrationRequestId, serverInstanceId: provisioned.serverInstanceId, processGeneration: 1,
    }), null, "bootstrap must reject a heartbeat digest that differs from the registered server row");
    await pool.query(
      "UPDATE server_instances SET heartbeat_token_hash = $2 WHERE server_instance_id = $1::uuid",
      [provisioned.serverInstanceId, first.command.heartbeatTokenHash],
    );
    await pool.query(
      "UPDATE server_registration_outbox SET admission_credential_hash = $2 WHERE registration_request_id = $1::uuid",
      [registrationRequestId, "0".repeat(64)],
    );
    assert.equal(await store.getBootstrapMaterial({
      registrationRequestId, serverInstanceId: provisioned.serverInstanceId, processGeneration: 1,
    }), null, "bootstrap must reject an outbox admission digest that differs from its ciphertext");
    await pool.query(
      "UPDATE server_registration_outbox SET admission_credential_hash = $2 WHERE registration_request_id = $1::uuid",
      [registrationRequestId, first.command.admissionCredentialHash],
    );
    assert.equal(await store.complete(registrationRequestId, recovered[0]!.leaseToken, provisioned.serverInstanceId), false);
    const summary = await store.getSummary();
    assert.equal(summary.completed, 1);
    assert.equal(summary.pending, 0);

    // Simulate the remote registration succeeding while the original worker
    // loses its lease before it can persist the returned server identity.
    const crashInput = { ...input, providerServerId: providerServerId + "-lost-ack" };
    const crashQueued = await store.enqueue(crashInput);
    assert.equal(crashQueued.status, "queued");
    const originalWorker = await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 });
    const originalItem = originalWorker.find(item => item.providerServerId === crashInput.providerServerId);
    assert.ok(originalItem);
    const firstProvision = await registry.provision({ ...originalItem });
    if (typeof firstProvision === "string") throw new Error("Initial remote registration must succeed.");
    assert.equal(firstProvision.registration, "created");
    await pool.query(
      "UPDATE server_registration_outbox SET locked_until = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE registration_request_id = $1::uuid",
      [originalItem.registrationRequestId],
    );
    assert.equal(
      await store.complete(originalItem.registrationRequestId, originalItem.leaseToken, firstProvision.serverInstanceId),
      false,
      "the expired worker must not acknowledge the registration",
    );

    const replacementWorker = await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 });
    const replacementItem = replacementWorker.find(item => item.providerServerId === crashInput.providerServerId);
    assert.ok(replacementItem);
    assert.equal(replacementItem.registrationRequestId, originalItem.registrationRequestId);
    const replayedProvision = await registry.provision({ ...replacementItem });
    if (typeof replayedProvision === "string") throw new Error("Retry must recover the original remote registration.");
    assert.equal(replayedProvision.registration, "replayed");
    assert.equal(replayedProvision.serverInstanceId, firstProvision.serverInstanceId);
    assert.equal(
      await store.complete(replacementItem.registrationRequestId, replacementItem.leaseToken, replayedProvision.serverInstanceId),
      true,
    );
    const recoveredSummary = await store.getSummary();
    assert.equal(recoveredSummary.completed, 2);
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [crashInput.providerServerId]);
    await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [crashInput.providerServerId]);

    const deadInput = { ...input, providerServerId: providerServerId + "-dead" };
    const dead = await store.enqueue(deadInput);
    assert.equal(dead.status, "queued");
    const deadClaim = await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 });
    const deadItem = deadClaim.find(item => item.providerServerId === deadInput.providerServerId);
    assert.ok(deadItem);
    assert.equal(await store.fail({
      registrationRequestId: deadItem.registrationRequestId,
      leaseToken: deadItem.leaseToken,
      errorCode: "registration_conflict",
      retryable: false,
      retryDelaySeconds: 1,
    }), "dead_letter");
    assert.equal(await store.retryDeadLetter(deadItem.registrationRequestId), "requeued");
    assert.equal(await store.retryDeadLetter(deadItem.registrationRequestId), "not_dead_letter");
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [deadInput.providerServerId]);

    const terminatedInput = { ...input, providerServerId: providerServerId + "-terminated" };
    const terminatedQueued = await store.enqueue(terminatedInput);
    assert.equal(terminatedQueued.status, "queued");
    const terminatedClaim = await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 });
    const terminatedItem = terminatedClaim.find(item => item.providerServerId === terminatedInput.providerServerId);
    assert.ok(terminatedItem);
    assert.equal(await store.fail({
      registrationRequestId: terminatedItem.registrationRequestId,
      leaseToken: terminatedItem.leaseToken,
      errorCode: "registration_conflict",
      retryable: false,
      retryDelaySeconds: 1,
    }), "dead_letter");
    const terminatedServer = await registry.provision({ ...terminatedItem });
    if (typeof terminatedServer === "string") throw new Error("Expected a server for terminal retry coverage.");
    await pool.query(
      "UPDATE server_instances SET status = 'terminated' WHERE server_instance_id = $1::uuid",
      [terminatedServer.serverInstanceId],
    );
    assert.equal(await store.retryDeadLetter(terminatedItem.registrationRequestId), "server_unavailable");
    const retainedRegistration = await pool.query<{ status: string }>(
      "SELECT status FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
      [terminatedItem.registrationRequestId],
    );
    assert.equal(retainedRegistration.rows[0]?.status, "dead_letter");
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [terminatedInput.providerServerId]);
    await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [terminatedInput.providerServerId]);

    // Race: termination obtains the server row lock before an operator retries
    // a dead-letter registration. The retry must wait, then observe terminated.
    const raceInput = { ...input, providerServerId: providerServerId + "-termination-race" };
    const raceQueued = await store.enqueue(raceInput);
    assert.equal(raceQueued.status, "queued");
    const raceClaim = await store.claim({
      workerId: randomUUID(), limit: 1, leaseSeconds: 30,
      registrationRequestId: raceQueued.command.registrationRequestId,
    });
    assert.equal(raceClaim.length, 1);
    const raceItem = raceClaim[0]!;
    assert.equal(await store.fail({
      registrationRequestId: raceItem.registrationRequestId,
      leaseToken: raceItem.leaseToken,
      errorCode: "registration_conflict",
      retryable: false,
      retryDelaySeconds: 1,
    }), "dead_letter");
    const raceServer = await registry.provision({ ...raceItem });
    if (typeof raceServer === "string") throw new Error("Expected a server for termination race coverage.");
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [raceServer.serverInstanceId],
    );

    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT server_instance_id FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [raceServer.serverInstanceId],
      );
      const terminationPromise = registry.markTerminated(raceServer.serverInstanceId);
      let terminationWaiting = false;
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const waiting = await pool.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = $1 " +
          "AND wait_event_type = 'Lock' AND query LIKE '%SELECT status, current_players, provider_server_id%') AS waiting",
          [applicationName],
        );
        if (waiting.rows[0]?.waiting) {
          terminationWaiting = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(terminationWaiting, true, "markTerminated must be waiting on the held server row lock");
      const retryPromise = store.retryDeadLetter(raceItem.registrationRequestId);
      let retryWaiting = false;
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const waiting = await pool.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = $1 " +
          "AND wait_event_type = 'Lock' AND query LIKE '%SELECT status FROM server_instances WHERE provider_server_id%') AS waiting",
          [applicationName],
        );
        if (waiting.rows[0]?.waiting) {
          retryWaiting = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(retryWaiting, true, "retryDeadLetter must also be waiting on the held server row lock");
      await blocker.query("COMMIT");
      const terminationResult = await terminationPromise;
      assert.equal(typeof terminationResult, "object");
      if (typeof terminationResult === "string") throw new Error("Expected termination to be queued.");
      assert.equal(terminationResult.status, "termination_queued");
      assert.equal(await retryPromise, "server_unavailable");
      const raceState = await pool.query<{ server_status: string; registration_status: string }>(
        "SELECT server.status AS server_status, registration.status AS registration_status " +
        "FROM server_instances AS server JOIN server_registration_outbox AS registration " +
        "ON registration.provider_server_id = server.provider_server_id " +
        "WHERE server.server_instance_id = $1::uuid",
        [raceServer.serverInstanceId],
      );
      assert.deepEqual(raceState.rows[0], { server_status: "terminated", registration_status: "dead_letter" });
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
    }
    await pool.query("DELETE FROM provider_operations WHERE server_instance_id = $1::uuid", [raceServer.serverInstanceId]);
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [raceInput.providerServerId]);
    await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [raceInput.providerServerId]);

    // Reverse ordering: the operator retry obtains the server lock first.
    // Requeue is valid at that point, but termination must still prevent the
    // later registration worker from reviving the terminated instance.
    const reverseInput = { ...input, providerServerId: providerServerId + "-retry-first-race" };
    const reverseQueued = await store.enqueue(reverseInput);
    assert.equal(reverseQueued.status, "queued");
    const reverseClaim = await store.claim({
      workerId: randomUUID(), limit: 1, leaseSeconds: 30,
      registrationRequestId: reverseQueued.command.registrationRequestId,
    });
    assert.equal(reverseClaim.length, 1);
    const reverseItem = reverseClaim[0]!;
    assert.equal(await store.fail({
      registrationRequestId: reverseItem.registrationRequestId,
      leaseToken: reverseItem.leaseToken,
      errorCode: "registration_conflict",
      retryable: false,
      retryDelaySeconds: 1,
    }), "dead_letter");
    const reverseServer = await registry.provision({ ...reverseItem });
    if (typeof reverseServer === "string") throw new Error("Expected a server for reverse race coverage.");
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [reverseServer.serverInstanceId],
    );

    const reverseBlocker = await pool.connect();
    try {
      await reverseBlocker.query("BEGIN");
      await reverseBlocker.query(
        "SELECT server_instance_id FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [reverseServer.serverInstanceId],
      );
      const retryFirstPromise = store.retryDeadLetter(reverseItem.registrationRequestId);
      let retryFirstWaiting = false;
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const waiting = await pool.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = $1 " +
          "AND wait_event_type = 'Lock' AND query LIKE '%SELECT status FROM server_instances WHERE provider_server_id%') AS waiting",
          [applicationName],
        );
        if (waiting.rows[0]?.waiting) {
          retryFirstWaiting = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(retryFirstWaiting, true, "retryDeadLetter must wait before winning the reverse race");
      const terminationSecondPromise = registry.markTerminated(reverseServer.serverInstanceId);
      let terminationSecondWaiting = false;
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const waiting = await pool.query<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = $1 " +
          "AND wait_event_type = 'Lock' AND query LIKE '%SELECT status, current_players, provider_server_id%') AS waiting",
          [applicationName],
        );
        if (waiting.rows[0]?.waiting) {
          terminationSecondWaiting = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(terminationSecondWaiting, true, "markTerminated must queue behind the earlier retry");
      await reverseBlocker.query("COMMIT");
      assert.equal(await retryFirstPromise, "requeued");
      const terminationSecondResult = await terminationSecondPromise;
      assert.equal(typeof terminationSecondResult, "object");
      if (typeof terminationSecondResult === "string") throw new Error("Expected reverse-race termination to be queued.");
      assert.equal(terminationSecondResult.status, "termination_queued");

      const cancelledRegistration = await pool.query<{
        status: string; last_error_code: string | null; worker_id: string | null;
        locked_by: string | null; locked_until: Date | null;
      }>(
        "SELECT status, last_error_code, worker_id, locked_by, locked_until " +
        "FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
        [reverseItem.registrationRequestId],
      );
      assert.deepEqual(cancelledRegistration.rows[0], {
        status: "dead_letter",
        last_error_code: "server_terminated",
        worker_id: null,
        locked_by: null,
        locked_until: null,
      }, "termination must cancel a queued registration retry and clear any worker lease");
      const postTerminationClaim = await store.claim({
        workerId: randomUUID(), limit: 1, leaseSeconds: 30,
        registrationRequestId: reverseItem.registrationRequestId,
      });
      assert.equal(postTerminationClaim.length, 0,
        "a terminated server's registration must no longer be claimable");
      const reverseState = await pool.query<{ server_status: string; registration_status: string }>(
        "SELECT server.status AS server_status, registration.status AS registration_status " +
        "FROM server_instances AS server JOIN server_registration_outbox AS registration " +
        "ON registration.provider_server_id = server.provider_server_id " +
        "WHERE server.server_instance_id = $1::uuid",
        [reverseServer.serverInstanceId],
      );
      assert.deepEqual(reverseState.rows[0], { server_status: "terminated", registration_status: "dead_letter" });
    } finally {
      await reverseBlocker.query("ROLLBACK").catch(() => undefined);
      reverseBlocker.release();
    }
    await pool.query("DELETE FROM provider_operations WHERE server_instance_id = $1::uuid", [reverseServer.serverInstanceId]);
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [reverseInput.providerServerId]);
    await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [reverseInput.providerServerId]);

    // A worker may already hold a live registration lease when termination
    // wins the server lock. Termination must revoke that lease atomically.
    const leasedInput = { ...input, providerServerId: providerServerId + "-termination-revokes-live-lease" };
    const leasedQueued = await store.enqueue(leasedInput);
    assert.equal(leasedQueued.status, "queued");
    const initialLease = await store.claim({
      workerId: randomUUID(), limit: 1, leaseSeconds: 30,
      registrationRequestId: leasedQueued.command.registrationRequestId,
    });
    assert.equal(initialLease.length, 1);
    const initialItem = initialLease[0]!;
    assert.equal(await store.fail({
      registrationRequestId: initialItem.registrationRequestId,
      leaseToken: initialItem.leaseToken,
      errorCode: "registration_conflict",
      retryable: false,
      retryDelaySeconds: 1,
    }), "dead_letter");
    const leasedServer = await registry.provision({ ...initialItem });
    if (typeof leasedServer === "string") throw new Error("Expected a server for live-lease termination coverage.");
    await pool.query(
      "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1::uuid",
      [leasedServer.serverInstanceId],
    );
    assert.equal(await store.retryDeadLetter(initialItem.registrationRequestId), "requeued");
    const activeLease = await store.claim({
      workerId: randomUUID(), limit: 1, leaseSeconds: 30,
      registrationRequestId: initialItem.registrationRequestId,
    });
    assert.equal(activeLease.length, 1);
    const activeItem = activeLease[0]!;
    const leaseStateBeforeTermination = await pool.query<{ status: string; locked_by: string | null }>(
      "SELECT status, locked_by FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
      [activeItem.registrationRequestId],
    );
    assert.equal(leaseStateBeforeTermination.rows[0]?.status, "processing");
    assert.equal(leaseStateBeforeTermination.rows[0]?.locked_by, activeItem.leaseToken);

    const leasedTermination = await registry.markTerminated(leasedServer.serverInstanceId);
    assert.equal(typeof leasedTermination, "object");
    if (typeof leasedTermination === "string") throw new Error("Expected live-lease termination to be queued.");
    assert.equal(leasedTermination.status, "termination_queued");
    const revokedLeaseState = await pool.query<{
      status: string; last_error_code: string | null; worker_id: string | null;
      locked_by: string | null; locked_until: Date | null;
    }>(
      "SELECT status, last_error_code, worker_id, locked_by, locked_until " +
      "FROM server_registration_outbox WHERE registration_request_id = $1::uuid",
      [activeItem.registrationRequestId],
    );
    assert.deepEqual(revokedLeaseState.rows[0], {
      status: "dead_letter",
      last_error_code: "server_terminated",
      worker_id: null,
      locked_by: null,
      locked_until: null,
    });
    assert.equal(
      await store.complete(activeItem.registrationRequestId, activeItem.leaseToken, leasedServer.serverInstanceId),
      false,
      "a worker holding a lease before termination must not complete afterward",
    );
    assert.equal(await store.fail({
      registrationRequestId: activeItem.registrationRequestId,
      leaseToken: activeItem.leaseToken,
      errorCode: "temporary_network_error",
      retryable: true,
      retryDelaySeconds: 1,
    }), "lease_lost", "the revoked worker lease must not be allowed to reschedule registration");
    assert.equal((await store.claim({
      workerId: randomUUID(), limit: 1, leaseSeconds: 30,
      registrationRequestId: activeItem.registrationRequestId,
    })).length, 0);
    // Bootstrap material must not be released again after the server enters draining.
    const bootstrapInput = {
      ...input,
      providerServerId: providerServerId + "-bootstrap-draining",
    };
    const bootstrapQueued = await store.enqueue(bootstrapInput);
    assert.equal(bootstrapQueued.status, "queued");
    const bootstrapServer = await registry.provision(bootstrapQueued.command);
    if (typeof bootstrapServer === "string") throw new Error("Expected bootstrap test server registration.");
    await pool.query(
      "UPDATE server_registration_outbox SET status = 'completed', server_instance_id = $2::uuid, " +
      "completed_at = clock_timestamp() WHERE registration_request_id = $1::uuid",
      [bootstrapQueued.command.registrationRequestId, bootstrapServer.serverInstanceId],
    );
    const bootstrapMaterial = await store.getBootstrapMaterial({
      registrationRequestId: bootstrapQueued.command.registrationRequestId,
      serverInstanceId: bootstrapServer.serverInstanceId,
      processGeneration: 1,
    });
    assert.ok(bootstrapMaterial);
    assert.equal(bootstrapMaterial.providerServerId, bootstrapInput.providerServerId);
    assert.equal(bootstrapMaterial.serverInstanceId, bootstrapServer.serverInstanceId);
    assert.equal(bootstrapMaterial.processGeneration, 1);
    assert.match(bootstrapMaterial.heartbeatToken, /^pszsrv_[A-Za-z0-9_-]{43}$/);
    assert.match(bootstrapMaterial.admissionCredential, /^pszproc_[A-Za-z0-9_-]{43}$/);
    await pool.query(
      "UPDATE server_instances SET status = 'draining' WHERE server_instance_id = $1::uuid",
      [bootstrapServer.serverInstanceId],
    );
    assert.equal(await store.getBootstrapMaterial({
      registrationRequestId: bootstrapQueued.command.registrationRequestId,
      serverInstanceId: bootstrapServer.serverInstanceId,
      processGeneration: 1,
    }), null, "draining servers must not receive bootstrap credentials");
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [bootstrapInput.providerServerId]);
    await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1::uuid", [bootstrapServer.serverInstanceId]);

    await pool.query("DELETE FROM provider_operations WHERE server_instance_id = $1::uuid", [leasedServer.serverInstanceId]);
    await pool.query("DELETE FROM server_registration_outbox WHERE provider_server_id = $1", [leasedInput.providerServerId]);
    await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [leasedInput.providerServerId]);

  } finally {
    if (registrationRequestId) {
      await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [registrationRequestId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [providerServerId]).catch(() => undefined);
    }
    await pool.end();
  }
});
