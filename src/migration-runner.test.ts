import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";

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
