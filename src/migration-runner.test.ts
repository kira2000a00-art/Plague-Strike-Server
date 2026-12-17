import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { runMigrations } from "./migration-runner.js";

const databaseUrl = process.env.DATABASE_URL;

test("migration runner destroys a connection when rollback fails", async () => {
  let releasedWith: Error | undefined;
  const fakeClient = {
    async query(sql: string) {
      if (sql.startsWith("SELECT pg_advisory_lock")) return { rows: [{}], rowCount: 1 };
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS")) return { rows: [], rowCount: 0 };
      if (sql.includes("to_regclass('public.schema_migrations')")) {
        return { rows: [{ present: false }], rowCount: 1 };
      }
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql === "SELECT 1") throw new Error("simulated migration failure");
      if (sql === "ROLLBACK") throw new Error("simulated rollback failure");
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
      throw new Error("Unexpected migration-runner query: " + sql);
    },
    release(error?: Error) {
      releasedWith = error;
    },
  };
  const fakePool = {
    async connect() { return fakeClient; },
  } as unknown as Pool;

  await assert.rejects(
    runMigrations(fakePool, [{
      version: "999",
      name: "999_rollback_failure_probe.sql",
      sql: "SELECT 1",
    }], "up"),
    /Migration 999_rollback_failure_probe\.sql failed: simulated migration failure; rollback failed: simulated rollback failure/,
  );
  assert.equal(releasedWith?.message, "simulated rollback failure");
});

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
