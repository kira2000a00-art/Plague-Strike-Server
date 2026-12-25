import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";
import { runMigrations } from "./migration-runner.js";

const databaseUrl = process.env.DATABASE_URL;

test("provider operation outbox claims once, recovers expired leases and dead-letters bounded retries", {
  skip: !databaseUrl,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const registry = new PostgresDedicatedServerRegistry(pool);
  const operations = new PostgresProviderOperationStore(pool);
  const serverIds: string[] = [];
  try {
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(names.map(async name => ({
      version: name.slice(0, name.indexOf("_")),
      name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));
    await runMigrations(pool, migrations, "up");

    async function enqueueTermination(label: string): Promise<string> {
      const server = await registry.provision({
        registrationRequestId: randomUUID(),
        providerServerId: "provider-outbox-" + label + "-" + randomUUID(),
        region: "europe",
        buildId: "psz-test",
        gamePort: 27015,
        maxPlayers: 16,
        heartbeatToken: "pszsrv_" + randomBytes(32).toString("base64url"),
        admissionCredential: "pszproc_" + randomBytes(32).toString("base64url"),
      });
      if (typeof server === "string") throw new Error("Server registration conflicted unexpectedly.");
      serverIds.push(server.serverInstanceId);
      assert.equal(await registry.markDraining(server.serverInstanceId), "draining");
      const result = await registry.markTerminated(server.serverInstanceId);
      assert.equal(typeof result, "object");
      if (typeof result === "string") throw new Error("Termination was not enqueued.");
      assert.equal(result.status, "termination_queued");
      return result.operationId;
    }

    const firstOperationId = await enqueueTermination("concurrent");
    const workerA = randomUUID();
    const workerB = randomUUID();
    const [batchA, batchB] = await Promise.all([
      operations.claim({ workerId: workerA, limit: 1, leaseSeconds: 30 }),
      operations.claim({ workerId: workerB, limit: 1, leaseSeconds: 30 }),
    ]);
    const claimed = [...batchA, ...batchB];
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0]?.operationId, firstOperationId);
    await assert.rejects(
      operations.complete(firstOperationId, claimed[0]!.leaseToken, { status: "accepted", confirmationId: "request-only" } as never),
      /Invalid provider termination confirmation/,
    );
    assert.equal(await operations.complete(firstOperationId, claimed[0]!.leaseToken, { status: "terminated", confirmationId: "provider-op-first" }), true);
    const stoppedServer = await pool.query<{ status: string; admission_credential_hash: string | null }>(
      "SELECT status, admission_credential_hash FROM server_instances WHERE server_instance_id = $1::uuid",
      [serverIds[0]],
    );
    assert.deepEqual(stoppedServer.rows[0], { status: "terminated", admission_credential_hash: null },
      "only the lease-fenced provider stop confirmation may advance the server to terminated");
    await pool.query(
      "UPDATE provider_operations SET provider_confirmation_status = NULL, provider_confirmation_id = NULL, provider_confirmed_at = NULL WHERE operation_id = $1",
      [firstOperationId],
    );
    assert.deepEqual(await registry.markTerminated(serverIds[0]!), {
      status: "termination_failed",
      operationId: firstOperationId,
    }, "legacy completed rows without provider evidence must not be reported as confirmed");
    assert.deepEqual(await operations.claim({ workerId: workerA, limit: 10 }), []);

    const recoverOperationId = await enqueueTermination("recovery");
    const originalLease = (await operations.claim({
      workerId: workerA, limit: 1, leaseSeconds: 30,
    })).find(item => item.operationId === recoverOperationId);
    assert.ok(originalLease);
    await pool.query(
      "UPDATE provider_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [recoverOperationId],
    );
    const recoveredLease = (await operations.claim({
      workerId: workerB, limit: 1, leaseSeconds: 30,
    })).find(item => item.operationId === recoverOperationId);
    assert.ok(recoveredLease);
    assert.notEqual(recoveredLease.leaseToken, originalLease.leaseToken);
    assert.equal(await operations.complete(recoverOperationId, originalLease.leaseToken, { status: "terminated", confirmationId: "provider-op-stale" }), false);
    assert.equal(await operations.complete(recoverOperationId, recoveredLease.leaseToken, { status: "already_absent", confirmationId: "provider-resource-absent" }), true);

    const deadLetterOperationId = await enqueueTermination("dead-letter");
    const deadLetterLease = (await operations.claim({
      workerId: workerA, limit: 1, leaseSeconds: 30,
    })).find(item => item.operationId === deadLetterOperationId);
    assert.ok(deadLetterLease);
    assert.equal(await operations.fail({
      operationId: deadLetterOperationId,
      leaseToken: deadLetterLease.leaseToken,
      errorCode: "provider_timeout",
      retryDelaySeconds: 5,
      maxAttempts: 1,
    }), "dead_letter");
    assert.deepEqual(await operations.claim({ workerId: workerB, limit: 10 }), []);
    const status = await pool.query<{ status: string; attempts: number; last_error_code: string }>(
      "SELECT status, attempts, last_error_code FROM provider_operations WHERE operation_id = $1",
      [deadLetterOperationId],
    );
    assert.deepEqual(status.rows[0], {
      status: "dead_letter",
      attempts: 1,
      last_error_code: "provider_timeout",
    });
    assert.deepEqual(await registry.markTerminated(serverIds[2]!), {
      status: "termination_failed",
      operationId: deadLetterOperationId,
    });
    assert.equal(await operations.retryDeadLetter(deadLetterOperationId), "requeued");
    assert.deepEqual(await registry.markTerminated(serverIds[2]!), {
      status: "termination_queued",
      operationId: deadLetterOperationId,
    });
    const operatorRetry = (await operations.claim({ workerId: workerB, limit: 1 }))
      .find(item => item.operationId === deadLetterOperationId);
    assert.ok(operatorRetry);
    assert.equal(operatorRetry.attempt, 1);
    assert.equal(await operations.complete(deadLetterOperationId, operatorRetry.leaseToken, { status: "terminated", confirmationId: "provider-op-retried" }), true);
    assert.equal(await operations.retryDeadLetter(deadLetterOperationId), "not_dead_letter");
    const confirmation = await pool.query<{ provider_confirmation_status: string; provider_confirmation_id: string; provider_confirmed_at: Date }>(
      "SELECT provider_confirmation_status, provider_confirmation_id, provider_confirmed_at FROM provider_operations WHERE operation_id = $1",
      [recoverOperationId],
    );
    assert.equal(confirmation.rows[0]?.provider_confirmation_status, "already_absent");
    assert.equal(confirmation.rows[0]?.provider_confirmation_id, "provider-resource-absent");
    assert.ok(confirmation.rows[0]?.provider_confirmed_at instanceof Date);

    assert.deepEqual(await operations.getSummary(), {
      pending: 0,
      processing: 0,
      completed: 3,
      deadLetter: 0,
      expiredLeases: 0,
      oldestPendingAgeSeconds: null,
    });
  } finally {
    if (serverIds.length) {
      await pool.query("DELETE FROM provider_operations WHERE server_instance_id = ANY($1::uuid[])", [serverIds]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = ANY($1::uuid[])", [serverIds]).catch(() => undefined);
    }
    await pool.end();
  }
});
