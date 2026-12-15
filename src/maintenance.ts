import { Pool } from "pg";
import { inspectDedicatedServerMaintenance, inspectMaintenance, runDedicatedServerMaintenance, runMaintenance } from "./postgres-maintenance.js";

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

  const heartbeatAgeRaw = process.env.SERVER_HEARTBEAT_MAX_AGE_SECONDS?.trim() || "30";
  if (!/^\d+$/.test(heartbeatAgeRaw)) throw new Error("SERVER_HEARTBEAT_MAX_AGE_SECONDS must be an integer.");
  const heartbeatAge = Number(heartbeatAgeRaw);
  if (!Number.isSafeInteger(heartbeatAge) || heartbeatAge < 5 || heartbeatAge > 3600) {
    throw new Error("SERVER_HEARTBEAT_MAX_AGE_SECONDS must be between 5 and 3600.");
  }
  const provisioningTimeoutRaw = process.env.SERVER_PROVISIONING_TIMEOUT_SECONDS?.trim() || "300";
  if (!/^\d+$/.test(provisioningTimeoutRaw)) throw new Error("SERVER_PROVISIONING_TIMEOUT_SECONDS must be an integer.");
  const provisioningTimeout = Number(provisioningTimeoutRaw);
  if (!Number.isSafeInteger(provisioningTimeout) || provisioningTimeout < 30 || provisioningTimeout > 3600) {
    throw new Error("SERVER_PROVISIONING_TIMEOUT_SECONDS must be between 30 and 3600.");
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5_000,
    ssl: sslValue === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
  });
  try {
    const plan = await inspectMaintenance(pool);
    const serverPlan = await inspectDedicatedServerMaintenance(pool, heartbeatAge, provisioningTimeout);
    process.stdout.write("Maintenance retention plan (database clock):\n");
    for (const item of plan) {
      process.stdout.write(`- ${item.key}: ${item.eligibleRows} eligible; ${item.retention}. ${item.description}.\n`);
    }
    process.stdout.write(`- dedicated_servers: ${serverPlan.eligibleServers} stale; heartbeat timeout ${serverPlan.staleAfterSeconds}s; provisioning timeout ${serverPlan.provisioningTimeoutSeconds}s; rows will be marked offline, not deleted.\n`);
    if (mode === "--dry-run") {
      process.stdout.write("Dry run only: no rows were changed.\n");
      return;
    }
    const results = await runMaintenance(pool);
    const serverResult = await runDedicatedServerMaintenance(pool, { staleAfterSeconds: heartbeatAge, provisioningTimeoutSeconds: provisioningTimeout, limit: 1000 });
    process.stdout.write(`- dedicated_servers: marked offline ${serverResult.markedOffline} stale instance(s).\n`);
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
