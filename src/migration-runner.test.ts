import assert from "node:assert/strict";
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
