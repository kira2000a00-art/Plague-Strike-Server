import { Pool } from "pg";
import { inspectMaintenance, runMaintenance } from "./postgres-maintenance.js";

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode !== "--dry-run" && mode !== "--apply") {
    throw new Error("Usage: npm run maintenance -- <--dry-run|--apply>");
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  const sslValue = process.env.DATABASE_SSL?.trim().toLowerCase();
  if (sslValue !== "true" && sslValue !== "false") {
    throw new Error("DATABASE_SSL must be explicitly true or false.");
  }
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
    ssl: sslValue === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
  });
  try {
    const plan = await inspectMaintenance(pool);
    process.stdout.write("Maintenance retention plan (database clock):\n");
    for (const item of plan) {
      process.stdout.write(`- ${item.key}: ${item.eligibleRows} eligible; ${item.retention}. ${item.description}.\n`);
    }
    if (mode === "--dry-run") {
      process.stdout.write("Dry run only: no rows were changed.\n");
      return;
    }
    const results = await runMaintenance(pool);
    process.stdout.write("Applied bounded cleanup batches:\n");
    for (const item of results) {
      process.stdout.write(`- ${item.key}: deleted ${item.deletedRows} row(s) in ${item.batches} batch(es).\n`);
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`Maintenance command failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
