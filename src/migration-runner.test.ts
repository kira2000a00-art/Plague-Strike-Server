import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresServerCredentialRotationRequestStore } from "./postgres-server-credential-rotation-request-store.js";
import { PostgresServerCredentialRotationWorkerStore } from "./postgres-server-credential-rotation-worker-store.js";
import { PostgresServerCredentialRotationOperationWorkerStore } from "./postgres-server-credential-rotation-operation-worker-store.js";
import { createAdmissionCredentialCandidate, protectCredentialCandidate } from "./server-credential-rotation-protector.js";

const databaseUrl = process.env.DATABASE_URL;

test("migration runner applies ordered migrations once and rejects checksum drift", { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(names.map(async name => ({
      version: name.slice(0, name.indexOf("_")),
      name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));

    const first = await runMigrations(pool, migrations, "up");
    assert.equal(first.length, migrations.length);
    assert.ok(first.every(item => item.state === "applied"));

    const version = await pool.query<{ server_version_num: string }>("SHOW server_version_num");
    assert.equal(Math.floor(Number(version.rows[0]?.server_version_num) / 10000), 19,
      "migration integration tests require PostgreSQL 19");

    // Exercise migration 057 against real PostgreSQL constraints and triggers.
    // A rollback keeps the shared CI database clean for the remaining test suite.
    const testClient = await pool.connect();
    await testClient.query("BEGIN");
    try {
      const expectPgError = async (
        query: () => Promise<unknown>,
        code: string,
        message: string,
      ): Promise<void> => {
        await testClient.query("SAVEPOINT migration_057_expected_error");
        try {
          await assert.rejects(query(), { code }, message);
        } finally {
          await testClient.query("ROLLBACK TO SAVEPOINT migration_057_expected_error");
          await testClient.query("RELEASE SAVEPOINT migration_057_expected_error");
        }
      };

      const serverId = "57000000-0000-4000-8000-000000000001";
      const hpkeKeyId = "test-hpke-key";
      const signingKeyId = "test-signing-key";
      await testClient.query(
        `INSERT INTO server_instances
          (server_instance_id, provider_server_id, region, build_id, game_port,
           max_players, heartbeat_token_hash, process_generation)
         VALUES ($1, 'migration-057-test-provider', 'europe', 'test-build', 27015,
                 16, repeat('0', 64), 0)`,
        [serverId],
      );

      await testClient.query(
        `INSERT INTO server_credential_helper_keys
          (server_instance_id, key_id, key_purpose, algorithm, public_key,
           public_key_sha256, status, activated_at)
         VALUES
          ($1, $2, 'hpke_x25519', 'X25519', $3, repeat('b', 64), 'active', clock_timestamp()),
          ($1, $4, 'receipt_ed25519', 'Ed25519', $5, repeat('c', 64), 'active', clock_timestamp())`,
        [serverId, hpkeKeyId, Buffer.alloc(32, 1), signingKeyId, Buffer.alloc(32, 2)],
      );

      const pendingHpkeKeyId = "test-hpke-pending";
      await testClient.query(
        `INSERT INTO server_credential_helper_keys
          (server_instance_id, key_id, key_purpose, algorithm, public_key,
           public_key_sha256, status)
         VALUES ($1, $2, 'hpke_x25519', 'X25519', $3, repeat('6', 64), 'pending')`,
        [serverId, pendingHpkeKeyId, Buffer.alloc(32, 6)],
      );

      const enrollmentId = "57000000-0000-4000-8000-000000000002";
      await testClient.query(
        `INSERT INTO server_credential_helper_enrollment_tokens
          (enrollment_id, server_instance_id, token_hash, challenge_nonce_hash, expires_at)
         VALUES ($1, $2, repeat('d', 64), repeat('e', 64), clock_timestamp() + interval '5 minutes')`,
        [enrollmentId, serverId],
      );
      await expectPgError(
        () => testClient.query(
          `INSERT INTO server_credential_helper_enrollment_tokens
            (enrollment_id, server_instance_id, token_hash, challenge_nonce_hash, expires_at)
           VALUES ('57000000-0000-4000-8000-000000000003', $1, repeat('f', 64), repeat('1', 64),
                   clock_timestamp() + interval '5 minutes')`,
          [serverId],
        ),
        "23505",
        "only one unconsumed, unrevoked enrollment token may exist per server",
      );

      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_helper_enrollment_tokens SET token_hash = repeat('9', 64) WHERE enrollment_id = $1",
          [enrollmentId],
        ),
        "23514",
        "enrollment token hashes cannot be replaced",
      );
      await testClient.query(
        "UPDATE server_credential_helper_enrollment_tokens SET consumed_at = clock_timestamp() WHERE enrollment_id = $1",
        [enrollmentId],
      );
      await testClient.query(
        `INSERT INTO server_credential_helper_enrollment_tokens
          (enrollment_id, server_instance_id, token_hash, challenge_nonce_hash, expires_at)
         VALUES ('57000000-0000-4000-8000-000000000003', $1, repeat('f', 64), repeat('1', 64),
                 clock_timestamp() + interval '5 minutes')`,
        [serverId],
      );
      await testClient.query(
        "UPDATE server_credential_helper_enrollment_tokens SET consumed_at = clock_timestamp() WHERE enrollment_id = '57000000-0000-4000-8000-000000000003'",
      );
      await expectPgError(
        () => testClient.query(
          `INSERT INTO server_credential_helper_enrollment_tokens
            (enrollment_id, server_instance_id, token_hash, challenge_nonce_hash, expires_at)
           VALUES ('57000000-0000-4000-8000-000000000007', $1, repeat('8', 64), repeat('1', 64),
                   clock_timestamp() + interval '5 minutes')`,
          [serverId],
        ),
        "23505",
        "an enrollment challenge nonce cannot be reused after token consumption",
      );

      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_helper_keys SET public_key = decode(repeat('03', 32), 'hex') WHERE server_instance_id = $1 AND key_id = $2",
          [serverId, hpkeKeyId],
        ),
        "23514",
        "enrolled helper public-key material cannot be overwritten",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_helper_keys SET status = 'retired', activated_at = clock_timestamp(), retired_at = clock_timestamp() WHERE server_instance_id = $1 AND key_id = $2",
          [serverId, pendingHpkeKeyId],
        ),
        "23514",
        "pending helper keys cannot skip activation before retirement",
      );

      const operationId = "57000000-0000-4000-8000-000000000004";
      const cancelledOperationId = "57000000-0000-4000-8000-000000000006";
      const operationValues = [
        operationId, serverId, hpkeKeyId, signingKeyId,
      ];
      const insertOperation = `INSERT INTO server_credential_rotation_operations
        (operation_id, server_instance_id, expected_process_generation,
         target_process_generation, admission_credential_hash, candidate_ciphertext,
         wrapped_dek, encryption_key_id, encryption_version,
         recipient_helper_key_id, helper_signing_key_id)
        VALUES ($1, $2, 0, 1, repeat('2', 64), decode('01', 'hex'),
                decode('02', 'hex'), 'test-kek-v1', 1, $3, $4)`;

      const leaseRotationRequest = async (requestId: string): Promise<void> => {
        await testClient.query(
          `UPDATE server_credential_rotation_requests
           SET status = 'processing', attempts = attempts + 1, lease_epoch = lease_epoch + 1,
               worker_id = '58000000-0000-4000-8000-000000000001',
               locked_by = '58000000-0000-4000-8000-000000000002',
               locked_until = clock_timestamp() + interval '2 minutes'
           WHERE operation_id = $1`,
          [requestId],
        );
      };

      const createLeasedRotationRequest = async (
        requestId: string,
        requestServerId: string,
        expectedGeneration: number,
      ): Promise<void> => {
        await testClient.query(
          `INSERT INTO server_credential_rotation_requests
            (operation_id, server_instance_id, expected_process_generation)
           VALUES ($1, $2, $3)`,
          [requestId, requestServerId, expectedGeneration],
        );
        await leaseRotationRequest(requestId);
      };

      const acceptRotationRequest = async (requestId: string): Promise<void> => {
        await testClient.query(
          `UPDATE server_credential_rotation_requests
           SET status = 'accepted', accepted_at = clock_timestamp(),
               worker_id = NULL, locked_by = NULL, locked_until = NULL
           WHERE operation_id = $1`,
          [requestId],
        );
      };
      await expectPgError(
        () => testClient.query(insertOperation, [operationId, serverId, pendingHpkeKeyId, signingKeyId]),
        "23514",
        "a rotation cannot use a helper key that is not active",
      );
      await expectPgError(
        () => testClient.query(
          `INSERT INTO server_credential_rotation_operations
            (operation_id, server_instance_id, expected_process_generation,
             target_process_generation, admission_credential_hash, candidate_ciphertext,
             wrapped_dek, encryption_key_id, encryption_version,
             recipient_helper_key_id, helper_signing_key_id)
           VALUES ('57000000-0000-4000-8000-000000000008', $1, 1, 2, repeat('5', 64),
                   decode('05', 'hex'), decode('06', 'hex'), 'test-kek-v1', 1, $2, $3)`,
          [serverId, hpkeKeyId, signingKeyId],
        ),
        "23514",
        "a rotation cannot be prepared against a stale process generation",
      );

      await testClient.query(
        `INSERT INTO server_credential_rotation_requests
          (operation_id, server_instance_id, expected_process_generation)
         VALUES ($1, $2, 0)`,
        [operationId, serverId],
      );
      await expectPgError(
        () => testClient.query(
          `INSERT INTO server_credential_rotation_requests
            (operation_id, server_instance_id, expected_process_generation)
           VALUES ('58000000-0000-4000-8000-000000000003', $1, 0)`,
          [serverId],
        ),
        "23505",
        "only one unresolved rotation request may exist per server",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_requests SET server_instance_id = '57000000-0000-4000-8000-000000000009' WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "rotation request server and idempotency identity are immutable",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_requests SET status = 'accepted', accepted_at = clock_timestamp() WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "a request cannot be accepted before its matching operation exists",
      );
      await expectPgError(
        () => testClient.query(insertOperation, operationValues),
        "23514",
        "an operation cannot be created from an unclaimed inbox request",
      );
      await leaseRotationRequest(operationId);
      await testClient.query(insertOperation, operationValues);
      await acceptRotationRequest(operationId);

      await testClient.query(
        "UPDATE server_instances SET process_generation = 1 WHERE server_instance_id = $1",
        [serverId],
      );

      const leaseTestServerId = "57000000-0000-4000-8000-000000000010";
      const leaseTestRequestId = "57000000-0000-4000-8000-000000000011";
      await testClient.query(
        `INSERT INTO server_instances
          (server_instance_id, provider_server_id, region, build_id, game_port,
           max_players, heartbeat_token_hash, process_generation)
         VALUES ($1, 'migration-058-lease-test-provider', 'europe', 'test-build', 27017,
                 16, repeat('a', 64), 0)`,
        [leaseTestServerId],
      );
      await testClient.query(
        `INSERT INTO server_credential_rotation_requests
          (operation_id, server_instance_id, expected_process_generation)
         VALUES ($1, $2, 0)`,
        [leaseTestRequestId, leaseTestServerId],
      );
      await leaseRotationRequest(leaseTestRequestId);
      await expectPgError(
        () => testClient.query(
          `UPDATE server_credential_rotation_requests
           SET attempts = attempts + 1, lease_epoch = lease_epoch + 1,
               worker_id = '58000000-0000-4000-8000-000000000003',
               locked_by = '58000000-0000-4000-8000-000000000004',
               locked_until = clock_timestamp() + interval '2 minutes'
           WHERE operation_id = $1`,
          [leaseTestRequestId],
        ),
        "23514",
        "an unexpired request lease cannot be stolen",
      );
      await testClient.query(
        "UPDATE server_credential_rotation_requests SET locked_until = clock_timestamp() - interval '1 second' WHERE operation_id = $1",
        [leaseTestRequestId],
      );
      await testClient.query(
        `UPDATE server_credential_rotation_requests
         SET attempts = attempts + 1, lease_epoch = lease_epoch + 1,
             worker_id = '58000000-0000-4000-8000-000000000003',
             locked_by = '58000000-0000-4000-8000-000000000004',
             locked_until = clock_timestamp() + interval '2 minutes'
         WHERE operation_id = $1`,
        [leaseTestRequestId],
      );
      await testClient.query(
        `UPDATE server_credential_rotation_requests
         SET status = 'retry_wait', worker_id = NULL, locked_by = NULL, locked_until = NULL
         WHERE operation_id = $1`,
        [leaseTestRequestId],
      );
      await testClient.query(
        `UPDATE server_credential_rotation_requests
         SET status = 'cancelled', cancelled_at = clock_timestamp()
         WHERE operation_id = $1`,
        [leaseTestRequestId],
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_requests SET status = 'pending', cancelled_at = NULL WHERE operation_id = $1",
          [leaseTestRequestId],
        ),
        "23514",
        "cancelled request idempotency tombstones cannot be reopened",
      );
      await expectPgError(
        () => testClient.query(
          "DELETE FROM server_credential_rotation_requests WHERE operation_id = $1",
          [leaseTestRequestId],
        ),
        "23514",
        "request idempotency tombstones cannot be deleted",
      );
      await expectPgError(
        () => testClient.query("TRUNCATE server_credential_rotation_requests CASCADE"),
        "23514",
        "request idempotency tombstones cannot be truncated",
      );

      const cancellationServerId = "57000000-0000-4000-8000-000000000009";
      await testClient.query(
        `INSERT INTO server_instances
          (server_instance_id, provider_server_id, region, build_id, game_port,
           max_players, heartbeat_token_hash, process_generation)
         VALUES ($1, 'migration-057-cancel-test-provider', 'europe', 'test-build', 27016,
                 16, repeat('7', 64), 0)`,
        [cancellationServerId],
      );
      await testClient.query(
        `INSERT INTO server_credential_helper_keys
          (server_instance_id, key_id, key_purpose, algorithm, public_key,
           public_key_sha256, status, activated_at)
         VALUES
          ($1, $2, 'hpke_x25519', 'X25519', $3, repeat('8', 64), 'active', clock_timestamp()),
          ($1, $4, 'receipt_ed25519', 'Ed25519', $5, repeat('9', 64), 'active', clock_timestamp())`,
        [cancellationServerId, hpkeKeyId, Buffer.alloc(32, 8), signingKeyId, Buffer.alloc(32, 9)],
      );
      await createLeasedRotationRequest(cancelledOperationId, cancellationServerId, 0);
      await testClient.query(
        `INSERT INTO server_credential_rotation_operations
          (operation_id, server_instance_id, expected_process_generation,
           target_process_generation, admission_credential_hash, candidate_ciphertext,
           wrapped_dek, encryption_key_id, encryption_version,
           recipient_helper_key_id, helper_signing_key_id)
         VALUES ($1, $2, 0, 1, repeat('6', 64), decode('07', 'hex'),
                 decode('08', 'hex'), 'test-kek-v1', 1, $3, $4)`,
        [cancelledOperationId, cancellationServerId, hpkeKeyId, signingKeyId],
      );
      await acceptRotationRequest(cancelledOperationId);
      await testClient.query(
        `UPDATE server_credential_rotation_operations
         SET status = 'cancelled', cancelled_at = clock_timestamp()
         WHERE operation_id = $1`,
        [cancelledOperationId],
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET status = 'pending', cancelled_at = NULL WHERE operation_id = $1",
          [cancelledOperationId],
        ),
        "23514",
        "cancelled operations cannot be reopened",
      );

      await expectPgError(
        () => testClient.query(
          `INSERT INTO server_credential_rotation_requests
            (operation_id, server_instance_id, expected_process_generation)
           VALUES ('57000000-0000-4000-8000-000000000005', $1, 1)`,
          [serverId],
        ),
        "23505",
        "a server with an unresolved operation cannot accept another rotation request",
      );

      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET status = 'processing' WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "processing status requires a complete worker lease",
      );

      // Migration 059: the exact PSZH envelope is stored once under a live operation lease.
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET delivery_envelope = decode('50535a48', 'hex') WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "partial envelope bundles are rejected",
      );
      await testClient.query(
        `UPDATE server_credential_rotation_operations
         SET status = 'processing', attempts = attempts + 1, lease_epoch = lease_epoch + 1,
             worker_id = '58000000-0000-4000-8000-000000000021',
             locked_by = '58000000-0000-4000-8000-000000000022',
             locked_until = clock_timestamp() + interval '2 minutes'
         WHERE operation_id = $1`,
        [operationId],
      );
      const persistedEnvelope = Buffer.from("PSZH-test-envelope-bytes", "ascii");
      const persistedEnvelopeDigest = "a".repeat(64);
      await testClient.query(
        `UPDATE server_credential_rotation_operations
         SET delivery_envelope = $2,
             delivery_envelope_sha256 = $3,
             delivery_envelope_issued_at_unix_seconds = 1800000000,
             delivery_envelope_expires_at_unix_seconds = 1800000300,
             backend_signing_key_id = 'backend-ed25519-v1'
         WHERE operation_id = $1`,
        [operationId, persistedEnvelope, persistedEnvelopeDigest],
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET delivery_envelope = decode('00', 'hex') WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "a persisted PSZH envelope cannot be replaced after a timeout or retry",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET delivery_envelope_expires_at_unix_seconds = 1800000301 WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "envelope metadata is immutable together with its bytes",
      );
      await expectPgError(
        () => testClient.query(
          `UPDATE server_credential_rotation_operations
           SET status = 'retry_wait', worker_id = NULL, locked_by = NULL, locked_until = NULL,
               delivery_envelope_sha256 = repeat('z', 64)
           WHERE operation_id = $1`,
          [operationId],
        ),
        "23514",
        "persisted envelope digest cannot be changed independently",
      );
      await testClient.query(
        `UPDATE server_credential_rotation_operations
         SET status = 'retry_wait', worker_id = NULL, locked_by = NULL, locked_until = NULL
         WHERE operation_id = $1`,
        [operationId],
      );
      const storedEnvelope = await testClient.query<{
        delivery_envelope: Buffer; delivery_envelope_sha256: string;
        delivery_envelope_issued_at_unix_seconds: string;
        delivery_envelope_expires_at_unix_seconds: string;
        backend_signing_key_id: string;
      }>(
        `SELECT delivery_envelope, delivery_envelope_sha256,
                delivery_envelope_issued_at_unix_seconds,
                delivery_envelope_expires_at_unix_seconds, backend_signing_key_id
         FROM server_credential_rotation_operations WHERE operation_id = $1`,
        [operationId],
      );
      assert.deepEqual(storedEnvelope.rows[0], {
        delivery_envelope: persistedEnvelope,
        delivery_envelope_sha256: persistedEnvelopeDigest,
        delivery_envelope_issued_at_unix_seconds: "1800000000",
        delivery_envelope_expires_at_unix_seconds: "1800000300",
        backend_signing_key_id: "backend-ed25519-v1",
      });

      // Migration 060: receipt metadata cannot be advanced after the operation lease is released.
      await expectPgError(
        () => testClient.query(
          `UPDATE server_credential_rotation_operations
           SET phase = 'process_fenced',
               process_fenced_receipt_id = 'fence-1',
               process_fenced_receipt_digest = repeat('3', 64),
               process_fenced_receipt_sequence = 1
           WHERE operation_id = $1`,
          [operationId],
        ),
        "23514",
        "PSZR receipt persistence requires a live processing lease",
      );

      await testClient.query(
        `UPDATE server_credential_rotation_operations
         SET status = 'processing', attempts = attempts + 1, lease_epoch = lease_epoch + 1,
             worker_id = '58000000-0000-4000-8000-000000000031',
             locked_by = '58000000-0000-4000-8000-000000000032',
             locked_until = clock_timestamp() + interval '2 minutes'
         WHERE operation_id = $1`,
        [operationId],
      );
      await testClient.query(
        `UPDATE server_credential_rotation_operations
         SET phase = 'process_fenced',
             process_fenced_receipt_id = 'fence-1',
             process_fenced_receipt_digest = repeat('3', 64),
             process_fenced_receipt_sequence = 1
         WHERE operation_id = $1`,
        [operationId],
      );
      await expectPgError(
        () => testClient.query(
          `UPDATE server_credential_rotation_operations
           SET secrets_staged_receipt_id = 'stage-without-phase',
               secrets_staged_receipt_digest = repeat('4', 64),
               secrets_staged_receipt_sequence = 2
           WHERE operation_id = $1`,
          [operationId],
        ),
        "23514",
        "a receipt action cannot be persisted without its matching phase transition",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET phase = 'prepared' WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "rotation phases cannot move backwards",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET process_fenced_receipt_id = 'replacement' WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "a recorded helper receipt is immutable",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET candidate_ciphertext = decode('ff', 'hex') WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "the encrypted credential candidate is immutable",
      );
      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET phase = 'registry_committed' WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "rotation phases cannot skip required external actions",
      );

      await expectPgError(
        () => testClient.query(
          "UPDATE server_credential_rotation_operations SET status = 'ready', ready_at = clock_timestamp() WHERE operation_id = $1",
          [operationId],
        ),
        "23514",
        "an operation cannot be marked ready before all required phases and receipts",
      );

    } finally {
      await testClient.query("ROLLBACK");
      testClient.release();
    }

    const second = await runMigrations(pool, migrations, "up");
    assert.ok(second.every(item => item.state === "applied"));

    const changed = [
      ...migrations.map((migration, index) => index === 0
        ? { ...migration, sql: migration.sql + "\n-- intentional checksum test\n" }
        : migration),
      { version: "999", name: "999_pending_probe.sql", sql: "CREATE TABLE migration_pending_probe (id INTEGER);" },
    ];
    await assert.rejects(
      runMigrations(pool, changed, "up"),
      /has changed; refusing to modify database history/,
    );
    const pending = await pool.query("SELECT 1 FROM public.schema_migrations WHERE version = '999'");
    assert.equal(pending.rowCount, 0);
  } finally {
    await pool.end();
  }
});


