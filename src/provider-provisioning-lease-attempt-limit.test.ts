import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("expired provisioning leases exhaust maxAttempts and preserve uncertain provider identity", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_provisioning_attempt_limit_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    options: "-c search_path=" + schema,
  });
  try {
    for (const name of [
      "014_dedicated_server_registry.sql",
      "024_idempotent_server_registration.sql",
      "025_server_registration_outbox.sql",
      "026_provider_provisioning_operations.sql",
      "038_provider_provisioning_resource_outcome.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const store = new PostgresProviderProvisioningStore(pool);
    const operationIdempotencyKey = randomUUID();
    const spec = {
      region: "europe" as const,
      buildId: "psz-lease-limit-test",
      gamePort: 27015,
      maxPlayers: 10,
      machineType: "test-small",
      imageId: "test-image",
    };
    const created = await store.createIntent({ idempotencyKey: operationIdempotencyKey, spec });
    assert.equal(created.status, "created");
    if (created.status !== "created") throw new Error("Provisioning intent was not created.");
    const operationId = created.intent.operationId;

    const otherCreated = await store.createIntent({ idempotencyKey: randomUUID(), spec });
    assert.equal(otherCreated.status, "created");
    if (otherCreated.status !== "created") throw new Error("Second provisioning intent was not created.");
    const otherOperationId = otherCreated.intent.operationId;
    const otherLease = (await store.claim({
      workerId: randomUUID(), operationId: otherOperationId, limit: 1, leaseSeconds: 30, maxAttempts: 2,
    }))[0];
    assert.ok(otherLease);
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second', " +
      "failure_attempts = 1 WHERE operation_id = $1::uuid",
      [otherOperationId],
    );

    const firstLease = (await store.claim({
      workerId: randomUUID(), operationId, limit: 1, leaseSeconds: 30, maxAttempts: 2,
    }))[0];
    assert.ok(firstLease);

    await pool.query(
      "UPDATE provider_provisioning_operations SET status = 'resource_created', " +
      " locked_until = clock_timestamp() - INTERVAL '1 second', resource_may_exist = TRUE, provider_server_id = $2, " +
      " provider_metadata = $3::jsonb WHERE operation_id = $1::uuid",
      [operationId, "uncertain-provider-resource", JSON.stringify({
        psz_managed_by: "plague-strike", psz_operation_id: operationId,
      })],
    );

    const secondLease = (await store.claim({
      workerId: randomUUID(), operationId, limit: 1, leaseSeconds: 30, maxAttempts: 2,
    }))[0];
    assert.ok(secondLease, "the first expired lease consumes one retry but remains below the limit");
    assert.notEqual(secondLease.leaseToken, firstLease.leaseToken);

    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE operation_id = $1::uuid",
      [operationId],
    );

    const afterExhaustion = await store.claim({
      workerId: randomUUID(), operationId, limit: 1, leaseSeconds: 30, maxAttempts: 2,
    });
    assert.deepEqual(afterExhaustion, [], "an operation at the retry limit must not be reclaimed");

    const row = await pool.query<{
      status: string;
      failure_attempts: number;
      worker_id: string | null;
      locked_by: string | null;
      locked_until: Date | null;
      last_error_code: string | null;
      resource_may_exist: boolean;
      provider_server_id: string | null;
    }>(
      "SELECT status, failure_attempts, worker_id, locked_by, locked_until, last_error_code, " +
      "resource_may_exist, provider_server_id FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [operationId],
    );
    assert.equal(row.rows[0]?.status, "dead_letter");
    assert.equal(row.rows[0]?.failure_attempts, 2);
    assert.equal(row.rows[0]?.worker_id, null);
    assert.equal(row.rows[0]?.locked_by, null);
    assert.equal(row.rows[0]?.locked_until, null);
    assert.equal(row.rows[0]?.last_error_code, "provisioning_lease_expired");
    assert.equal(row.rows[0]?.resource_may_exist, true,
      "uncertain external resource creation must remain recorded for reconciliation");
    assert.equal(row.rows[0]?.provider_server_id, "uncertain-provider-resource",
      "provider identity must be preserved for operator reconciliation");

    const otherRow = await pool.query<{ status: string; failure_attempts: number }>(
      "SELECT status, failure_attempts FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [otherOperationId],
    );
    assert.equal(otherRow.rows[0]?.status, "pending",
      "a targeted claim must not dead-letter unrelated exhausted operations");
    assert.equal(otherRow.rows[0]?.failure_attempts, 1);

    const singleAttemptCreated = await store.createIntent({ idempotencyKey: randomUUID(), spec });
    assert.equal(singleAttemptCreated.status, "created");
    if (singleAttemptCreated.status !== "created") throw new Error("Single-attempt provisioning intent was not created.");
    const singleAttemptId = singleAttemptCreated.intent.operationId;
    const singleLease = (await store.claim({
      workerId: randomUUID(), operationId: singleAttemptId, limit: 1, leaseSeconds: 30, maxAttempts: 1,
    }))[0];
    assert.ok(singleLease);
    await pool.query(
      "UPDATE provider_provisioning_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE operation_id = $1::uuid",
      [singleAttemptId],
    );
    assert.deepEqual(await store.claim({
      workerId: randomUUID(), operationId: singleAttemptId, limit: 1, leaseSeconds: 30, maxAttempts: 1,
    }), [], "maxAttempts=1 must dead-letter after the first expired lease");
    const singleAttemptRow = await pool.query<{ status: string; failure_attempts: number }>(
      "SELECT status, failure_attempts FROM provider_provisioning_operations WHERE operation_id = $1::uuid",
      [singleAttemptId],
    );
    assert.equal(singleAttemptRow.rows[0]?.status, "dead_letter");
    assert.equal(singleAttemptRow.rows[0]?.failure_attempts, 1);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
