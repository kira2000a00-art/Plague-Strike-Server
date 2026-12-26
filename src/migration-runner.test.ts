import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { inspectMigrations, runMigrations } from "./migration-runner.js";

const databaseUrl = process.env.DATABASE_URL;

test("migration validation rejects duplicate version numbers before connecting to PostgreSQL", async () => {
  const pool = {
    async connect() {
      throw new Error("Database connection must not be attempted for an invalid migration set.");
    },
  } as unknown as Pool;

  await assert.rejects(
    inspectMigrations(pool, [
      { version: "066", name: "066_server_registration_admission_credential_hash.sql", sql: "SELECT 1;" },
      { version: "066", name: "066_expired_match_recovery_expiry_indexes.sql", sql: "SELECT 2;" },
    ]),
    /Duplicate migration version: 066/,
  );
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

test("status refuses to treat an existing untracked public schema as an empty database", async () => {
  const client = {
    async query(sql: string) {
      if (sql.includes("to_regclass('public.schema_migrations')")) return { rows: [{ present: false }] };
      if (sql.includes("FROM pg_class AS relation")) return { rows: [{ present: true }] };
      throw new Error("Unexpected SQL in migration-runner test.");
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(
    inspectMigrations(pool, [{ version: "001", name: "001_probe.sql", sql: "SELECT 1;" }]),
    /Untracked public schema detected/,
  );
});

test("status allows a genuinely empty database and reports migrations pending", async () => {
  const client = {
    async query(sql: string) {
      if (sql.includes("to_regclass('public.schema_migrations')")) return { rows: [{ present: false }] };
      if (sql.includes("FROM pg_class AS relation")) return { rows: [{ present: false }] };
      throw new Error("Unexpected SQL in migration-runner test.");
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  const result = await inspectMigrations(pool, [
    { version: "001", name: "001_probe.sql", sql: "SELECT 1;" },
  ]);
  assert.equal(result[0]?.state, "pending");
});

test("up refuses an untracked schema before creating schema_migrations", async () => {
  let trackingTableCreated = false;
  const client = {
    async query(sql: string) {
      if (sql.includes("pg_advisory_lock")) return { rows: [] };
      if (sql.includes("to_regclass('public.schema_migrations')")) return { rows: [{ present: false }] };
      if (sql.includes("FROM pg_class AS relation")) return { rows: [{ present: true }] };
      if (sql.includes("CREATE TABLE IF NOT EXISTS public.schema_migrations")) {
        trackingTableCreated = true;
        return { rows: [] };
      }
      if (sql.includes("pg_advisory_unlock")) return { rows: [] };
      throw new Error("Unexpected SQL in migration-runner test.");
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  await assert.rejects(
    runMigrations(pool, [{ version: "001", name: "001_probe.sql", sql: "SELECT 1;" }], "up"),
    /Untracked public schema detected/,
  );
  assert.equal(trackingTableCreated, false);
});
