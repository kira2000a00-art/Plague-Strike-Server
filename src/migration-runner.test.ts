import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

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

    const statusConstraint = await pool.query<{ definition: string }>(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint " +
      "WHERE conrelid = 'community_server_commands'::regclass " +
      "AND conname = 'community_server_commands_status_check'",
    );
    assert.equal(statusConstraint.rowCount, 1);
    assert.match(statusConstraint.rows[0]!.definition, /executing/);
    assert.match(statusConstraint.rows[0]!.definition, /execution_indeterminate/);

    const lifecycleIndex = await pool.query<{ definition: string; is_unique: boolean }>(
      "SELECT indexdef AS definition, indisunique AS is_unique " +
      "FROM pg_indexes JOIN pg_index ON indexrelid = (schemaname || '.' || indexname)::regclass " +
      "WHERE schemaname = 'public' AND indexname = 'community_server_one_active_lifecycle_command_idx'",
    );
    assert.equal(lifecycleIndex.rowCount, 1);
    assert.equal(lifecycleIndex.rows[0]!.is_unique, true);
    assert.match(lifecycleIndex.rows[0]!.definition, /executing/);
    assert.match(lifecycleIndex.rows[0]!.definition, /execution_indeterminate/);
    assert.match(lifecycleIndex.rows[0]!.definition, /queued/);

    for (const status of ["executing", "execution_indeterminate"]) {
      const client = await pool.connect();
      const communityServerId = randomUUID();
      try {
        await client.query("BEGIN");
        await client.query(
          "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) " +
          "VALUES ($1::uuid, $2, $3)",
          [communityServerId, "migration-test-owner", "migration lifecycle lock test"],
        );
        await client.query(
          "INSERT INTO community_server_commands " +
          "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, expires_at) " +
          "VALUES ($1::uuid, $2::uuid, $3, $4, 'server.restart', $5, clock_timestamp() + INTERVAL '5 minutes')",
          [randomUUID(), communityServerId, "migration-test-owner", "first-" + status, status],
        );
        await assert.rejects(
          client.query(
            "INSERT INTO community_server_commands " +
            "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, expires_at) " +
            "VALUES ($1::uuid, $2::uuid, $3, $4, 'server.stop', 'running', clock_timestamp() + INTERVAL '5 minutes')",
            [randomUUID(), communityServerId, "migration-test-owner", "second-" + status],
          ),
          /community_server_one_active_lifecycle_command_idx/,
        );
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    }

    const communityServerId = randomUUID();
    const credentialId = randomUUID();
    const processGeneration = randomUUID();
    const store = new PostgresCommunityAgentStore(pool, {
      rateLimitPepper: "migration-test-rate-limit-pepper-32-bytes",
    });
    try {
      await pool.query(
        "INSERT INTO community_servers " +
        "(community_server_id, owner_account_id, display_name, process_generation) " +
        "VALUES ($1::uuid, $2, $3, $4::uuid)",
        [communityServerId, "migration-test-owner", "expired command lifecycle test", processGeneration],
      );
      await pool.query(
        "INSERT INTO community_agent_credentials " +
        "(credential_id, community_server_id, token_digest) VALUES ($1::uuid, $2::uuid, $3)",
        [credentialId, communityServerId, Buffer.alloc(32, 7)],
      );
      for (const initialStatus of ["running", "executing"]) {
        const commandId = randomUUID();
        try {
          await pool.query(
            "INSERT INTO community_server_commands " +
            "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
            "created_at, expires_at, delivered_process_generation) " +
            "VALUES ($1::uuid, $2::uuid, $3, $4, 'server.restart', $5, " +
            "clock_timestamp() - INTERVAL '10 minutes', clock_timestamp() - INTERVAL '5 minutes', $6::uuid)",
            [commandId, communityServerId, "migration-test-owner", "expired-" + initialStatus, initialStatus, processGeneration],
          );
          const polled = await store.pollCommand(
            { communityServerId, credentialId },
            processGeneration,
          );
          assert.equal(polled, null, initialStatus);
          const afterExpiry = await pool.query<{ status: string }>(
            "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
            [commandId],
          );
          assert.equal(afterExpiry.rows[0]?.status, "execution_indeterminate", initialStatus);

          const lateResult = await store.reportCommandResult({
            identity: { communityServerId, credentialId },
            processGeneration,
            commandId,
            state: "succeeded",
            resultCode: "completed",
          });
          assert.equal(lateResult, "updated", initialStatus);
          const afterResult = await pool.query<{ status: string }>(
            "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
            [commandId],
          );
          assert.equal(afterResult.rows[0]?.status, "succeeded", initialStatus);
        } finally {
          await pool.query("DELETE FROM community_server_audit_events WHERE command_id = $1::uuid", [commandId]);
          await pool.query("DELETE FROM community_server_commands WHERE command_id = $1::uuid", [commandId]);
        }
      }
    for (const race of [
      { state: "succeeded" as const, expected: "succeeded", expectedResult: "updated" as const },
      { state: "executing" as const, expected: "execution_indeterminate", expectedResult: "conflict" as const },
    ]) {
      const commandId = randomUUID();
      try {
        await pool.query(
          "INSERT INTO community_server_commands " +
          "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
          "created_at, expires_at, delivered_process_generation) " +
          "VALUES ($1::uuid, $2::uuid, $3, $4, 'server.restart', 'running', " +
          "clock_timestamp() - INTERVAL '10 minutes', clock_timestamp() - INTERVAL '5 minutes', $5::uuid)",
          [commandId, communityServerId, "migration-test-owner", "race-" + race.state, processGeneration],
        );
        const [, report] = await Promise.all([
          store.pollCommand({ communityServerId, credentialId }, processGeneration),
          store.reportCommandResult({
            identity: { communityServerId, credentialId },
            processGeneration,
            commandId,
            state: race.state,
            ...(race.state === "succeeded" ? { resultCode: "completed" } : {}),
          }),
        ]);
        assert.equal(report, race.expectedResult, race.state);
        const finalState = await pool.query<{ status: string }>(
          "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
          [commandId],
        );
        assert.equal(finalState.rows[0]?.status, race.expected, race.state);
      } finally {
        await pool.query("DELETE FROM community_server_audit_events WHERE command_id = $1::uuid", [commandId]);
        await pool.query("DELETE FROM community_server_commands WHERE command_id = $1::uuid", [commandId]);
      }
    }

    // ACK and poll share the server-row lock. A delivered command must be
    // acknowledged exactly once even when a poll arrives concurrently.
    for (const race of [
      { name: "acknowledgement before expiry", expiresMinutes: 15, expectedAck: "updated" as const, expectedStatus: "accepted" },
      { name: "expiry before acknowledgement", expiresMinutes: 5, expectedAck: "conflict" as const, expectedStatus: "expired" },
    ]) {
      const commandId = randomUUID();
      try {
        await pool.query(
          "INSERT INTO community_server_commands " +
          "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
          "created_at, expires_at, delivered_at, delivered_process_generation) " +
          "VALUES ($1::uuid, $2::uuid, $3, $4, 'server.restart', 'delivered', " +
          "clock_timestamp() - INTERVAL '10 minutes', " +
          "clock_timestamp() - INTERVAL '10 minutes' + ($5::double precision * INTERVAL '1 minute'), " +
          "clock_timestamp() - INTERVAL '9 minutes', $6::uuid)",
          [commandId, communityServerId, "migration-test-owner", "ack-poll-" + race.name, race.expiresMinutes, processGeneration],
        );
        const [, ack] = await Promise.all([
          store.pollCommand({ communityServerId, credentialId }, processGeneration),
          store.acknowledgeCommand({
            identity: { communityServerId, credentialId },
            processGeneration,
            commandId,
            accepted: true,
          }),
        ]);
        assert.equal(ack, race.expectedAck, race.name);
        const finalState = await pool.query<{ status: string }>(
          "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
          [commandId],
        );
        assert.equal(finalState.rows[0]?.status, race.expectedStatus, race.name);
      } finally {
        await pool.query("DELETE FROM community_server_audit_events WHERE command_id = $1::uuid", [commandId]);
        await pool.query("DELETE FROM community_server_commands WHERE command_id = $1::uuid", [commandId]);
      }
    }

    // Revocation must fence both acknowledgements and result reports.
    const revokedCommandId = randomUUID();
    await pool.query(
      "INSERT INTO community_server_commands " +
      "(command_id, community_server_id, actor_account_id, idempotency_key, operation, status, " +
      "created_at, expires_at, delivered_at, delivered_process_generation) " +
      "VALUES ($1::uuid, $2::uuid, $3, $4, 'server.restart', 'delivered', " +
      "clock_timestamp() - INTERVAL '1 minute', clock_timestamp() + INTERVAL '5 minutes', " +
      "clock_timestamp(), $5::uuid)",
      [revokedCommandId, communityServerId, "migration-test-owner", "revoked-credential", processGeneration],
    );
    await pool.query(
      "UPDATE community_agent_credentials SET revoked_at = clock_timestamp() WHERE credential_id = $1::uuid",
      [credentialId],
    );
    const revokedAck = await store.acknowledgeCommand({
      identity: { communityServerId, credentialId }, processGeneration,
      commandId: revokedCommandId, accepted: true,
    });
    const revokedResult = await store.reportCommandResult({
      identity: { communityServerId, credentialId }, processGeneration,
      commandId: revokedCommandId, state: "succeeded", resultCode: "completed",
    });
    assert.equal(revokedAck, "not_found");
    assert.equal(revokedResult, "not_found");
    const revokedState = await pool.query<{ status: string }>(
      "SELECT status FROM community_server_commands WHERE command_id = $1::uuid",
      [revokedCommandId],
    );
    assert.equal(revokedState.rows[0]?.status, "delivered");
    await pool.query("DELETE FROM community_server_commands WHERE command_id = $1::uuid", [revokedCommandId]);

    } finally {
      await pool.query("DELETE FROM community_agent_credentials WHERE credential_id = $1::uuid", [credentialId]);
      await pool.query("DELETE FROM community_servers WHERE community_server_id = $1::uuid", [communityServerId]);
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
