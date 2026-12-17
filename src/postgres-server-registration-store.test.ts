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
    registrationRequestId = first.registrationRequestId;
    assert.equal(typeof first.registrationRequestId, "string");

    const persisted = await pool.query<{
      heartbeat_token_ciphertext: string; admission_credential_ciphertext: string;
      admission_credential_hash: string | null;
    }>(
      "SELECT heartbeat_token_ciphertext, admission_credential_ciphertext, admission_credential_hash FROM server_registration_outbox WHERE registration_request_id = $1",
      [registrationRequestId],
    );
    assert.equal(persisted.rowCount, 1);
    assert.match(persisted.rows[0]?.heartbeat_token_ciphertext ?? "", /^v1\./);
    assert.match(persisted.rows[0]?.admission_credential_ciphertext ?? "", /^v1\./);
    assert.match(persisted.rows[0]?.admission_credential_hash ?? "", /^[0-9a-f]{64}$/);

    await pool.query(
      "UPDATE server_registration_outbox SET heartbeat_token_ciphertext = 'invalid', admission_credential_ciphertext = 'invalid' WHERE registration_request_id = $1",
      [registrationRequestId],
    );
    const repeated = await store.enqueue(input);
    assert.equal(repeated.status, "existing");
    assert.equal(repeated.registrationRequestId, registrationRequestId);
    assert.equal("command" in repeated, false);
    assert.equal("heartbeatToken" in repeated, false);
    assert.equal("admissionCredential" in repeated, false);
    await pool.query(
      "UPDATE server_registration_outbox SET heartbeat_token_ciphertext = $2, admission_credential_ciphertext = $3 WHERE registration_request_id = $1",
      [registrationRequestId, persisted.rows[0]!.heartbeat_token_ciphertext, persisted.rows[0]!.admission_credential_ciphertext],
    );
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
    assert.match(claimed.heartbeatToken, /^pszsrv_[A-Za-z0-9_-]{43}$/);
    assert.match(claimed.admissionCredential, /^pszproc_[A-Za-z0-9_-]{43}$/);
    assert.equal(
      persisted.rows[0]?.admission_credential_hash,
      createHash("sha256").update(claimed.admissionCredential, "utf8").digest("hex"),
      "the persisted digest must match the encrypted admission credential",
    );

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

    // A process crash after claim() must consume the same bounded retry budget.
    const crashedInput = { ...input, providerServerId: providerServerId + "-crashed" };
    const crashed = await store.enqueue(crashedInput);
    assert.equal(crashed.status, "queued");
    const crashedClaim = await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, registrationRequestId: crashed.command.registrationRequestId, maxAttempts: 1 });
    const crashedItem = crashedClaim.find(item => item.providerServerId === crashedInput.providerServerId);
    assert.ok(crashedItem);
    await pool.query(
      "UPDATE server_registration_outbox SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE registration_request_id = $1",
      [crashedItem.registrationRequestId],
    );
    const afterCrash = await store.claim({ workerId: randomUUID(), limit: 1, leaseSeconds: 30, registrationRequestId: crashed.command.registrationRequestId, maxAttempts: 1 });
    assert.equal(afterCrash.some(item => item.providerServerId === crashedInput.providerServerId), false);
    const quarantined = await pool.query<{ status: string; attempts: number; last_error_code: string; locked_by: string | null }>(
      "SELECT status, attempts, last_error_code, locked_by FROM server_registration_outbox WHERE registration_request_id = $1",
      [crashedItem.registrationRequestId],
    );
    assert.deepEqual(quarantined.rows[0], {
      status: "dead_letter", attempts: 1,
      last_error_code: "registration_lease_expired", locked_by: null,
    });
    await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [crashedItem.registrationRequestId]);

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
  } finally {
    if (registrationRequestId) {
      await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [registrationRequestId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [providerServerId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("server registration discards its client when rollback fails", async () => {
  const operationError = new Error("simulated registration insert failure");
  const rollbackError = new Error("simulated rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("INSERT INTO server_registration_outbox")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in server registration test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));

  await assert.rejects(store.enqueue({
    providerServerId: "fault-test-provider-server",
    region: "europe",
    buildId: "psz-fault-test",
    gamePort: 27015,
    maxPlayers: 10,
  }), error => error === operationError);
  assert.equal(releasedWith, rollbackError,
    "the client must be discarded if transaction rollback cannot be confirmed");
});

test("server registration normally releases its client after a successful rollback", async () => {
  const operationError = new Error("simulated registration insert failure");
  let releaseCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("INSERT INTO server_registration_outbox")) throw operationError;
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw new Error("Unexpected SQL in server registration test: " + sql);
    },
    release: (error?: Error) => { releaseCalls += 1; releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));

  await assert.rejects(store.enqueue({
    providerServerId: "fault-test-provider-server",
    region: "europe",
    buildId: "psz-fault-test",
    gamePort: 27015,
    maxPlayers: 10,
  }), error => error === operationError);
  assert.equal(releaseCalls, 1);
  assert.equal(releasedWith, undefined);
});
