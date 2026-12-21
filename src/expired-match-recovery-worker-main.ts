import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { runExpiredMatchLeaseShardRecovery } from "./postgres-maintenance.js";
import { runExpiredMatchRecoveryWorker } from "./expired-match-recovery-worker-runtime.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing required environment variable: " + name);
  return value;
}

function integer(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim() || String(fallback);
  if (!/^\d+$/.test(raw)) throw new Error(name + " must be an integer.");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + " is outside safe bounds.");
  }
  return value;
}


export async function assertExpiredMatchRecoverySchema(pool: Pick<Pool, "query">): Promise<void> {
  const ledger = await pool.query<{ present: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present",
  );
  if (!ledger.rows[0]?.present) {
    throw new Error("Required schema migration ledger is missing.");
  }

  const migrations = await pool.query<{ version: string; name: string }>(
    "SELECT version, name FROM public.schema_migrations WHERE version IN ('032', '033')",
  );
  const applied = new Map(migrations.rows.map(row => [row.version, row.name]));
  if (applied.get("032") !== "032_expired_match_recovery_scan_cursor.sql" ||
      applied.get("033") !== "033_expired_match_recovery_shards.sql") {
    throw new Error("Required expired-match recovery migrations 032/033 are not fully applied.");
  }

  const relations = await pool.query<{
    ownership_table: boolean;
    cursor_table: boolean;
    shard_columns: boolean;
  }>(`
    SELECT
      to_regclass('public.expired_match_recovery_shard_ownership') IS NOT NULL AS ownership_table,
      to_regclass('public.expired_match_recovery_shard_cursor') IS NOT NULL AS cursor_table,
      (
        SELECT count(DISTINCT column_name) = 2
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'matchmaking_matches'
          AND column_name IN ('recovery_scan_id', 'recovery_shard_id')
      ) AS shard_columns
  `);
  const schema = relations.rows[0];
  if (!schema?.ownership_table || !schema.cursor_table || !schema.shard_columns) {
    throw new Error("Required expired-match recovery migrations 032/033 are not fully applied.");
  }

  const counts = await pool.query<{ ownership_rows: number; cursor_rows: number }>(`
    SELECT
      (SELECT count(shard_id)::int FROM public.expired_match_recovery_shard_ownership) AS ownership_rows,
      (SELECT count(shard_id)::int FROM public.expired_match_recovery_shard_cursor) AS cursor_rows
  `);
  if (counts.rows[0]?.ownership_rows !== 16 || counts.rows[0]?.cursor_rows !== 16) {
    throw new Error("Required expired-match recovery migrations 032/033 are not fully applied.");
  }

  const role = await pool.query<{
    can_login: boolean;
    is_superuser: boolean;
    can_create_db: boolean;
    can_create_role: boolean;
    can_replicate: boolean;
    bypasses_rls: boolean;
    inherits_roles: boolean;
    has_no_role_memberships: boolean;
  }>(`
    SELECT
      role.rolcanlogin AS can_login,
      role.rolsuper AS is_superuser,
      role.rolcreatedb AS can_create_db,
      role.rolcreaterole AS can_create_role,
      role.rolreplication AS can_replicate,
      role.rolbypassrls AS bypasses_rls,
      role.rolinherit AS inherits_roles,
      NOT EXISTS (
        SELECT 1 FROM pg_auth_members AS membership
        WHERE membership.member = role.oid
      ) AS has_no_role_memberships
    FROM pg_roles AS role
    WHERE role.rolname = current_user
  `);
  const attributes = role.rows[0];
  if (!attributes?.can_login || attributes.is_superuser || attributes.can_create_db ||
      attributes.can_create_role || attributes.can_replicate || attributes.bypasses_rls ||
      attributes.inherits_roles || !attributes.has_no_role_memberships) {
    throw new Error(
      "Expired-match recovery worker requires a dedicated non-privileged LOGIN role with NOINHERIT and no role memberships.",
    );
  }
}

async function main(): Promise<void> {
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let pool: Pool | undefined;
  try {
    const databaseUrl = required("DATABASE_URL");
    const database = new URL(databaseUrl);
    if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") {
      throw new Error("DATABASE_URL must be a PostgreSQL URL.");
    }
    const sslValue = required("DATABASE_SSL").toLowerCase();
    if (sslValue !== "true" && sslValue !== "false") {
      throw new Error("DATABASE_SSL must be explicitly true or false.");
    }
    const ca = process.env.DATABASE_SSL_CA?.trim();
    if (ca && sslValue !== "true") throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");
    pool = new Pool({
      connectionString: databaseUrl,
      max: integer("EXPIRED_MATCH_RECOVERY_PG_POOL_MAX", 20, 1, 30),
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      ssl: sslValue === "true" ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
    });
    await pool.query("SELECT 1");
    await assertExpiredMatchRecoverySchema(pool);
    if (abort.signal.aborted) return;
    await runExpiredMatchRecoveryWorker({
      config: {
        workerId: randomUUID(),
        pollIntervalMs: integer("EXPIRED_MATCH_RECOVERY_POLL_INTERVAL_MS", 10_000, 250, 60_000),
        batchSize: integer("EXPIRED_MATCH_RECOVERY_BATCH_SIZE", 6, 1, 1000),
        leaseSeconds: integer("EXPIRED_MATCH_RECOVERY_LEASE_SECONDS", 900, 10, 900),
        maxShards: integer("EXPIRED_MATCH_RECOVERY_MAX_SHARDS", 16, 1, 16),
      },
      signal: abort.signal,
      recoverBatch: options => runExpiredMatchLeaseShardRecovery(pool!, options),
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (pool) await pool.end();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write(JSON.stringify({
      event: "expired_match_recovery_worker_startup_failed",
      errorCode: "startup_failed",
    }) + "\n");
    process.exitCode = 1;
  });
}
