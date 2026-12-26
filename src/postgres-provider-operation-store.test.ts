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
  const operationIds: string[] = [];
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
      operationIds.push(result.operationId);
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
    assert.equal(await operations.complete(firstOperationId, claimed[0]!.leaseToken), true);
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
    assert.equal(await operations.complete(recoverOperationId, originalLease.leaseToken), false);
    assert.equal(await operations.complete(recoverOperationId, recoveredLease.leaseToken), true);

    // A worker that repeatedly crashes after claim must not bypass maxAttempts.
    const crashOperationId = await enqueueTermination("crash-limit");
    const crashLease = (await operations.claim({
      workerId: workerA, limit: 1, leaseSeconds: 30, maxAttempts: 1,
    })).find(item => item.operationId === crashOperationId);
    assert.ok(crashLease);
    await pool.query(
      "UPDATE provider_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [crashOperationId],
    );
    const afterCrashLimit = await operations.claim({
      workerId: workerB, limit: 1, leaseSeconds: 30, maxAttempts: 1,
    });
    assert.equal(afterCrashLimit.some(item => item.operationId === crashOperationId), false,
      "an expired lease at the retry limit must be quarantined instead of reclaimed");
    const crashStatus = await pool.query<{ status: string; failure_attempts: number; last_error_code: string; locked_by: string | null }>(
      "SELECT status, failure_attempts, last_error_code, locked_by FROM provider_operations WHERE operation_id = $1",
      [crashOperationId],
    );
    assert.deepEqual(crashStatus.rows[0], {
      status: "dead_letter", failure_attempts: 1,
      last_error_code: "provider_attempt_limit_reached", locked_by: null,
    });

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
    const status = await pool.query<{ status: string; attempts: number; failure_attempts: number; last_error_code: string }>(
      "SELECT status, attempts, failure_attempts, last_error_code FROM provider_operations WHERE operation_id = $1",
      [deadLetterOperationId],
    );
    assert.deepEqual(status.rows[0], {
      status: "dead_letter",
      attempts: 1,
      failure_attempts: 1,
      last_error_code: "provider_timeout",
    });
    assert.deepEqual(await registry.markTerminated(serverIds[3]!), {
      status: "termination_failed",
      operationId: deadLetterOperationId,
    });
    const actor = "server-orchestrator";
    for (let manualRetry = 1; manualRetry <= 3; manualRetry += 1) {
      assert.equal(await operations.retryDeadLetter(deadLetterOperationId, actor), "requeued");
      assert.deepEqual(await registry.markTerminated(serverIds[3]!), {
        status: "termination_queued",
        operationId: deadLetterOperationId,
      });
      const operatorRetry = (await operations.claim({ workerId: workerB, limit: 1 }))
        .find(item => item.operationId === deadLetterOperationId);
      assert.ok(operatorRetry);
      assert.equal(operatorRetry.attempt, manualRetry + 1, "lifetime claim count must remain monotonic across manual retries");
      assert.equal(await operations.fail({
        operationId: deadLetterOperationId,
        leaseToken: operatorRetry.leaseToken,
        errorCode: "provider_timeout",
        retryDelaySeconds: 5,
        maxAttempts: 1,
      }), "dead_letter");
    }
    assert.equal(await operations.retryDeadLetter(deadLetterOperationId, actor), "retry_limit_reached");
    assert.equal(await operations.retryDeadLetter(deadLetterOperationId, actor), "retry_limit_reached");
    const audit = await pool.query<{
      actor_principal_id: string; outcome: string; manual_retry_count_after: number;
    }>(
      "SELECT actor_principal_id, outcome, manual_retry_count_after FROM provider_operation_admin_audit " +
      "WHERE operation_id = $1 ORDER BY audit_id",
      [deadLetterOperationId],
    );
    assert.deepEqual(audit.rows, [
      { actor_principal_id: actor, outcome: "requeued", manual_retry_count_after: 1 },
      { actor_principal_id: actor, outcome: "requeued", manual_retry_count_after: 2 },
      { actor_principal_id: actor, outcome: "requeued", manual_retry_count_after: 3 },
      { actor_principal_id: actor, outcome: "retry_limit_reached", manual_retry_count_after: 3 },
      { actor_principal_id: actor, outcome: "retry_limit_reached", manual_retry_count_after: 3 },
    ]);
    assert.deepEqual(await operations.getSummary(), {
      pending: 0,
      processing: 0,
      completed: 2,
      deadLetter: 2,
      expiredLeases: 0,
      oldestPendingAgeSeconds: null,
    });
  } finally {
    if (operationIds.length) {
      await pool.query("DELETE FROM provider_operation_admin_audit WHERE operation_id = ANY($1::uuid[])", [operationIds]).catch(() => undefined);
    }
    if (serverIds.length) {
      await pool.query("DELETE FROM provider_operations WHERE server_instance_id = ANY($1::uuid[])", [serverIds]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = ANY($1::uuid[])", [serverIds]).catch(() => undefined);
    }
    await pool.end();
  }
});

test("provider dead-letter retry destroys its connection when rollback fails", async () => {
  const operationError = new Error("simulated provider operation query failure");
  const rollbackError = new Error("simulated provider rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    async query(sql: string) {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "ROLLBACK") throw rollbackError;
      throw operationError;
    },
    release(error?: Error) { releasedWith = error; },
  };
  const store = new PostgresProviderOperationStore({
    connect: async () => client,
  } as unknown as Pool);

  await assert.rejects(
    store.retryDeadLetter(randomUUID(), "ci-operator"),
    error => error === operationError,
  );
  assert.equal(releasedWith, rollbackError);
});
