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
  } finally {
    if (registrationRequestId) {
      await pool.query("DELETE FROM server_registration_outbox WHERE registration_request_id = $1", [registrationRequestId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE provider_server_id = $1", [providerServerId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("server registration store discards a client when transaction rollback fails", async () => {
  const operationError = new Error("insert failed");
  const rollbackError = new Error("rollback failed");
  const queries: string[] = [];
  let releasedWith: Error | boolean | undefined;
  const client = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.startsWith("INSERT INTO server_registration_outbox")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      return { rows: [], rowCount: 0 };
    },
    release: (error?: Error | boolean) => { releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));

  await assert.rejects(store.enqueue({
    providerServerId: `rollback-failure-${randomUUID()}`,
    region: "europe",
    buildId: "psz-test",
    gamePort: 27015,
    maxPlayers: 10,
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, operationError);
    assert.deepEqual(error.errors, [operationError, rollbackError]);
    return true;
  });

  assert.deepEqual(queries, ["BEGIN", "INSERT INTO server_registration_outbox " +
    "(registration_request_id, provider_server_id, region, build_id, game_port, max_players, heartbeat_token_ciphertext, admission_credential_ciphertext) " +
    "VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8) " +
    "ON CONFLICT (provider_server_id) DO NOTHING RETURNING registration_request_id", "ROLLBACK"]);
  assert.equal(releasedWith, rollbackError, "pg must discard the client after rollback failure");
});

test("server registration store preserves the operation error when rollback succeeds", async () => {
  const operationError = new Error("insert failed");
  const queries: string[] = [];
  let releasedWith: Error | boolean | undefined = new Error("not released");
  const client = {
    query: async (sql: string) => {
      queries.push(sql);
      if (sql.startsWith("INSERT INTO server_registration_outbox")) throw operationError;
      return { rows: [], rowCount: 0 };
    },
    release: (error?: Error | boolean) => { releasedWith = error; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerRegistrationStore(pool, new Uint8Array(randomBytes(32)));

  await assert.rejects(store.enqueue({
    providerServerId: `rollback-success-${randomUUID()}`,
    region: "europe",
    buildId: "psz-test",
    gamePort: 27015,
    maxPlayers: 10,
  }), error => error === operationError);

  assert.equal(queries[0], "BEGIN");
  assert.ok(queries[1]?.startsWith("INSERT INTO server_registration_outbox"));
  assert.equal(queries[2], "ROLLBACK");
  assert.equal(releasedWith, undefined, "a successfully rolled-back client remains reusable");
});
