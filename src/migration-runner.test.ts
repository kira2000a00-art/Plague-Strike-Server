import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { inspectMigrations, runMigrations } from "./migration-runner.js";

const migrationTestDatabaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;

test("migration runner sorts versions numerically and rejects non-canonical versions", async () => {
  const fakeClient = {
    async query(sql: string) {
      if (sql.includes("to_regclass('public.schema_migrations')")) {
        return { rows: [{ present: false }], rowCount: 1 };
      }
      throw new Error("Unexpected migration inspection query: " + sql);
    },
    release() {},
  };
  const fakePool = { async connect() { return fakeClient; } } as unknown as Pool;
  const ordered = await inspectMigrations(fakePool, [
    { version: "1000", name: "1000_future_probe.sql", sql: "SELECT 1000" },
    { version: "999", name: "999_current_probe.sql", sql: "SELECT 999" },
  ]);
  assert.deepEqual(ordered.map(item => item.version), ["999", "1000"]);
  await assert.rejects(
    inspectMigrations(fakePool, [
      { version: "0046", name: "0046_noncanonical_probe.sql", sql: "SELECT 46" },
    ]),
    /Invalid migration descriptor/,
  );
});

test("migration runner refuses a pending migration older than applied history", async () => {
  const appliedSql = "SELECT 48";
  const appliedChecksum = createHash("sha256").update(appliedSql, "utf8").digest("hex");
  let beginCalled = false;
  const fakeClient = {
    async query(sql: string) {
      if (sql.startsWith("SELECT pg_advisory_lock")) return { rows: [{}], rowCount: 1 };
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS")) return { rows: [], rowCount: 0 };
      if (sql.includes("to_regclass('public.schema_migrations')")) {
        return { rows: [{ present: true }], rowCount: 1 };
      }
      if (sql.includes("SELECT version, name, checksum, applied_at FROM public.schema_migrations")) {
        return {
          rows: [{
            version: "048",
            name: "048_applied_probe.sql",
            checksum: appliedChecksum,
            applied_at: new Date(),
          }],
          rowCount: 1,
        };
      }
      if (sql === "BEGIN") {
        beginCalled = true;
        throw new Error("Migration must not start out of order.");
      }
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
      throw new Error("Unexpected migration-runner query: " + sql);
    },
    release() {},
  };
  const fakePool = { async connect() { return fakeClient; } } as unknown as Pool;
  await assert.rejects(
    runMigrations(fakePool, [
      { version: "048", name: "048_applied_probe.sql", sql: appliedSql },
      { version: "047", name: "047_pending_probe.sql", sql: "SELECT 47" },
    ], "up"),
    /Pending migration 047_pending_probe\.sql is older than already-applied migration 048; refusing to apply migrations out of order/,
  );
  assert.equal(beginCalled, false);
});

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

test("migration runner applies ordered migrations once and rejects checksum drift", { skip: !migrationTestDatabaseUrl }, async () => {
  const databaseName = new URL(migrationTestDatabaseUrl!).pathname.slice(1);
  assert.match(databaseName, /(^|[_-])test([_-]|$)/i,
    "MIGRATION_TEST_DATABASE_URL must target a database whose name clearly identifies it as a test database.");
  const pool = new Pool({ connectionString: migrationTestDatabaseUrl, max: 2 });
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