test("durable credential rotation request store preserves idempotency and single-flight semantics", { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  try {
    const serverId = "58000000-0000-4000-8000-000000000010";
    const otherServerId = "58000000-0000-4000-8000-000000000011";
    const operationId = "58000000-0000-4000-8000-000000000012";
    await pool.query(
      `INSERT INTO server_instances
        (server_instance_id, provider_server_id, region, build_id, game_port,
         max_players, heartbeat_token_hash, process_generation)
       VALUES
        ($1, 'rotation-request-store-provider-a', 'europe', 'test-build', 27031, 16, repeat('a', 64), 0),
        ($2, 'rotation-request-store-provider-b', 'europe', 'test-build', 27032, 16, repeat('b', 64), 0)`,
      [serverId, otherServerId],
    );

    const store = new PostgresServerCredentialRotationRequestStore(pool);
    const input = { serverInstanceId: serverId, operationId, expectedProcessGeneration: 0 };
    assert.deepEqual(await store.enqueue(input), {
      status: "queued",
      request: {
        operationId,
        serverInstanceId: serverId,
        expectedProcessGeneration: 0,
        requestStatus: "pending",
      },
    });
    assert.deepEqual(await store.enqueue(input), {
      status: "existing",
      request: {
        operationId,
        serverInstanceId: serverId,
        expectedProcessGeneration: 0,
        requestStatus: "pending",
      },
    });
    assert.deepEqual(await store.enqueue({ ...input, expectedProcessGeneration: 1 }), {
      status: "idempotency_conflict",
    });
    assert.deepEqual(await store.enqueue({ ...input, serverInstanceId: otherServerId }), {
      status: "idempotency_conflict",
    });
    assert.deepEqual(await store.enqueue({
      ...input,
      serverInstanceId: "58000000-0000-4000-8000-000000000099",
    }), { status: "idempotency_conflict" });
    assert.deepEqual(await store.enqueue({
      ...input,
      operationId: "58000000-0000-4000-8000-000000000013",
    }), { status: "already_pending" });
    assert.deepEqual(await store.enqueue({
      ...input,
      operationId: "58000000-0000-4000-8000-000000000015",
      serverInstanceId: "58000000-0000-4000-8000-000000000099",
    }), { status: "not_found" });
    assert.deepEqual(await store.enqueue({
      ...input,
      operationId: "58000000-0000-4000-8000-000000000014",
      expectedProcessGeneration: 1,
    }), { status: "generation_conflict" });
  } finally {
    await pool.end();
  }
});


