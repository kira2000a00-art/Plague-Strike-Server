import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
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
  const pool = new Pool({ connectionString: databaseUrl, max: 6 });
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
    assert.match(first.command.heartbeatToken, /^pszsrv_[A-Za-z0-9_-]{43}$/);
    assert.match(first.command.admissionCredential, /^pszproc_[A-Za-z0-9_-]{43}$/);

    const persisted = await pool.query<{
      heartbeat_token_ciphertext: string; admission_credential_ciphertext: string;
    }>(
      "SELECT heartbeat_token_ciphertext, admission_credential_ciphertext FROM server_registration_outbox WHERE registration_request_id = $1",
      [registrationRequestId],
    );
    assert.equal(persisted.rowCount, 1);
    assert.notEqual(persisted.rows[0]?.heartbeat_token_ciphertext, first.command.heartbeatToken);
    assert.notEqual(persisted.rows[0]?.admission_credential_ciphertext, first.command.admissionCredential);
    assert.equal(persisted.rows[0]?.heartbeat_token_ciphertext.includes(first.command.heartbeatToken), false);
    assert.equal(persisted.rows[0]?.admission_credential_ciphertext.includes(first.command.admissionCredential), false);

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
    assert.equal(claimed.heartbeatToken, first.command.heartbeatToken);
    assert.equal(claimed.admissionCredential, first.command.admissionCredential);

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
    assert.equal(await store.complete(registrationRequestId, recovered[0]!.leaseToken, provisioned.serverInstanceId), false);
    const summary = await store.getSummary();
    assert.equal(summary.completed, 1);
    assert.equal(summary.pending, 0);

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

    const shutdownItem = await store.enqueue({ ...input, providerServerId: providerServerId + "-shutdown" });
    assert.equal(shutdownItem.status, "queued");
    const shutdownLease = (await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 }))
      .find(item => item.providerServerId === providerServerId + "-shutdown");
    assert.ok(shutdownLease);
    assert.equal(await store.release(shutdownLease.registrationRequestId, shutdownLease.leaseToken), true);
    const released = await pool.query<{ status: string; attempts: number; locked_by: string | null }>(
      "SELECT status, attempts, locked_by FROM server_registration_outbox WHERE registration_request_id = $1",
      [shutdownLease.registrationRequestId],
    );
    assert.deepEqual(released.rows[0], { status: "pending", attempts: 0, locked_by: null });
    const reclaimed = (await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 }))
      .find(item => item.registrationRequestId === shutdownLease.registrationRequestId);
    assert.ok(reclaimed);
    assert.equal(reclaimed.attempt, 1, "intentional shutdown must not consume a retry attempt");
    assert.equal(await store.fail({
      registrationRequestId: reclaimed.registrationRequestId,
      leaseToken: reclaimed.leaseToken,
      errorCode: "test_cleanup",
      retryable: false,
      retryDelaySeconds: 1,
    }), "dead_letter");
    await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [shutdownLease.registrationRequestId]);

    const crashItem = await store.enqueue({ ...input, providerServerId: providerServerId + "-crash-recovery" });
    assert.equal(crashItem.status, "queued");
    const crashedLease = (await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 }))
      .find(item => item.providerServerId === providerServerId + "-crash-recovery");
    assert.ok(crashedLease);
    await pool.query(
      "UPDATE server_registration_outbox SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE registration_request_id = $1",
      [crashedLease.registrationRequestId],
    );
    const recoveredLease = (await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30 }))
      .find(item => item.registrationRequestId === crashedLease.registrationRequestId);
    assert.ok(recoveredLease);
    assert.notEqual(recoveredLease.leaseToken, crashedLease.leaseToken);
    assert.equal(await store.release(crashedLease.registrationRequestId, crashedLease.leaseToken), false,
      "a crashed worker's stale lease must not release a newer claim");
    assert.equal(await store.complete(crashedLease.registrationRequestId, crashedLease.leaseToken, randomUUID()), false,
      "a crashed worker's stale lease must not complete a newer claim");
    assert.equal(recoveredLease.attempt, 2);
    assert.equal(await store.fail({
      registrationRequestId: recoveredLease.registrationRequestId,
      leaseToken: recoveredLease.leaseToken,
      errorCode: "test_cleanup",
      retryable: false,
      retryDelaySeconds: 1,
    }), "dead_letter");
    await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [crashedLease.registrationRequestId]);
  } finally {
    if (registrationRequestId) {
      await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [registrationRequestId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [providerServerId]).catch(() => undefined);
    }
    await pool.end();
  }
});
