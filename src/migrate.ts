import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { runMigrations, type SqlMigration } from "./migration-runner.js";

async function loadMigrations(): Promise<SqlMigration[]> {
  const directory = resolve(process.cwd(), "migrations");
  const names = (await readdir(directory)).filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
  return Promise.all(names.map(async name => ({
    version: name.slice(0, name.indexOf("_")),
    name,
    sql: await readFile(resolve(directory, name), "utf8"),
  })));
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode !== "status" && mode !== "plan" && mode !== "up") {
    throw new Error("Usage: npm run migrate -- <status|plan|up>");
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  const sslValue = process.env.DATABASE_SSL?.trim().toLowerCase();
  if (sslValue !== "true" && sslValue !== "false") throw new Error("DATABASE_SSL must be explicitly true or false.");
  const database = new URL(databaseUrl);
  if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use postgres:// or postgresql://.");
  }
  const ca = process.env.DATABASE_SSL_CA?.trim();
  if (ca && sslValue !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 1_800_000,
    lock_timeout: 15_000,
    idle_in_transaction_session_timeout: 60_000,
    options: "-c transaction_timeout=2100000",
    application_name: "psz-migrator",
    ssl: sslValue === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
  });
  try {
    const migrations = await loadMigrations();
    const result = await runMigrations(pool, migrations, mode);
    for (const item of result) {
      process.stdout.write(`${item.state.padEnd(7)} ${item.name}${item.appliedAt ? ` (applied ${item.appliedAt.toISOString()})` : ""}\n`);
    }
    const changed = result.filter(item => item.state === "changed");
    if (changed.length) throw new Error("Migration checksum mismatch detected; no further migrations were applied.");
    if (mode === "plan") {
      const pending = result.filter(item => item.state === "pending");
      process.stdout.write(`Plan: ${pending.length} migration(s) pending; database was not modified.\n`);
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`Migration command failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