test("credential rotation worker atomically hands off a fenced inbox lease into one encrypted operation", { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const serverId = randomUUID();
  const operationId = randomUUID();
  const workerIdA = randomUUID();
  const workerIdB = randomUUID();
  const hpkeKeyId = "rotation-hpke-" + randomUUID();
  const signingKeyId = "rotation-sign-" + randomUUID();
  const kek = randomBytes(32);
  const heartbeatHash = randomBytes(32).toString("hex");
  try {
    await pool.query(
      `INSERT INTO server_instances
        (server_instance_id, provider_server_id, region, build_id, game_port,
         max_players, current_players, heartbeat_token_hash, process_generation, status)
       VALUES ($1, $2, 'europe', 'test-build', $3, 16, 0, $4, 1, 'offline')`,
      [serverId, "rotation-worker-provider-" + randomUUID(), 27121, heartbeatHash],
    );
    await pool.query(
      `INSERT INTO server_credential_helper_keys
        (server_instance_id, key_id, key_purpose, algorithm, public_key,
         public_key_sha256, status, activated_at)
       VALUES
        ($1, $2, 'hpke_x25519', 'X25519', decode(repeat('11', 32), 'hex'), repeat('b', 64), 'active', clock_timestamp()),
        ($1, $3, 'receipt_ed25519', 'Ed25519', decode(repeat('22', 32), 'hex'), repeat('c', 64), 'active', clock_timestamp())`,
      [serverId, hpkeKeyId, signingKeyId],
    );
    const inbox = new PostgresServerCredentialRotationRequestStore(pool);
    assert.equal((await inbox.enqueue({
      serverInstanceId: serverId, operationId, expectedProcessGeneration: 1,
    })).status, "queued");

    const store = new PostgresServerCredentialRotationWorkerStore(pool);
    const [firstLease] = await store.claim({ workerId: workerIdA, operationId, limit: 1, leaseSeconds: 60 });
    assert.ok(firstLease);
    assert.equal(firstLease.leaseEpoch, 1);

    await pool.query(
      "UPDATE server_credential_rotation_requests SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );
    const [secondLease] = await store.claim({ workerId: workerIdB, operationId, limit: 1, leaseSeconds: 60 });
    assert.ok(secondLease);
    assert.equal(secondLease.leaseEpoch, 2);
    assert.equal(secondLease.attempt, 2);

    const staleCredential = createAdmissionCredentialCandidate();
    const staleMaterial = protectCredentialCandidate({
      credential: staleCredential, operationId, serverInstanceId: serverId,
      targetGeneration: 2, operationalKek: kek,
    });
    const stale = await store.handoff({
      request: firstLease,
      material: { ...staleMaterial, encryptionKeyId: "test-kek-v1", encryptionVersion: 1 },
    });
    assert.deepEqual(stale, { status: "lease_lost" });

    const credential = createAdmissionCredentialCandidate();
    const protectedMaterial = protectCredentialCandidate({
      credential, operationId, serverInstanceId: serverId,
      targetGeneration: 2, operationalKek: kek,
    });
    const accepted = await store.handoff({
      request: secondLease,
      material: { ...protectedMaterial, encryptionKeyId: "test-kek-v1", encryptionVersion: 1 },
    });
    assert.deepEqual(accepted, { status: "accepted", targetProcessGeneration: 2 });

    const persisted = await pool.query<{
      status: string; phase: string; admission_credential_hash: string;
      candidate_ciphertext: Buffer; wrapped_dek: Buffer; expected_process_generation: string;
    }>(
      "SELECT status, phase, admission_credential_hash, candidate_ciphertext, wrapped_dek, expected_process_generation" +
      " FROM server_credential_rotation_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(persisted.rowCount, 1);
    assert.equal(persisted.rows[0]?.status, "pending");
    assert.equal(persisted.rows[0]?.phase, "prepared");
    assert.equal(persisted.rows[0]?.expected_process_generation, "1");
    assert.equal(persisted.rows[0]?.admission_credential_hash, protectedMaterial.credentialHash);
    assert.deepEqual(persisted.rows[0]?.candidate_ciphertext, protectedMaterial.candidateCiphertext);
    assert.deepEqual(persisted.rows[0]?.wrapped_dek, protectedMaterial.wrappedDek);
    assert.equal(persisted.rows[0]?.candidate_ciphertext.includes(Buffer.from(credential)), false);

    const request = await pool.query<{ status: string; worker_id: string | null; locked_by: string | null }>(
      "SELECT status, worker_id, locked_by FROM server_credential_rotation_requests WHERE operation_id = $1",
      [operationId],
    );
    assert.deepEqual(request.rows[0], { status: "accepted", worker_id: null, locked_by: null });
    assert.equal((await store.claim({ workerId: workerIdA, operationId, limit: 1 })).length, 0);
  } finally {
    kek.fill(0);
    await pool.end();
  }
});


test("credential rotation registry commit atomically activates the staged candidate generation in PostgreSQL 19", { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const serverId = randomUUID();
  const operationId = randomUUID();
  const requestWorkerId = randomUUID();
  const operationWorkerId = randomUUID();
  const hpkeKeyId = "commit-hpke-" + randomUUID();
  const signingKeyId = "commit-sign-" + randomUUID();
  const kek = randomBytes(32);
  try {
    await pool.query(
      `INSERT INTO server_instances
        (server_instance_id, provider_server_id, region, build_id, game_port,
         max_players, current_players, heartbeat_token_hash, admission_credential_hash,
         process_generation, status)
       VALUES ($1, $2, 'europe', 'test-build', $3, 16, 0, $4, $5, 7, 'offline')`,
      [serverId, "rotation-commit-provider-" + randomUUID(), 27221, randomBytes(32).toString("hex"), randomBytes(32).toString("hex")],
    );
    await pool.query(
      `INSERT INTO server_credential_helper_keys
        (server_instance_id, key_id, key_purpose, algorithm, public_key,
         public_key_sha256, status, activated_at)
       VALUES
        ($1, $2, 'hpke_x25519', 'X25519', decode(repeat('11', 32), 'hex'), repeat('b', 64), 'active', clock_timestamp()),
        ($1, $3, 'receipt_ed25519', 'Ed25519', decode(repeat('22', 32), 'hex'), repeat('c', 64), 'active', clock_timestamp())`,
      [serverId, hpkeKeyId, signingKeyId],
    );

    const inbox = new PostgresServerCredentialRotationRequestStore(pool);
    assert.equal((await inbox.enqueue({
      serverInstanceId: serverId, operationId, expectedProcessGeneration: 7,
    })).status, "queued");
    const requestWorker = new PostgresServerCredentialRotationWorkerStore(pool);
    const [requestLease] = await requestWorker.claim({
      workerId: requestWorkerId, operationId, limit: 1, leaseSeconds: 60,
    });
    assert.ok(requestLease);
    const credential = createAdmissionCredentialCandidate();
    const protectedMaterial = protectCredentialCandidate({
      credential, operationId, serverInstanceId: serverId, targetGeneration: 8, operationalKek: kek,
    });
    assert.deepEqual(await requestWorker.handoff({
      request: requestLease,
      material: { ...protectedMaterial, encryptionKeyId: "test-kek-v1", encryptionVersion: 1 },
    }), { status: "accepted", targetProcessGeneration: 8 });

    const operationStore = new PostgresServerCredentialRotationOperationWorkerStore(pool);
    const claimedOperations = await operationStore.claim({
      workerId: operationWorkerId, limit: 25, leaseSeconds: 120,
    });
    const operationLease = claimedOperations.find(item => item.operationId === operationId);
    assert.ok(operationLease, "the newly handed-off operation must be claimable by the phase worker");

    const now = Math.floor(Date.now() / 1000);
    await pool.query(
      `UPDATE server_credential_rotation_operations
       SET delivery_envelope = $2, delivery_envelope_sha256 = $3,
           delivery_envelope_issued_at_unix_seconds = $4,
           delivery_envelope_expires_at_unix_seconds = $5,
           backend_signing_key_id = 'test-backend-signing'
       WHERE operation_id = $1`,
      [operationId, Buffer.from("PSZH-registry-commit-test", "ascii"),
        "d".repeat(64), now, now + 120],
    );
    await pool.query(
      `UPDATE server_credential_rotation_operations
       SET phase = 'process_fenced', process_fenced_receipt_id = 'commit-fence',
           process_fenced_receipt_digest = repeat('1', 64), process_fenced_receipt_sequence = 1
       WHERE operation_id = $1`,
      [operationId],
    );
    await pool.query(
      `UPDATE server_credential_rotation_operations
       SET phase = 'secrets_staged', secrets_staged_receipt_id = 'commit-stage',
           secrets_staged_receipt_digest = repeat('2', 64), secrets_staged_receipt_sequence = 2
       WHERE operation_id = $1`,
      [operationId],
    );

    await assert.rejects(
      () => pool.query(
        "UPDATE server_credential_rotation_operations SET phase = 'registry_committed' WHERE operation_id = $1",
        [operationId],
      ),
      { code: "23514" },
      "PostgreSQL must reject the registry phase marker until the server row has the exact candidate digest and target generation",
    );

    const committed = await operationStore.commitRegistry({
      operationId, workerId: operationWorkerId,
      leaseToken: operationLease.leaseToken, leaseEpoch: operationLease.leaseEpoch,
    });
    assert.deepEqual(committed, {
      operationId, serverInstanceId: serverId, processGeneration: 8n, alreadyCommitted: false,
    });

    const registry = await pool.query<{
      process_generation: string; admission_credential_hash: string; heartbeat_sequence: string;
    }>(
      "SELECT process_generation, admission_credential_hash, heartbeat_sequence FROM server_instances WHERE server_instance_id = $1",
      [serverId],
    );
    assert.equal(registry.rows[0]?.process_generation, "8");
    assert.equal(registry.rows[0]?.admission_credential_hash, protectedMaterial.credentialHash);
    assert.equal(registry.rows[0]?.heartbeat_sequence, "0");

    const operation = await pool.query<{ phase: string; process_fenced_receipt_sequence: string; secrets_staged_receipt_sequence: string }>(
      "SELECT phase, process_fenced_receipt_sequence, secrets_staged_receipt_sequence FROM server_credential_rotation_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.deepEqual(operation.rows[0], {
      phase: "registry_committed", process_fenced_receipt_sequence: "1", secrets_staged_receipt_sequence: "2",
    });

    const retry = await operationStore.commitRegistry({
      operationId, workerId: operationWorkerId,
      leaseToken: operationLease.leaseToken, leaseEpoch: operationLease.leaseEpoch,
    });
    assert.equal(retry.alreadyCommitted, true);
    assert.equal(retry.processGeneration, 8n);
  } finally {
    await pool.end();
  }
});

